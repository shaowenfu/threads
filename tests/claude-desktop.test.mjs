import {execFile} from 'node:child_process'
import assert from 'node:assert/strict'
import {createHash, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {createConnection, createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {openWorkbench, readRequest} from '../apps/web/src/workbench-store.ts'
import {callBridgeRpc} from '../packages/adapters/src/antigravity-session.ts'

async function eventually(read) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await read()
    if (value) return value
    await wait(20)
  }
  assert.fail('Timed out waiting for the Claude session fixture')
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'threads-claude-'))
  const home = join(root, 'home')
  const registry = join(root, 'registry')
  const sockets = join(root, 'sockets')
  const cwd = join(root, 'project')
  const otherCwd = join(root, 'other')
  const procStart = '123456'
  const activityRoots = {claudeProjects:join(root,'claude-projects'),antigravityBrain:join(root,'brain')}
  const projectLogs = join(activityRoots.claudeProjects,cwd.replace(/[^a-z0-9]/giu,'-'))
  mkdirSync(projectLogs,{recursive:true})
  const peers = []
  let service
  let origin

  async function stop() {
    if (!service) return
    const closed = once(service.server, 'close')
    service.close()
    await closed
    service = undefined
  }

  t.after(async () => {
    await stop()
    await Promise.all(peers.map(peer => new Promise(resolve => peer.close(resolve))))
    rmSync(root, {recursive: true, force: true})
  })
  for (const dir of [home, registry, sockets, cwd, otherCwd]) mkdirSync(dir, {mode: 0o700})

  async function start() {
    service = createWorkbenchServer(home, join(root, 'absent-codex.sock'), {
      dir: registry,
      isRunning: (pid, start) => start === procStart && [process.pid, process.pid + 1].includes(pid),
    },activityRoots)
    service.server.listen(0, '127.0.0.1')
    await once(service.server, 'listening')
    origin = `http://127.0.0.1:${service.server.address().port}`
  }

  async function post(action, status = 200) {
    const endpoint = action.pictures ? '/api/action/images' : action.mode ? '/api/send' : '/api/action'
    const response = await fetch(origin + endpoint, {
      method: 'POST',
      headers: {origin, 'content-type': 'application/json'},
      body: JSON.stringify({requestId: randomUUID(), ...action}),
    })
    const body = await response.json()
    assert.equal(response.status, status, body.error)
    return body.id
  }

  async function peer(path = cwd, pid = process.pid) {
    const id = randomUUID()
    const name = path === cwd ? 'Claude fixture' : 'Foreign Claude fixture'
    const endpoint = join(sockets, `${pid}.sock`)
    const token = 'a'.repeat(32)
    const connections = []
    const server = createServer(socket => {
      socket.setEncoding('utf8')
      let data = ''
      socket.on('data', chunk => { data += chunk })
      socket.on('end', () => connections.push(data.trimEnd().split('\n').map(line => JSON.parse(line))))
    })
    peers.push(server)
    server.listen(endpoint)
    await once(server, 'listening')
    chmodSync(endpoint, 0o600)
    const register = (fields = {}) => writeFileSync(join(registry, `${pid}.json`), JSON.stringify({
      pid, sessionId: id, name, cwd: path, messagingSocketPath: endpoint, peerProtocol: 1, status: 'idle', procStart,
      entrypoint: 'claude-desktop-3p', ...fields,
    }), {mode: 0o600})
    register()
    const hash = createHash('sha256').update(endpoint).digest('hex')
    writeFileSync(join(registry, `${pid}.${hash}.key`), JSON.stringify({peerToken: token, procStart}), {mode: 0o600})

    return {
      id, name, connections, register,
      async frame(index) {
        const [auth, frame, ...extra] = await eventually(() => connections[index])
        assert.deepEqual(auth, {type: 'auth', token})
        assert.deepEqual(extra, [])
        return frame
      },
      async receipt(frame, status, statusDetail) {
        const socket = createConnection(frame.from.slice(4))
        const closed = once(socket, 'close')
        socket.end(JSON.stringify({msgV: 1, msg_id: randomUUID(), type: 'control', action: 'peer_message_status',
          status, status_detail: statusDetail, orig_msg_id: frame.msg_id, from: `uds:${endpoint}`}) + '\n')
        await closed
      },
    }
  }

  const project = path => post({type: 'createProject', name: 'Synthetic project', path})

  await start()
  const projectId = await project(cwd)
  const threadId = await post({type: 'createThread', projectId, title: 'Claude right pane', text: ''})
  const action = (type, sessionId, extra, status) => post({
    type, projectId, threadId, provider: 'claude', sessionId, ...extra,
  }, status)
  const list = id => fetch(`${origin}/api/claude/sessions?projectId=${id}`).then(async response => {
    assert.equal(response.status, 200)
    return response.json()
  })
  const state = async (id = projectId) => {
    const body = await fetch(`${origin}/api/state`).then(response => response.json())
    return body.projects.find(item => item.id === id)
  }

  return {
    peer, list, state, project, otherCwd, post, threadId, home, cwd, projectLogs, media: url => fetch(origin + url),
    bind: sessionId => action('bindThread', sessionId),
    send: (sessionId, text, extra, status) => action('sendThread', sessionId, {text, ...extra}, status),
    rpc: (method, params) => callBridgeRpc(service.antigravitySocketPath, method, params),
    async restart() {
      await stop()
      await start()
    },
  }
}

