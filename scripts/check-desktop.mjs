import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdtempSync, rmSync, statSync} from 'node:fs'
import {createServer} from 'node:net'
import {join, resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import {probe, workbenchOrigin} from '../apps/desktop/src/workbench.mjs'

assert.ok(process.env.DISPLAY, 'Run under Xvfb or a graphical Linux session.')
const executable = resolve(import.meta.dirname, '../apps/desktop/dist/Threads-linux-x64/Threads')
const server = createServer().listen(0, '127.0.0.1')
await once(server, 'listening')
const port = String(server.address().port)
const origin = workbenchOrigin(port)
server.close()
await once(server, 'close')

// Optional native assertions use Linux AT-SPI on a private display and session bus.
// xvfb-run -a dbus-run-session -- node scripts/check-desktop.mjs --check-native --check-clipboard
const native = process.argv.includes('--check-native')
if (native) assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS, 'Use dbus-run-session under Xvfb')

// CDP exposes document.title, not the title and menu set by Electron. Read
// only this process's frame and menu bar, never the document or other apps.
function nativeWindow(pid) {
  return JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-c', `
import dbus, json, sys
session = dbus.SessionBus()
address = session.get_object('org.a11y.Bus', '/org/a11y/bus').GetAddress(dbus_interface='org.a11y.Bus')
bus = dbus.bus.BusConnection(address)
daemon = dbus.Interface(bus.get_object('org.freedesktop.DBus', '/org/freedesktop/DBus'), 'org.freedesktop.DBus')
accessible = 'org.a11y.atspi.Accessible'
def children(obj):
    return obj.GetChildren(dbus_interface=accessible)
def name(obj):
    return obj.Get(accessible, 'Name', dbus_interface='org.freedesktop.DBus.Properties')
def visit(service, path):
    obj = bus.get_object(service, path, introspect=False)
    role = obj.GetRoleName(dbus_interface=accessible)
    if role == 'frame':
        result['title'] = name(obj)
    if role == 'menu bar':
        result['menu'] = [name(bus.get_object(s,p,introspect=False)) for s,p in children(obj)]
    if role in ('application', 'frame', 'panel'):
        for child in children(obj):
            visit(*child)
result = {}
root = bus.get_object('org.a11y.atspi.Registry', '/org/a11y/atspi/accessible/root', introspect=False)
for service, path in children(root):
    if daemon.GetConnectionUnixProcessID(service) == int(sys.argv[1]):
        visit(service, path)
        break
print(json.dumps(result))
`, String(pid)], {encoding: 'utf8', timeout: 4000, env: {DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS}}))
}

// Drive the packaged renderer over private pipes. No TCP debugging port,
// production profile, native account, project directory or real executor.
async function run(home, check) {
  const proc = spawn(executable, [
    '--remote-debugging-pipe', '--disable-gpu', ...(native ? ['--force-renderer-accessibility'] : [])
  ], {
    env: {
      PATH: '/usr/bin:/bin', DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY,
      ...(native ? {DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, ACCESSIBILITY_ENABLED: '1'}
        : {DBUS_SESSION_BUS_ADDRESS: 'disabled:', NO_AT_BRIDGE: '1'}),
      HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
      TMPDIR: '/proc/self/cwd', THREADS_HOME: home, THREADS_DESKTOP_PORT: port
    },
    cwd: home, stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe']
  })
  const exit = once(proc, 'exit')
  for (const pipe of proc.stdio.slice(3)) pipe.on('error', () => {})
  let input = '', serial = 0, loads = 0, sessionId
  const pending = new Map()
  proc.stdio[4].setEncoding('utf8').on('data', data => {
    input += data
    const messages = input.split('\0')
    input = messages.pop()
    for (const message of messages) {
      const reply = JSON.parse(message)
      if (reply.sessionId === sessionId && reply.method === 'Page.loadEventFired') loads++
      pending.get(reply.id)?.(reply)
      pending.delete(reply.id)
    }
  })
  function call(method, params, target) {
    const id = ++serial
    const reply = new Promise(resolve => pending.set(id, resolve))
    proc.stdio[3].write(JSON.stringify({id, method, params, sessionId: target}) + '\0')
    return Promise.race([reply, exit]).then(({result, error}) => {
      if (!result || error) throw Error('Packaged app failed at ' + method + ': ' + JSON.stringify(error))
      return result
    })
  }
  const timer = setTimeout(() => proc.kill('SIGKILL'), 30000)
  async function evaluate(expression, userGesture = false) {
    const {result, exceptionDetails} = await call('Runtime.evaluate', {expression, userGesture, awaitPromise: true, returnByValue: true}, sessionId)
    assert.equal(exceptionDetails, undefined)
    return result.value
  }
  async function click(selector, label) {
    const {x, y, text} = await evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(selector)})
      const rect = button.getBoundingClientRect()
      return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, text: button.innerText.trim()}
    })()`)
    assert.equal(text, label)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await call('Input.dispatchMouseEvent', {type, x, y, button: 'left', clickCount: 1}, sessionId)
    }
  }
  async function language(value, action = 'start') {
    const en = value === 'en'
    if (action !== 'start') {
      const before = loads
      if (action === 'settings') {
        await click('[data-action="settings"]', en ? '设置' : 'Settings')
        await click(`dialog[open] [data-action="set-language"][data-id="${value}"]`, en ? 'English' : '简体中文')
      } else await call('Page.reload', {}, sessionId)
      for (let i = 0; i < 100 && loads === before; i++) await delay(50)
      assert.ok(loads > before, 'Language change did not reload the window')
      for (let i = 0; i < 100 && !await evaluate('!!document.querySelector("#projects button")'); i++) await delay(50)
      assert.ok(await evaluate('!!document.querySelector("#projects button")'), 'Projects did not reload')
    } else assert.equal(await evaluate('threadsDesktop.language'), value, 'Native startup preference')
    assert.equal(await evaluate('document.documentElement.lang'), value)
    assert.equal(await evaluate(`document.querySelector('[data-action="settings"]').innerText.trim()`), en ? 'Settings' : '设置')
    if (action !== 'start' || en) assert.equal(await evaluate('localStorage.getItem("threads-interface-language")'), value)
    if (native) {
      const title = 'Threads · ' + (en ? 'Built-in service' : '内置服务') + ' · ' + origin
      const menu = en ? ['Edit', 'Interface language'] : ['编辑', '界面语言']
      let actual
      for (let i = 0; i < 15; i++) {
        actual = nativeWindow(proc.pid)
        if (actual.title === title && actual.menu?.[1] === menu[1]) break
        await delay(100)
      }
      assert.deepEqual(actual, {title, menu})
    }
    console.log('Desktop language', action, value, native ? '(with native title and menu)' : '')
  }
  try {
    for (let i = 0; i < 150; i++) {
      await delay(100)
      const {targetInfos} = await call('Target.getTargets')
      const page = targetInfos.find(target => target.type === 'page' && target.url === origin + '/')
      if (!page) continue
      sessionId ??= (await call('Target.attachToTarget', {targetId: page.targetId, flatten: true})).sessionId
      if (await evaluate('!!document.querySelector("#projects button")')) break
    }
    assert.ok(sessionId, 'Workbench page did not load')
    assert.equal(await evaluate('!!document.querySelector("#projects button")'), true)
    assert.equal(await evaluate('document.querySelectorAll(".splitter").length'), 2)
    assert.equal(await evaluate('typeof process + ":" + typeof require'), 'undefined:undefined')
    assert.equal(await evaluate('window.open("https://example.invalid") === null'), true)
    await evaluate('location.href = "/api/state"')
    await delay(100)
    assert.equal(await evaluate('location.href'), origin + '/')
    assert.equal(await evaluate('typeof marked + ":" + typeof DOMPurify + ":" + typeof hljs + ":" + typeof katex'),
      'object:function:object:object')
    if (process.argv.includes('--check-clipboard')) {
      await call('Page.bringToFront', {}, sessionId)
      await evaluate('navigator.clipboard.writeText("Desktop copy fixture")', true)
      assert.equal(await evaluate('navigator.clipboard.readText().then(() => false, () => true)'), true)
    }
    await call('Page.enable', {}, sessionId)
    await check(evaluate, language)
    proc.stdio[3].write(JSON.stringify({id: ++serial, method: 'Page.close', sessionId}) + '\0')
    assert.deepEqual(await exit, [0, null])
  } finally {
    clearTimeout(timer)
    if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL')
  }
}

