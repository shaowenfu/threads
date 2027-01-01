import {app, BrowserWindow, dialog, Menu, session, shell} from 'electron'
import {loginHandler} from './login.mjs'
import {join} from 'node:path'
import {allowRequest, connect, probe, workbenchOrigin} from './workbench.mjs'

app.enableSandbox()
let window, owned, quitting = false

function protect(contents, origin, disconnected) {
  contents.ipc.handle('threads:begin-login', loginHandler({
    contents, origin, disconnected,
    async confirm() {
      const {response} = await dialog.showMessageBox(window, {
        message: '在系统浏览器中登录 ChatGPT？',
        detail: '仅打开 ' + origin + ' 的一次性登录入口。请在浏览器中核对账号并完成授权。',
        buttons: ['取消', '继续登录'], cancelId: 0, defaultId: 0, noLink: true
      })
      return response === 1
    },
    openBrowser: target => shell.openExternal(target)
  }))
  const network = contents.session
  const canCopy = (sender, permission) => permission === 'clipboard-sanitized-write' &&
    sender === contents && !contents.isDestroyed() && contents.getURL() === origin + '/' && contents.isFocused()
  network.setPermissionCheckHandler((sender, permission, from, details) =>
    canCopy(sender, permission) && details.isMainFrame && (from === origin || from === origin + '/'))
  network.setPermissionRequestHandler((sender, permission, respond, details) => {
    respond(canCopy(sender, permission) && details.isMainFrame && details.requestingUrl === origin + '/')
  })
  network.webRequest.onBeforeRequest((request, respond) => {
    if (disconnected() || !allowRequest(origin, request)) return respond({cancel: true})
    if (request.method === 'POST') {
      // Verify again before submitting data after a server restart.
      void probe(origin).then(status => respond({cancel: status !== 'ready' || disconnected()}))
    } else {
      respond({})
    }
  })
  network.on('will-download', (event, item) => {
    if (!item.getURL().startsWith(origin + '/api/workspace.patch?message=') ||
        item.getFilename() !== 'threads.patch' || item.getMimeType() !== 'application/octet-stream') {
      event.preventDefault()
    }
  })
  for (const name of ['will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    contents.on(name, event => event.preventDefault())
  }
  contents.setWindowOpenHandler(({url}) => {
    if (url === 'about:blank') {
      void dialog.showMessageBox(window, {
        message: '请在系统浏览器中登录 ChatGPT',
        detail: '访问 ' + origin + '，在同一个工作台中完成登录，然后返回桌面版继续。桌面版不会打开外部页面。'
      })
    }
    return {action: 'deny'}
  })
}

async function start() {
  const origin = workbenchOrigin(process.env.THREADS_DESKTOP_PORT)
  const network = session.fromPartition('persist:workbench')
  await network.setProxy({mode: 'direct'})
  while (!quitting) {
    try {
      owned = await connect(origin, join(process.resourcesPath, 'workbench'))
      break
    } catch (error) {
      const {response} = await dialog.showMessageBox({
        type: 'warning', message: '未连接到 Threads', detail: error.message,
        buttons: ['重试', '退出'], cancelId: 1
      })
      if (response !== 0) return app.quit()
    }
  }
  if (quitting) return owned?.close()
  const title = 'Threads · ' + (owned ? '内置服务' : '已连接') + ' · ' + origin
  Menu.setApplicationMenu(null)
  window = new BrowserWindow({
    title, width: 1440, height: 930, minWidth: 680, minHeight: 500,
    icon: join(app.getAppPath(), 'icon.png'),
    webPreferences: {
      preload: join(app.getAppPath(), 'preload.cjs'),
      session: network, sandbox: true, nodeIntegration: false, contextIsolation: true,
      webSecurity: true, webviewTag: false, navigateOnDragDrop: false, devTools: false
    }
  })
  window.on('page-title-updated', event => event.preventDefault())
  const contents = window.webContents

  // Preserve the current page and drafts on transient disconnects. Never
  // switch an open window from an external service to a new local database.
  let offline = false, stopped = false
  protect(contents, origin, () => quitting || offline || stopped)
  const monitor = setInterval(async () => {
    if (stopped) return
    const ready = await probe(origin) === 'ready'
    if (quitting || window.isDestroyed() || offline === !ready) return
    offline = !ready
    window.setTitle(ready ? title : 'Threads · 已断开，请恢复原工作台 · ' + origin)
  }, 4000)
  window.once('closed', () => clearInterval(monitor))
  owned?.exited.then(() => {
    if (quitting || window.isDestroyed()) return
    stopped = true
    dialog.showErrorBox('Threads 内置服务已退出', '请先复制未发送的草稿，再关闭并重新打开桌面版。')
  })
  await window.loadURL(origin + '/')
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.focus()
  })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', event => {
    if (!owned) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    void owned.close().then(() => { owned = null; app.quit() })
  })
  app.whenReady().then(start).catch(() => {
    dialog.showErrorBox('Threads 启动失败', '请检查 THREADS_DESKTOP_PORT 和本机工作台版本。')
    app.quit()
  })
}
