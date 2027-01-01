import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {get} from 'node:http'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {createWorkbenchServer} from '../apps/web/src/index.ts'

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'threads-workbench-'))
  t.after(() => rmSync(home, {force: true, recursive: true}))
  return home
}

async function listen(t, home) {
  const {server, close} = createWorkbenchServer(home)
  let closed = false
  async function stop() {
    if (closed) return
    closed = true
    const stopped = once(server, 'close')
    close()
    await stopped
  }
  t.after(stop)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const state = async () => {
    const result = await fetch(`${origin}/api/state`)
    assert.equal(result.status, 200)
    return result.json()
  }
  const post = (action, headers) => fetch(`${origin}/api/action`, {
    method: 'POST',
    headers: {origin, 'content-type': 'application/json', ...headers},
    body: JSON.stringify(action),
  })
  const send = async action => {
    const result = await post({requestId: randomUUID(), ...action})
    if (result.status !== 200) assert.fail(`Action failed (${result.status}) ${await result.text()}`)
    const body = await result.json()
    assert.deepEqual(Object.keys(body), ['id'])
    return body.id
  }
  return {origin, state, post, send, stop}
}

test('workbench persists project edits, distinct conversations, events and idempotent actions', async t => {
  const home = tempHome(t)
  const identityPath = join(home, 'identity.sqlite')
  writeFileSync(identityPath, 'unrelated local state', {mode: 0o600})
  const workbench = await listen(t, home)
  const initial = await workbench.state()
  assert.equal(initial.projects.length, 1)
  const [threads] = initial.projects
  assert.equal(threads.name, 'Threads')
  assert.equal(threads.path, resolve(fileURLToPath(new URL('..', import.meta.url))))
  assert.ok(threads.environment)
  assert.equal(typeof threads.branch, 'string')
  assert.deepEqual(threads.threads, [])
  assert.deepEqual(threads.messages, [])

  const create = {type: 'createProject', requestId: randomUUID(), name: '草稿项目', environment: '测试环境'}
  const [first, retry] = await Promise.all([workbench.send(create), workbench.send(create)])
  assert.equal(first, retry)
  const conflict = await workbench.post({...create, name: '不同名称'})
  assert.equal(conflict.status, 409)
  assert.deepEqual(Object.keys(await conflict.json()), ['error'])

  await workbench.send({type: 'editProject', projectId: first, name: '示例项目', path: home})
  const threadId = await workbench.send({type: 'createThread', projectId: first, title: '校验摘要', text: '请检查段落'})
  const mainMessage = await workbench.send({type: 'message', projectId: first, text: '主会话记录'})
  const childMessage = await workbench.send({type: 'message', projectId: first, threadId, text: '子会话记录'})
  const crossProject = await workbench.post({
    type: 'message', projectId: threads.id, threadId, requestId: randomUUID(), text: '不应写入',
  })
  assert.equal(crossProject.status, 404)
  const statusAction = {type: 'setStatus', projectId: first, threadId}
  await workbench.send({...statusAction, status: 'done'})
  await workbench.send({...statusAction, status: 'done'})
  const late = await workbench.post({type:'message', requestId:randomUUID(), projectId:first, threadId, text:'晚到的消息'})
  assert.equal(late.status, 409)
  await late.text()
  await workbench.send({...statusAction, status: 'open'})

  const state = await workbench.state()
  assert.equal(state.version, initial.version + 7)
  assert.deepEqual(state.projects[0], threads)
  const project = state.projects[1]
  assert.equal(project.name, '示例项目')
  assert.equal(project.path, home)
  assert.equal(project.environment, threads.environment)
  assert.equal(project.branch, '')
  assert.deepEqual(project.threads, [{id: threadId, title: '校验摘要', status: 'open', createdAt: project.threads[0].createdAt}])
  assert.ok(Number.isSafeInteger(project.threads[0].createdAt))
  assert.ok(project.messages.every(message => Number.isSafeInteger(message.createdAt) && message.createdAt > 1_700_000_000_000))
  assert.deepEqual(project.messages.map(({kind, text, threadId}) => [kind, text, threadId]), [
    ['created', '校验摘要', threadId],
    ['message', '请检查段落', threadId],
    ['message', '主会话记录', null],
    ['message', '子会话记录', threadId],
    ['done', '校验摘要', threadId],
    ['reopened', '校验摘要', threadId],
  ])
  assert.equal(project.messages[2].id, mainMessage)
  assert.equal(project.messages[3].id, childMessage)

  await workbench.stop()
  const restored = await listen(t, home)
  assert.equal(await restored.send(create), first)
  assert.deepEqual(await restored.state(), state)
  assert.equal(readFileSync(identityPath, 'utf8'), 'unrelated local state')
  if (process.getuid) assert.equal(statSync(join(home, 'workbench.sqlite')).mode & 0o077, 0)
})

test('the complete workbench loads from the local server, including localhost', async t => {
  const {origin} = await listen(t, tempHome(t))
  for (const [path, mime] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/style.css', 'text/css'],
    ['/art.svg', 'image/svg+xml'], ['/icon.svg', 'image/svg+xml'], ['/icons.svg', 'image/svg+xml']]) {
    const response = await fetch(origin + path)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type').split(';')[0], mime)
    assert.ok((await response.text()).length > 0)
  }
  const page = await new Promise((resolve, reject) => {
    get(origin, {headers: {host: new URL(origin).host.replace('127.0.0.1', 'localhost')}}, resolve).on('error', reject)
  })
  assert.equal(page.statusCode, 200)
  page.resume()
})