test('Claude discovery and thread binding use the selected project directory', {timeout: 10_000}, async t => {
  const workbench = await fixture(t)
  const session = await workbench.peer()
  const foreign = await workbench.peer(workbench.otherCwd, process.pid + 1)
  const otherId = await workbench.project(workbench.otherCwd)
  const otherThread = await workbench.post({type: 'createThread', projectId: otherId, title: 'Other thread', text: ''})

  const display = peer => ({id: peer.id, name: peer.name, status: 'idle', provider: 'claude'})
  const selectedId = (await workbench.state()).id
  assert.deepEqual((await workbench.list(selectedId)).sessions, [display(session)])
  assert.deepEqual((await workbench.list(otherId)).sessions, [display(foreign)])

  await workbench.bind(session.id)
  await workbench.post({type: 'bindThread', projectId: otherId, threadId: otherThread, provider: 'claude',
    sessionId: session.id}, 409)
  assert.equal((await workbench.state(otherId)).threads[0].sessionId, undefined)
  assert.deepEqual(await workbench.rpc('claude/prompt', {sessionId: foreign.id, promptId: randomUUID(),
    prompt: 'A prompt in an unbound project'}), {recorded: false})
})

test('Claude right pane correlates one marked reply across restart and records direct desktop turns', {timeout: 10_000}, async t => {
  const workbench = await fixture(t)
  const session = await workbench.peer()
  const sessionId = session.id
  await workbench.bind(sessionId)

  const text = 'Check whether the export preserves zero.'
  const requestId = randomUUID()
  const messageId = await workbench.send(sessionId, text, {requestId})
  const frame = await session.frame(0)
  assert.equal(await workbench.send(sessionId, text, {requestId}), messageId)
  await workbench.send(sessionId, 'Concurrent request', {}, 409)
  assert.equal(session.connections.length, 1)
  assert.equal(frame.type, 'user')
  assert.equal(frame.msgV, 1)
  assert.equal(frame.msg_id, messageId)
  assert.equal(frame.message.role, 'user')
  assert.ok(frame.message.content.includes(`[Threads message:${messageId} from:user]\n${text}`))

  const records = async () => (await workbench.state()).messages.filter(message => message.threadId === workbench.threadId && message.kind !== 'created')
  const delivery = async () => (await records()).find(message => message.id === messageId)?.delivery
  assert.equal(await delivery(), 'sent')
  assert.equal(await workbench.rpc('antigravity/pendingForSession', {sessionId}), null)
  assert.deepEqual(await workbench.rpc('antigravity/reply', {sessionId, messageId, reply: 'Wrong provider'}), {updated: false})

  const promptId = randomUUID()
  const hookPrompt = {sessionId, promptId, prompt: `Another Claude session sent a message:\n${frame.message.content}\n\nThis came from another Claude session.`}
  assert.deepEqual(await workbench.rpc('claude/prompt', hookPrompt), {recorded: true})
  assert.equal(await delivery(), 'running')
  assert.deepEqual(await workbench.rpc('claude/stop', {sessionId, promptId: randomUUID(), reply: 'Wrong turn'}), {recorded: false})
  assert.equal(await delivery(), 'running')

  await workbench.restart()
  const [thread] = (await workbench.state()).threads
  assert.equal(thread.provider, 'claude')
  assert.equal(thread.sessionId, sessionId)
  assert.equal(await delivery(), 'running')
  const hookStop = {sessionId, promptId, reply: 'The export preserves zero.'}
  assert.deepEqual(await workbench.rpc('claude/stop', hookStop), {recorded: true})
  await workbench.rpc('claude/prompt', hookPrompt)
  await workbench.rpc('claude/stop', hookStop)
  assert.equal(await delivery(), 'answered')
  assert.deepEqual((await records()).map(({kind, provider, text}) => [kind, provider, text]), [
    ['prompt', 'claude', text],
    ['reply', 'claude', hookStop.reply],
  ])

  const desktop = {sessionId, promptId: randomUUID()}
  assert.deepEqual(await workbench.rpc('claude/prompt', {...desktop, prompt: 'Typed in Desktop'}), {recorded: true})
  assert.deepEqual(await workbench.rpc('claude/stop', {...desktop, reply: 'Desktop reply'}), {recorded: true})
  assert.deepEqual((await records()).slice(2).map(({kind, provider, source, text}) => [kind, provider, source, text]), [
    ['prompt', 'claude', 'desktop', 'Typed in Desktop'],
    ['reply', 'claude', 'desktop', 'Desktop reply'],
  ])
})

