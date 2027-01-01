import {spawn} from 'node:child_process'
import {get} from 'node:http'
import {createConnection} from 'node:net'
import {homedir} from 'node:os'
import {isAbsolute, join} from 'node:path'
import {desktopText} from './language.mjs'

export function workbenchOrigin(port = '4317', language = 'zh-CN') {
  if (!/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535) throw Error(desktopText(language, 'THREADS_DESKTOP_PORT 无效。'))
  return new URL('http://127.0.0.1:' + port).origin
}

// An occupied, unresponsive or incompatible port is never permission to start
// a second service. This is protocol detection, not OS user authentication.
export function probe(origin, timeout = 2500) {
  return new Promise(resolve => {
    const request = get(origin + '/api/desktop', {
      agent: false, signal: AbortSignal.timeout(timeout), headers: {Origin: origin}
    }, response => {
      if (response.statusCode !== 200 ||
          !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(response.headers['content-type'] ?? '') ||
          !response.headers['content-security-policy']?.includes("frame-ancestors 'none'")) {
        response.destroy()
        return resolve('incompatible')
      }
      let body = ''
      response.on('data', chunk => {
        body += chunk
        if (body.length > 512) {
          response.destroy()
          resolve('incompatible')
        }
      })
      response.on('error', () => resolve('incompatible'))
      response.on('end', () => {
        try {
          const value = JSON.parse(body)
          if (value.app === 'threads' && value.protocol === 1 && Object.keys(value).length === 2) {
            return resolve('ready')
          }
        } catch { /* Treat non-JSON services as occupied ports. */ }
        resolve('incompatible')
      })
    })
    request.on('error', error => resolve(error.code === 'ECONNREFUSED' ? 'absent' : 'incompatible'))
  })
}

function bridgeInUse(home) {
  return new Promise(resolve => {
    const socket = createConnection(join(home, 'antigravity-bridge.sock'))
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.setTimeout(1500, () => { socket.destroy(); resolve(true) })
    socket.once('error', error => resolve(!['ENOENT', 'ECONNREFUSED'].includes(error.code)))
  })
}

export async function connect(origin, directory, platform = process.platform, language = 'zh-CN') {
  const text = (message, ...values) => desktopText(language, message, ...values)
  const status = await probe(origin)
  if (status === 'ready') return null
  if (status !== 'absent') throw Error(text('{0} 未通过 Threads 协议检查。请核对端口和工作台版本后重试。', origin))
  if (platform !== 'linux') {
    const port = new URL(origin).port || '80'
    const prefix = port === '4317' ? '' : 'PORT=' + port + ' '
    throw Error(text('在 WSL 的 Ubuntu 主目录解压同版本 Linux 包，在该目录运行以下命令。\n{0}\n\n保持终端打开。看到 {1} 后点击「重试」。',
      prefix + './Threads-linux-x64/threads-workbench', origin))
  }

  const home = process.env.THREADS_HOME || join(homedir(), '.threads-local', 'workbench')
  if (!isAbsolute(home) || await bridgeInUse(home)) {
    throw Error(text('请核对工作台目录和端口。若服务已在其他端口运行，请设置 THREADS_DESKTOP_PORT。'))
  }
  const env = {...process.env, THREADS_HOME: home, THREADS_DESKTOP_EMBEDDED: '1', PORT: new URL(origin).port || '80'}
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  const child = spawn(join(directory, 'bin/node'), [join(directory, 'service.mjs')], {
    cwd: directory, env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  })
  const exited = new Promise(resolve => {
    child.once('exit', resolve)
    child.once('error', resolve)
  })
  function close() {
    if (child.connected) child.disconnect()
    return exited
  }
  const ready = await new Promise(resolve => {
    const timeout = setTimeout(() => resolve(false), 15000)
    child.once('message', message => { clearTimeout(timeout); resolve(message === 'ready') })
    exited.then(() => { clearTimeout(timeout); resolve(false) })
  })
  if (!ready || await probe(origin) !== 'ready' || !child.connected) {
    await close()
    throw Error(text('无法启动内置服务。请核对端口、工作台目录权限和数据库。'))
  }
  return {close, exited}
}

export function allowRequest(origin, {url, resourceType}) {
  if (resourceType === 'subFrame') return false
  if (resourceType === 'mainFrame') return url === origin + '/'
  return url.startsWith(origin + '/') ||
    (resourceType === 'image' && url.startsWith('blob:' + origin + '/'))
}
