import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdtempSync, rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {join, resolve} from 'node:path'
import {probe, workbenchOrigin} from '../apps/desktop/src/workbench.mjs'

// A real packaged window against a synthetic service. Windows does not need
// WSL, a workstation account, a debugging port or GUI automation for this.
const windows = process.platform === 'win32'
const bundle = resolve(import.meta.dirname, '../apps/desktop/dist/Threads-' + process.platform + '-x64')
const executable = join(bundle, windows ? 'Threads.exe' : 'Threads')
const home = mkdtempSync(resolve('.d'))
let rendered = false
const server = createServer((request, response) => {
  response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; script-src 'self'; connect-src 'self'")
  if (request.url === '/api/desktop') {
    response.writeHead(200, {'Content-Type': 'application/json'}).end('{"app":"threads","protocol":1}')
  } else if (request.url === '/') {
    response.writeHead(200, {'Content-Type': 'text/html'}).end('<!doctype html><script src="/check.js"></script>')
  } else if (request.url === '/check.js') {
    response.writeHead(200, {'Content-Type': 'text/javascript'}).end(
      'if (typeof require === "undefined" && typeof process === "undefined" && window.open("https://example.invalid") === null)' +
      ' window.threadsDesktop.beginLogin().then(result => {' +
      ' if (result === "blocked") fetch("/ok").then(() => window.close()) })')
  } else {
    if (request.url === '/ok') rendered = true
    response.end()
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const port = String(server.address().port)
const origin = workbenchOrigin(port)
const env = {
  ...Object.fromEntries(['SYSTEMROOT', 'WINDIR', 'PATH', 'DISPLAY', 'XAUTHORITY'].map(key => [key, process.env[key]])),
  USERPROFILE: home, HOME: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home,
  XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, TMPDIR: windows ? home : '/proc/self/cwd',
  THREADS_HOME: home, THREADS_DESKTOP_PORT: port
}
const proc = spawn(executable, ['--disable-gpu', '--user-data-dir=' + join(home, 'profile')], {env, cwd: home})
proc.stderr.pipe(process.stderr)
const timer = setTimeout(() => proc.kill('SIGKILL'), 30000)
try {
  assert.deepEqual(await once(proc, 'exit'), [0, null])
  assert.equal(rendered, true)
  assert.equal(existsSync(join(home, 'workbench.sqlite')), false)
  if (windows) assert.equal(existsSync(join(bundle, 'resources/workbench')), false)
  assert.equal(await probe(origin), 'ready')
  console.log('Packaged client connected, rendered in isolation and left the service running.')
} finally {
  clearTimeout(timer)
  server.close()
  server.closeAllConnections()
  rmSync(home, {recursive: true, force: true, maxRetries: 5})
}