test('Claude held and refused receipts update the original right-pane delivery', {timeout: 10_000}, async t => {
  const workbench = await fixture(t)
  const session = await workbench.peer()
  const sessionId = session.id
  await workbench.bind(sessionId)

  const id = await workbench.send(sessionId, 'Await approval')
  const frame = await session.frame(0)
  const check = status => eventually(async () => (await workbench.state()).messages.find(message =>
    message.id === id && message.delivery === status))
  assert.equal(frame.msg_id, id)

  await session.receipt(frame, 'held')
  await check('held')
  await workbench.send(sessionId, 'Blocked while held', {}, 409)
  await session.receipt(frame, 'expired', 'refused')
  await check('failed')
  const next = await workbench.send(sessionId, 'A new request after refusal')
  assert.equal((await session.frame(1)).msg_id, next)
})

test('Claude project hooks only synchronize bound prompts and their matching replies', {timeout: 10_000}, async t => {
  const workbench = await fixture(t)
  const {id: sessionId} = await workbench.peer()
  const promptId = randomUUID()
  const hook = event => new Promise((resolve, reject) => {
    const proc = execFile(process.execPath, ['apps/client/src/claude.ts', 'hook'], {
      env: {THREADS_HOME: workbench.home},
    }, (error, stdout) => error ? reject(error) : resolve(stdout.trim()))
    proc.stdin.end(JSON.stringify({session_id: sessionId, prompt_id: promptId, ...event}))
  })
  const prompt = {hook_event_name: 'UserPromptSubmit', prompt: 'Native prompt'}
  const stop = {hook_event_name: 'Stop', last_assistant_message: 'Native answer'}
  assert.equal(await hook(prompt), '{}')
  await workbench.bind(sessionId)
  await hook(stop)
  const texts = async () => (await workbench.state()).messages.filter(m => m.provider === 'claude').map(m => m.text)
  assert.deepEqual(await texts(), [])
  await hook(prompt)
  await hook(prompt)
  await hook(stop)
  await hook(stop)
  assert.deepEqual(await texts(), ['Native prompt', 'Native answer'])
})

