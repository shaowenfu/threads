import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdtempSync, rmSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {text} from 'node:stream/consumers'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {connect, probe} from '../apps/desktop/src/workbench.mjs'

const directory = process.argv[2] ?? resolve(import.meta.dirname, '../apps/desktop/dist/Threads-linux-x64')
const launcher = resolve(directory, 'threads-workbench')

test('Linux archive starts without GUI or system development tools and preserves the workbench', {timeout: 20000}, async t => {
  const home = mkdtempSync(join(tmpdir(), '.h'))
  const db = join(home, 'workbench.sqlite')
  const children = []
  t.after(async () => {
    for (const {child, exit} of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exit
    }
    rmSync(home, {recursive: true, force: true})
  })

  function start(port = '0') {
    const child = spawn(launcher, [], {cwd: home, env: {
      HOME: home, THREADS_HOME: home, PORT: port, PATH: '', NODE_OPTIONS: '--invalid-launcher-test'
    }})
    const exit = once(child, 'exit')
    const instance = {child, exit, stderr: text(child.stderr)}
    children.push(instance)
    return instance
  }
  async function ready(instance) {
    const line = await Promise.race([once(instance.child.stdout, 'data'), instance.exit.then(() => null)])
    if (!line) assert.fail(await instance.stderr)
    const origin = String(line[0]).match(/http:\/\/127\.0\.0\.1:\d+/u)?.[0]
    assert.ok(origin)
    assert.equal(await probe(origin), 'ready')
    return origin
  }
  async function stop(instance, signal) {
    instance.child.kill(signal)
    assert.deepEqual(await instance.exit, [0, null])
    assert.equal(existsSync(join(home, 'antigravity-bridge.sock')), false)
  }

  const first = start()
  const origin = await ready(first)
  const port = new URL(origin).port
  assert.equal(statSync(db).mode & 0o777, 0o600)
  assert.equal((await fetch(origin + '/')).status, 200)
  assert.equal((await fetch(origin + '/app.js')).status, 200)
  assert.equal((await (await fetch(origin + '/api/state')).json()).projects[0].path, '')
  const result = await fetch(origin + '/api/action', {
    method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json'},
    body: JSON.stringify({requestId: crypto.randomUUID(), type: 'createProject', name: 'Archive fixture'})
  })
  assert.equal(result.status, 200)
  const {id} = await result.json()
  assert.ok(id)

  for (const [target, message] of [[port, /端口/u], ['0', /已有服务/u]]) {
    const blocked = start(target)
    assert.deepEqual(await blocked.exit, [1, null])
    assert.match(await blocked.stderr, message)
    assert.equal(await connect(origin, null, 'win32'), null)
  }
  await stop(first, 'SIGINT')
  const store = new DatabaseSync(db, {readOnly: true})
  try { assert.equal(store.prepare('PRAGMA integrity_check').get().integrity_check, 'ok') }
  finally { store.close() }

  // WSL can briefly reset connections to a forwarded port after its service exits.
  for (let i = 0; i < 15 && await probe(origin) !== 'absent'; i++) await delay(100)
  await assert.rejects(connect(origin, null, 'win32'), error =>
    error.message.includes('PORT=' + port + ' ./Threads-linux-x64/threads-workbench') &&
    error.message.includes('重试') && !error.message.includes('npm'))
  const next = start(port)
  assert.equal(await ready(next), origin)
  const state = await (await fetch(origin + '/api/state')).json()
  assert.ok(state.projects.some(project => project.id === id && project.name === 'Archive fixture'))
  await stop(next, 'SIGTERM')
})
