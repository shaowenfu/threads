import {app, BrowserWindow, dialog, Menu, session, shell} from 'electron'
import {loginHandler} from './login.mjs'
import {readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {desktopMenus, desktopText, isLanguage} from './language.mjs'
import {allowRequest, connect, probe, workbenchOrigin} from './workbench.mjs'

app.enableSandbox()
let window, owned, quitting = false
let language = 'zh-CN'
const text = (message, ...values) => desktopText(language, message, ...values)
const preferencePath = () => join(app.getPath('userData'), 'interface-language')

function loadLanguage() {
  try {
    const stored = readFileSync(preferencePath(), 'utf8')
    if (isLanguage(stored)) language = stored
  } catch { /* A fresh desktop install uses Chinese. */ }
}

function rememberLanguage(value) {
  if (!isLanguage(value) || value === language) return
  language = value
  try {
    const path = preferencePath()
    const temporary = path + '.' + process.pid
    writeFileSync(temporary, value, {flag: 'wx', mode: 0o600})
    renameSync(temporary, path)
  } catch { /* A storage failure should not stop the workbench. */ }
}

function menuFor(contents, origin) {
  const items = desktopMenus(language, value => {
    if (!contents.isDestroyed() && contents.getURL() === origin + '/') {
      contents.send('threads:request-language', value)
      // Keep the checked item accurate if the page needs to keep a draft.
      menuFor(contents, origin)
    }
  })
  Menu.setApplicationMenu(Menu.buildFromTemplate(items))
}

function protect(contents, origin, disconnected, languageChanged) {
  contents.ipc.on('threads:remember-language', (event, value, reload) => {
    if (contents.isDestroyed() || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
        event.senderFrame?.url !== origin + '/' || !isLanguage(value)) return
    if (value !== language) {
      rememberLanguage(value)
      languageChanged()
    }
    // The desktop blocks page-initiated navigation. Reload the verified
    // workbench from the native side only when the renderer accepted a change.
    if (reload === true) contents.reload()
  })
  contents.ipc.handle('threads:begin-login', loginHandler({
    contents, origin, disconnected,
    async confirm() {
      const {response} = await dialog.showMessageBox(window, {
        message: text('在系统浏览器中登录 ChatGPT？'),
        detail: text('仅打开 {0} 的一次性登录入口。请在浏览器中核对账号并完成授权。', origin),
        buttons: [text('取消'), text('继续登录')], cancelId: 0, defaultId: 0, noLink: true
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
        message: text('请在系统浏览器中登录 ChatGPT'),
        detail: text('访问 {0}，在同一个工作台中完成登录，然后返回桌面版继续。桌面版不会打开外部页面。', origin)
      })
    }
    return {action: 'deny'}
  })
}

async function start() {
  loadLanguage()
  const origin = workbenchOrigin(process.env.THREADS_DESKTOP_PORT, language)
  const network = session.fromPartition('persist:workbench')
  await network.setProxy({mode: 'direct'})
  while (!quitting) {
    try {
      owned = await connect(origin, join(process.resourcesPath, 'workbench'), process.platform, language)
      break
    } catch (error) {
      const {response} = await dialog.showMessageBox({
        type: 'warning', message: text('未连接到 Threads'), detail: error.message,
        buttons: [text('重试'), text('退出')], cancelId: 1
      })
      if (response !== 0) return app.quit()
    }
  }
  if (quitting) return owned?.close()
  const title = (offline = false) => 'Threads · ' +
    text(offline ? '已断开，请恢复原工作台' : owned ? '内置服务' : '已连接') + ' · ' + origin
  window = new BrowserWindow({
    title: title(), width: 1440, height: 930, minWidth: 680, minHeight: 500,
    icon: join(app.getAppPath(), 'icon.png'),
    webPreferences: {
      preload: join(app.getAppPath(), 'preload.cjs'),
      additionalArguments: ['--threads-language=' + language],
      session: network, sandbox: true, nodeIntegration: false, contextIsolation: true,
      webSecurity: true, webviewTag: false, navigateOnDragDrop: false, devTools: false
    }
  })
  window.on('page-title-updated', event => event.preventDefault())
  const contents = window.webContents

  // Preserve the current page and drafts on transient disconnects. Never
  // switch an open window from an external service to a new local database.
  let offline = false, stopped = false
  const languageChanged = () => {
    menuFor(contents, origin)
    window.setTitle(title(offline || stopped))
  }
  menuFor(contents, origin)
  protect(contents, origin, () => quitting || offline || stopped, languageChanged)
  const monitor = setInterval(async () => {
    if (stopped) return
    const ready = await probe(origin) === 'ready'
    if (quitting || window.isDestroyed() || offline === !ready) return
    offline = !ready
    window.setTitle(title(offline))
  }, 4000)
  window.once('closed', () => clearInterval(monitor))
  owned?.exited.then(() => {
    if (quitting || window.isDestroyed()) return
    stopped = true
    dialog.showErrorBox(text('Threads 内置服务已退出'), text('请先复制未发送的草稿，再关闭并重新打开桌面版。'))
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
    dialog.showErrorBox(text('Threads 启动失败'), text('请检查 THREADS_DESKTOP_PORT 和本机工作台版本。'))
    app.quit()
  })
}