async function waitUntilFree() {
  // WSL may briefly reset connections to a just-closed forwarded port.
  for (let i = 0; i < 20; i++) {
    if (await probe(origin) === 'absent') return
    await delay(100)
  }
  assert.fail('Test port is still occupied')
}

// Unix socket paths include the data directory. Keep fixtures independent
// of the user's checkout depth, as the default desktop home is.
const home = mkdtempSync(join(tmpdir(),'threads-gui-'))
const second = mkdtempSync(join(tmpdir(),'threads-gui-'))
const db = join(home, 'workbench.sqlite')
let projectId, messageId
try {
  await waitUntilFree()
  await run(home, async (evaluate, language) => {
    await language('zh-CN')
    assert.equal(statSync(db).mode & 0o777, 0o600)
    assert.equal(await evaluate('document.querySelector("#projects").innerText.includes("Threads")'), true)
    const action = body => evaluate(`fetch('/api/action', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({...(${JSON.stringify(body)}), requestId: crypto.randomUUID()})
    }).then(response => response.json())`)
    projectId = (await action({type: 'createProject', name: 'Desktop fixture'})).id
    assert.ok(projectId)
    await run(second, async inspect => {
      assert.equal(await inspect('document.querySelector("#projects").innerText.includes("Desktop fixture")'), true)
      assert.equal(existsSync(join(second, 'workbench.sqlite')), false)
    })
    assert.equal(await probe(origin), 'ready')
    messageId = (await action({type: 'message', projectId, threadId: null, text: 'Saved before close'})).id
    assert.ok(messageId)
    await language('en', 'settings')
    await language('en', 'refresh')
    assert.equal(await evaluate('document.querySelector("#projects").innerText.includes("Desktop fixture")'), true)
  })
  await waitUntilFree()
  await run(home, async (evaluate, language) => {
    await language('en')
    await language('zh-CN', 'settings')
    assert.equal(await evaluate('document.querySelector("#projects").innerText.includes("Desktop fixture")'), true)
  })
  await waitUntilFree()
  await run(home, async (evaluate, language) => {
    await language('zh-CN')
    assert.equal(await evaluate('localStorage.getItem("threads-interface-language")'), 'zh-CN')
    assert.equal(await evaluate('document.querySelector("#projects").innerText.includes("Desktop fixture")'), true)
  })
  await waitUntilFree()
  const store = new DatabaseSync(db, {readOnly: true})
  try {
    assert.equal(store.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(store.prepare('SELECT name FROM projects WHERE id = ?').get(projectId).name, 'Desktop fixture')
    assert.equal(store.prepare('SELECT COUNT(*) AS count FROM messages WHERE text = ?').get('Saved before close').count, 1)
    assert.equal(store.prepare('SELECT project_id FROM messages WHERE id = ? AND text = ?').get(messageId, 'Saved before close').project_id, projectId)
  } finally {
    store.close()
  }
  console.log('Desktop renderer, isolation, workbench reuse, SQLite restart and shutdown passed.')
} finally {
  for (const path of [home, second]) rmSync(path, {recursive: true, force: true})
}