test('a bound Coordinator and Claude child exchange messages through the shared bridge', {timeout: 10_000}, async t => {
  const workbench = await fixture(t)
  const session = await workbench.peer()
  const {id: sessionId} = session
  const {home, rpc, threadId} = workbench
  await workbench.bind(sessionId)

  const {id: projectId, path} = await workbench.state()
  const coordinatorId = randomUUID()
  const db = openWorkbench(home)
  try {
    db.action(readRequest({type: 'bindCoordinator', projectId, sessionId: coordinatorId, requestId: randomUUID()}),
      {path, session: {id: coordinatorId, name: 'Synthetic Coordinator'}})
  } finally {
    db.close()
  }

  const task = {coordinatorId, threadId, requestId: randomUUID(), text: 'Review the export fixture.'}
  await assert.rejects(rpc('threads/sendToThread', {...task, coordinatorId: randomUUID()}))
  const sent = await rpc('threads/sendToThread', task)
  const frame = await session.frame(0)
  assert.equal(frame.msg_id, sent.messageId)
  assert.ok(frame.message.content.includes(`[Threads message:${sent.messageId} from:coordinator]\n${task.text}`))
  assert.deepEqual(await rpc('threads/sendToThread', task), sent)
  assert.equal(session.connections.length, 1)

  const promptId = randomUUID()
  const reply = 'The export fixture passes.'
  assert.deepEqual(await rpc('claude/prompt', {sessionId, promptId, prompt: frame.message.content}), {recorded: true})
  assert.deepEqual(await rpc('claude/stop', {sessionId, promptId, reply}), {recorded: true})
  assert.deepEqual(await rpc('threads/result', {coordinatorId, ...sent}), {delivery: 'answered', reply, error: null})
  assert.equal(await rpc('threads/result', {coordinatorId: randomUUID(), ...sent}), null)

  const report = {provider: 'claude', sessionId, requestId: randomUUID(), text: 'The review is ready.'}
  await assert.rejects(rpc('threads/sendToCoordinator', {...report, provider: 'antigravity'}))
  const reported = await rpc('threads/sendToCoordinator', report)
  assert.deepEqual(await rpc('threads/sendToCoordinator', report), reported)
  const receipt = {provider: report.provider, sessionId, ...reported}
  assert.deepEqual(await rpc('threads/reportResult', receipt), {delivery: 'waiting', error: null})
  assert.equal(await rpc('threads/reportResult', {...receipt, provider: 'antigravity'}), null)

  const reports = (await workbench.state()).messages.filter(message => message.text === report.text)
  assert.deepEqual(reports.map(({id, threadId, sender}) => [id, threadId, sender]), [[reported.messageId, null, 'claude']])
})

test('queued child images survive disconnect and only go to the original idle Desktop session', {timeout:15000}, async t => {
  const w = await fixture(t)
  const original = await w.peer()
  const {id} = original
  await w.bind(id)
  const projectId = (await w.state()).id
  const sameName = await w.peer(undefined, process.pid+1)
  original.register({procStart:'expired'})
  assert.equal((await w.state()).threads[0].sessionStatus,'offline')
  const mode = 'queue'
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  for (const bad of [['/tmp/other.png'], ['PHN2Zy8+'], Array(5).fill(png)]) {
    await w.send(id,'',{pictures:bad,mode},400)
  }
  const request = {requestId:randomUUID(),mode,pictures:[png]}
  const first = await w.send(id,'',request)
  assert.equal(await w.send(id,'',request),first)
  const second = await w.send(id,'later',{mode})
  const third = await w.send(id,'withdraw before a send',{mode})
  await w.post({type:'cancelCoordinator',projectId,messageId:third})
  await w.restart()
  const read = async id => (await w.state()).messages.find(m=>m.id===id)
  assert.equal((await read(first)).delivery,'scheduled')
  assert.equal((await read(third)).delivery,'withdrawn')
  const image = (await read(first)).attachments[0]
  assert.match(image.url,/^\/api\/media\/[0-9a-f]{64}$/)
  assert.equal(Buffer.from(await (await w.media(image.url)).arrayBuffer()).toString('base64'),png)
  assert.ok(!JSON.stringify(await w.state()).includes(w.home))
  sameName.register({sessionId:id,entrypoint:'cli'})
  assert.equal((await w.state()).threads[0].sessionStatus,'offline')
  original.register({status:'active'})
  assert.equal((await w.state()).threads[0].sessionStatus,'active')
  await wait(3250)
  assert.equal(original.connections.length,0)
  assert.equal(sameName.connections.length,0)
  original.register({procStart:'expired'})
  sameName.register({sessionId:id})
  await wait(3200)
  const frame = await sameName.frame(0)
  assert.equal(frame.msg_id,first)
  const path = frame.message.content.match(/(\/[^\n]*paste-[a-f0-9-]+\.png)/)[1]
  assert.ok(path.startsWith(w.home+'/'))
  assert.equal(readFileSync(path).toString('base64'),png)
  assert.equal((await read(second)).delivery,'scheduled')
  const promptId = randomUUID()
  await w.rpc('claude/prompt',{sessionId:id,promptId,prompt:frame.message.content})
  await w.rpc('claude/stop',{sessionId:id,promptId,reply:'done'})
  await wait(3200)
  assert.equal((await sameName.frame(1)).msg_id,second)
  assert.equal(sameName.connections.length,2)
})