test('a split is atomic, records one event per thread, and refreshes both subscribers', async t => {
  const workbench = await listen(t, tempHome(t))
  const initial = await workbench.state()
  const [{id: projectId}] = initial.projects
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5000)])
  t.after(() => abort.abort())

  async function subscribe() {
    const stream = await fetch(`${workbench.origin}/api/events`, {signal})
    assert.equal(stream.status, 200)
    assert.match(stream.headers.get('content-type'), /^text\/event-stream/u)
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffered = ''
    async function nextFrame() {
      while (!buffered.includes('\n\n')) {
        const {value, done} = await reader.read()
        assert.ok(!done, 'SSE stream ended before sending a complete frame')
        buffered += value
      }
      const end = buffered.indexOf('\n\n')
      const frame = buffered.slice(0, end)
      buffered = buffered.slice(end + 2)
      return frame
    }
    assert.match(await nextFrame(), /^:/u)
    return nextFrame
  }

  const nextFrames = await Promise.all([subscribe(), subscribe()])
  const split = {type: 'split', projectId, requestId: randomUUID()}
  const invalid = await workbench.post({...split, titles: ['第一项', ' ']})
  assert.equal(invalid.status, 400)
  await invalid.text()
  assert.deepEqual(await workbench.state(), initial)
  const request = {...split, titles: ['第一项', '第二项']}
  const first = await workbench.send(request)
  assert.deepEqual(await Promise.all(nextFrames.map(nextFrame => nextFrame())), ['data: change', 'data: change'])
  assert.equal(await workbench.send(request), first)
  const {version, projects} = await workbench.state()
  assert.equal(version, initial.version + 1)
  const [project] = projects
  assert.deepEqual(project.threads.map(thread => thread.title), request.titles)
  assert.equal(project.threads[0].id, first)
  assert.deepEqual(project.messages.map(({kind, text, threadId}) => [kind, text, threadId]), [
    ['created', '第一项', first],
    ['created', '第二项', project.threads[1].id],
  ])
  abort.abort()
})

test('local HTTP rejects foreign hosts, cross-origin writes, bad bodies and non-assets', async t => {
  const workbench = await listen(t, tempHome(t))
  const {origin} = workbench
  const action = {type: 'createProject', name: '示例', requestId: randomUUID()}
  const forgedHost = await new Promise((resolve, reject) => {
    get(`${origin}/api/state`, {headers: {host: 'example.com'}}, resolve).on('error', reject)
  })
  assert.equal(forgedHost.statusCode, 403)
  forgedHost.resume()
  const cases = [
    [fetch(`${origin}/api/state`, {headers: {'sec-fetch-site': 'cross-site'}}), 403],
    [workbench.post(action, {origin: 'http://localhost:1'}), 403],
    [fetch(`${origin}/api/action`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(action)}), 403],
    [workbench.post(action, {'content-type': 'text/plain'}), 415],
    [workbench.post({...action, requestId: 'bad'}), 400],
    [workbench.post({...action, path: '.'}), 400],
    [fetch(`${origin}/api/action`, {method: 'POST', headers: {origin, 'content-type': 'application/json'}, body: '{'}), 400],
    [fetch(`${origin}/api/action`, {method: 'POST', headers: {origin, 'content-type': 'application/json'}, body: 'x'.repeat(300_000)}), 413],
    [fetch(`${origin}/workbench-store.ts`), 404],
    [fetch(`${origin}/%2e%2e%2fREADME.md`), 404],
  ]
  await Promise.all(cases.map(async ([promise, status]) => {
    const response = await promise
    assert.equal(response.status, status)
    const {error} = await response.json()
    assert.match(error, /\p{Script=Han}/u)
  }))
  const state = await workbench.state()
  assert.equal(state.projects.length, 1)
  assert.equal(state.version, 0)
})

test('desktop discovery validates origin, shares no state and never repoints an existing database', async t=>{
  const home=tempHome(t)
  const startEmbedded=async root=>{
    const prior=process.env.THREADS_DESKTOP_EMBEDDED
    try {
      process.env.THREADS_DESKTOP_EMBEDDED='1'
      return await listen(t,root)
    } finally {
      if(prior===undefined) delete process.env.THREADS_DESKTOP_EMBEDDED
      else process.env.THREADS_DESKTOP_EMBEDDED=prior
    }
  }
  const embedded=await startEmbedded(home)
  const url=embedded.origin+'/api/desktop'
  assert.deepEqual(await (await fetch(url)).json(),{app:'threads',protocol:1})
  assert.equal((await fetch(url,{headers:{origin:'https://example.org'}})).status,403)
  assert.equal((await fetch(url,{headers:{'sec-fetch-site':'cross-site'}})).status,403)
  const project=(await embedded.state()).projects[0]
  assert.equal(project.path,'')
  await embedded.stop()
  const restored=await listen(t,home)
  const reopened=(await restored.state()).projects[0]
  assert.equal(reopened.id,project.id)
  assert.equal(reopened.path,'')
  const original=tempHome(t)
  const web=await listen(t,original)
  const existing=(await web.state()).projects[0]
  await web.stop()
  const win=await startEmbedded(original)
  const unchanged=(await win.state()).projects[0]
  assert.equal(unchanged.id,existing.id)
  assert.equal(unchanged.path,existing.path)
})