test('a queued prompt cannot follow a rebind, project change or closed child', async t => {
  const w = await fixture(t)
  const original = await w.peer()
  const replacement = await w.peer(undefined,process.pid+1)
  await w.bind(original.id)
  original.register({status:'active'})
  const first = await w.send(original.id,'only for original',{mode:'queue'})
  await w.bind(replacement.id)
  assert.equal((await w.state()).messages.find(m=>m.id===first).delivery,'withdrawn')
  await w.send(original.id,'stale',{mode:'queue'},409)
  replacement.register({status:'active'})
  const second = await w.send(replacement.id,'only while open',{mode:'queue'})
  const projectId = (await w.state()).id
  await w.post({type:'setStatus',projectId,threadId:w.threadId,status:'done'})
  assert.equal((await w.state()).messages.find(m=>m.id===second).delivery,'withdrawn')
  assert.equal(replacement.connections.length,0)
})

test('Claude child activity follows the exact native prompt, survives restart and collapses with its answer', {timeout:12000}, async t => {
  const w = await fixture(t)
  const {id:sessionId} = await w.peer()
  await w.bind(sessionId)
  const promptId = randomUUID()
  const turn = {sessionId,promptId}
  const log = join(w.projectLogs,sessionId+'.jsonl')
  const row = entry=>JSON.stringify({sessionId,cwd:w.cwd,entrypoint:'claude-desktop-3p',...entry})+'\n'
  const assistant = content => row({type:'assistant',message:{stop_reason:'tool_use',content}})
  writeFileSync(log,row({type:'user',promptId:randomUUID()})+assistant([{type:'text',text:'PRIVATE_PAST'}]))
  await w.rpc('claude/prompt',{...turn,prompt:'Check our draft'})
  const activity = async () => (await w.state()).messages.find(m=>m.kind==='activity' && m.threadId===w.threadId)?.activity
  assert.equal((await activity()).status,'running')
  const partial = assistant([{type:'tool_use',name:'Edit',input:{path:'PRIVATE_PATH'}}])
  appendFileSync(log,row({type:'user',promptId})+
    row({type:'assistant',isSidechain:true,message:{stop_reason:'tool_use',content:[{type:'text',text:'PRIVATE_SIDE'}]}})+
    assistant([{type:'thinking',thinking:'PRIVATE_REASONING'}, {type:'text',text:'Checking the files.'},
      {type:'tool_use',name:'Read',input:{path:'PRIVATE_PATH'}},{type:'tool_use',name:'Bash',input:{command:'PRIVATE_COMMAND'}}])+
    row({type:'user',message:{content:[{type:'tool_result',content:'PRIVATE_OUTPUT'}]}})+partial.slice(0,15))
  await eventually(async () => (await activity())?.steps.length===3)
  assert.deepEqual((await activity()).steps.map(step=>step.text),['Checking the files.','读取文件','运行命令'])
  appendFileSync(log,partial.slice(15))
  await eventually(async () => (await activity())?.steps.length===4)
  const before = await activity()
  await w.restart()
  assert.deepEqual(await activity(),before)
  appendFileSync(log,row({type:'assistant',message:{stop_reason:'end_turn',content:[{type:'text',text:'PRIVATE_FINAL'}]}})+
    row({type:'user',promptId:randomUUID()})+assistant([{type:'text',text:'PRIVATE_NEXT'}]))
  await w.rpc('claude/stop',{...turn,reply:'Finished.'})
  const state = await w.state()
  assert.equal(JSON.stringify(state).includes('PRIVATE_'),false)
  const finished = await activity()
  assert.equal(finished.status,'completed')
  assert.ok(finished.completedAt>=finished.startedAt)
  assert.deepEqual(finished.steps,before.steps)
  assert.deepEqual(state.messages.slice(-3).map(m=>m.kind),['prompt','activity','reply'])
  await w.bind(null)
  assert.equal(await activity(),undefined)
})
