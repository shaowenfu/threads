import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as wait} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {
  callBridgeRpc,
  extractReplyFromTranscript,
  handleAntigravityStopHook,
  sendAntigravityMessage,
  startAntigravitySidecarBridge,
} from '../packages/adapters/src/antigravity-session.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

test('Antigravity right-pane binding delivers messages, wakes session, recovers after restart, and auto-replies via Stop hook', {timeout: 16000}, async t => {
  const home = mkdtempSync(join(tmpdir(), 'threads-ag-'))
  const sessionId = randomUUID()
  const archivedId = randomUUID()
  const csrfToken = 'test-csrf-token'
  const sentCalls = []
  let loseReceipt = false

  // Mock Antigravity ConversationService HTTP server
  const lsServer = createServer(async (req, res) => {
    assert.equal(req.headers['x-antigravity-csrf-token'], csrfToken)
    assert.equal(req.headers['connect-protocol-version'], '1')
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : {}
    res.writeHead(200, {'Content-Type': 'application/json'})
    if (req.url === '/product.v1.ConversationService/ListConversations') {
      res.end(JSON.stringify({
        conversations: [
          {
            id: sessionId,
            metadata: {projectId: 'proj-1'},
            annotations: {title: 'Antigravity 主工作会话', archived: false},
            state: {runState: 'RUN_STATE_IDLE'},
          },
          {
            id: archivedId,
            metadata: {projectId: 'proj-1'},
            annotations: {title: '已归档会话', archived: true},
            state: {runState: 'RUN_STATE_IDLE'},
          },
        ],
      }))
      return
    }
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      if (body.conversationId === sessionId) {
        res.end(JSON.stringify({
          id: sessionId,
          metadata: {projectId: 'proj-1'},
          annotations: {title: 'Antigravity 主工作会话', archived: false},
          state: {runState: 'RUN_STATE_IDLE'},
        }))
        return
      }
      res.end(JSON.stringify({}))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  lsServer.listen(0, '127.0.0.1')
  await once(lsServer, 'listening')
  const lsAddress = `127.0.0.1:${lsServer.address().port}`

  let service
  let sidecar
  t.after(async () => {
    sidecar?.close()
    service?.close()
    lsServer.close()
    rmSync(home, {recursive: true, force: true})
  })

  async function listen() {
    service = createWorkbenchServer(home)
    service.server.listen(0, '127.0.0.1')
    await once(service.server, 'listening')
    return 'http://127.0.0.1:' + service.server.address().port
  }

  let origin = await listen()
  let connected = false
  sidecar = startAntigravitySidecarBridge({
    socketPath: service.antigravitySocketPath,
    reconnectDelayMs: 50,
    service: {
      lsAddress,
      csrfToken,
      execSend: async args => {
        sentCalls.push(args)
        if (loseReceipt) throw Error('agentapi timed out')
        return {stdout: 'ok', stderr: ''}
      },
    },
    onConnected: () => { connected = true },
  })
  for (let i = 0; i < 40 && !connected; i++) await wait(25)
  assert.equal(connected, true)

  async function project() {
    const state = await fetch(origin + '/api/state').then(r => r.json())
    return state.projects[0]
  }
  const {id: projectId} = await project()

  async function post(action, status = 200) {
    const response = await fetch(origin + '/api/action', {
      method: 'POST',
      headers: {origin, 'content-type': 'application/json'},
      body: JSON.stringify({projectId, requestId: randomUUID(), ...action}),
    })
    const body = await response.json()
    assert.equal(response.status, status, body.error)
    return body.id
  }

  // 1. Discover Antigravity sessions. This unscoped host does not expose
  // the folder. Require one explicit mapping before accepting an invitation.
  const directory=await fetch(origin + '/api/session-directory?provider=antigravity&projectId='+projectId).then(r=>r.json())
  assert.deepEqual(directory.sessions.map(s=>[s.id,s.role]),[[sessionId,'unconfirmed']])
  await post({type:'inviteMember',provider:'antigravity',sessionId},409)
  await post({type:'mapSessionDirectory',sessionId,nativeProjectId:'proj-1',expectedPath:(await project()).path})
  const listed = await fetch(origin + '/api/antigravity/sessions?projectId=' + projectId).then(r => r.json())
  assert.equal(listed.connected, true)
  assert.deepEqual(listed.sessions, [{
    id: sessionId,
    name: 'Antigravity 主工作会话',
    status: 'idle',
    provider: 'antigravity',
    projectId: 'proj-1',
  }])

  // 2. Create right-hand thread and bind it to the real Antigravity session ID
  const threadId = await post({type: 'createThread', title: 'Antigravity 接入', text: ''})
  await post({type: 'bindThread', threadId, provider: 'antigravity', sessionId})

  // 3. Restart workbench server and confirm binding + sidecar reconnect survive restart
  connected = false
  service.close()
  await once(service.server, 'close')
  origin = await listen()
  for (let i = 0; i < 60 && !connected; i++) await wait(50)
  assert.equal(connected, true)

  const restoredProject = await project()
  const restoredThread = restoredProject.threads.find(item => item.id === threadId)
  assert.equal(restoredThread.provider, 'antigravity')
  assert.equal(restoredThread.sessionId, sessionId)
  assert.equal(restoredThread.sessionName, 'Antigravity 主工作会话')

  // 4. Send message from web right pane -> invokes agentapi send-message --as-user
  const msgId = await post({type: 'sendThread', threadId, sessionId, text: '请确认你已收到网页消息'})
  assert.equal(sentCalls.length, 1)
  assert.equal(sentCalls[0][0], 'send-message')
  assert.equal(sentCalls[0][1], '--as-user')
  assert.equal(sentCalls[0][2], sessionId)
  assert.ok(sentCalls[0][3].includes(`[Threads message:${msgId} from:user]`))
  assert.ok(sentCalls[0][3].includes('请确认你已收到网页消息'))

  // Concurrent send while running is rejected with 409
  await post({type: 'sendThread', threadId, sessionId, text: '重复并发'}, 409)

  // 5. Simulate Antigravity Stop hook with synthetic transcript + truncated full reply
  const transcriptPath = join(home, 'transcript.jsonl')
  const fullPath = join(home, 'transcript_full.jsonl')
  writeFileSync(transcriptPath, [
    JSON.stringify({step_index: 1, type: 'USER_INPUT', content: 'PRIVATE_EARLIER_TURN'}),
    JSON.stringify({step_index: 2, type: 'PLANNER_RESPONSE', content: 'PRIVATE_EARLIER_REPLY'}),
    JSON.stringify({step_index: 3, type: 'USER_INPUT', content: sentCalls[0][3]}),
    JSON.stringify({step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{name: 'read_file'}]}),
    JSON.stringify({step_index: 5, type: 'PLANNER_RESPONSE', content: '截断预览...', truncated_fields: ['content']}),
  ].join('\n') + '\n')
  writeFileSync(fullPath, [
    JSON.stringify({step_index: 5, type: 'PLANNER_RESPONSE', content: '已收到来自 Threads 网页的消息，这是完整回复。'}),
  ].join('\n') + '\n')

  const hookResult = await handleAntigravityStopHook({
    hookEventName: 'Stop',
    conversationId: sessionId,
    transcriptPath,
    terminationReason: 'NO_TOOL_CALL',
  }, {socketPath: service.antigravitySocketPath})
  assert.deepEqual(hookResult, {})

  // Verify reply automatically appears in the right-hand thread and no private text leaked
  const afterReply = await project()
  const threadMessages = afterReply.messages.filter(m => m.threadId === threadId && (m.kind === 'prompt' || m.kind === 'reply'))
  assert.equal(threadMessages.length, 2)
  assert.equal(threadMessages[0].kind, 'prompt')
  assert.equal(threadMessages[0].delivery, 'answered')
  assert.equal(threadMessages[0].provider, 'antigravity')
  assert.equal(threadMessages[1].kind, 'reply')
  assert.equal(threadMessages[1].text, '已收到来自 Threads 网页的消息，这是完整回复。')
  assert.equal(JSON.stringify(afterReply).includes('PRIVATE_EARLIER'), false)

  // Coordinator requests are scoped to the actual bound conversation.
  const coordinatorId = randomUUID()
  const opts = {coordinatorId,threadId,requestId:randomUUID(),text:'请回复测试编号'}
  const rpc = (method,params) => callBridgeRpc(service.antigravitySocketPath,method,params)
  await assert.rejects(rpc('threads/sendToThread',opts))
  const other = await post({type:'createThread',title:'其他子会话',text:''})
  await post({type:'bindThread',threadId:other,provider:'antigravity',sessionId},409)
  const db = openWorkbench(home)
  const check = {path:db.location(projectId),session:{id:coordinatorId,name:'Coordinator'}}
  db.action(readRequest({type:'bindCoordinator',projectId,sessionId:coordinatorId,requestId:randomUUID()}),check)
  db.close()
  assert.deepEqual(await rpc('threads/list',{coordinatorId:randomUUID()}),{threads:[]})
  assert.deepEqual(await rpc('threads/list',{coordinatorId}),{threads:[{threadId,title:'Antigravity 接入',status:'open'}]})
  assert.equal((await rpc('threads/status',opts)).status,'idle')
  const sent = await rpc('threads/sendToThread',opts)
  await post({type:'sendThread',threadId,sessionId,text:'网页并发提交'},409)
  assert.deepEqual(await rpc('threads/sendToThread',opts),sent)
  assert.equal(sentCalls.length,2)
  assert.match(sentCalls[1][3],/from:coordinator/u)
  await post({type:'bindThread',threadId,sessionId:null},409)
  assert.equal((await rpc('antigravity/reply',{sessionId,messageId:msgId,reply:'wrong'})).updated,false)
  const completed = {sessionId,...sent,reply:'编号已收到'}
  assert.equal((await rpc('antigravity/reply',completed)).updated,true)
  assert.equal((await rpc('antigravity/reply',completed)).updated,false)
  assert.equal(await rpc('threads/result',{coordinatorId:randomUUID(),...sent}),null)
  assert.equal((await rpc('threads/result',{coordinatorId,...sent})).reply,completed.reply)
  const records=(await project()).messages
  assert.equal(records.find(m=>m.id===sent.messageId).sender,'coordinator')
  assert.ok(records.filter(m=>['prompt','reply'].includes(m.kind)).every(m=>m.threadId===threadId))

  // A lost agentapi receipt is ambiguous. A matching Stop can still arrive.
  loseReceipt = true
  const request = {...opts,requestId:randomUUID()}
  const late = await rpc('threads/sendToThread',request)
  const result = sent => rpc('threads/result',{coordinatorId,...sent})
  assert.equal((await result(late)).delivery,'unknown')
  assert.deepEqual(await rpc('threads/sendToThread',request),late)
  assert.equal(sentCalls.length,3)
  writeFileSync(transcriptPath,[
    {type:'USER_INPUT',content:'<USER_REQUEST>\n'+sentCalls[2][3]+'\n</USER_REQUEST>'},
    {type:'PLANNER_RESPONSE',content:'延迟回信'},
  ].map(line=>JSON.stringify(line)).join('\n'))
  const stop = () => handleAntigravityStopHook({conversationId:sessionId,transcriptPath},{socketPath:service.antigravitySocketPath})
  await Promise.all([stop(),stop()])
  assert.deepEqual(await result(late),{delivery:'answered',reply:'延迟回信',error:null})
  assert.equal((await project()).messages.filter(m=>m.text==='延迟回信').length,1)

  // A newer request supersedes the old unconfirmed one, even after completion.
  const missed = await rpc('threads/sendToThread',{...opts,requestId:randomUUID()})
  loseReceipt = false
  const next = await rpc('threads/sendToThread',{...opts,requestId:randomUUID()})
  const stale = {sessionId,...missed,reply:'旧回复'}
  assert.equal((await rpc('antigravity/reply',stale)).updated,false)
  await rpc('antigravity/reply',{sessionId,...next,terminationReason:'USER_CANCELED',reply:'中间结果'})
  assert.equal((await result(next)).delivery,'cancelled')
  assert.equal((await result(next)).reply,null)
  assert.equal((await rpc('antigravity/reply',stale)).updated,false)
  assert.equal(await rpc('antigravity/pendingForSession',{sessionId}),null)
  await post({type:'bindThread',threadId,sessionId:null})
  assert.deepEqual(await rpc('threads/list',{coordinatorId}),{threads:[]})
  const invited=await post({type:'inviteMember',provider:'antigravity',sessionId})
  assert.equal((await project()).threads.find(t=>t.id===invited).sessionId,sessionId)
  await assert.rejects(rpc('threads/sendToThread',{...opts,requestId:randomUUID()}))
})

test('extractReplyFromTranscript ignores unmatched turns and returns null without matching marker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'threads-transcript-'))
  try {
    const file = join(dir, 'transcript.jsonl')
    writeFileSync(file, [
      JSON.stringify({step_index: 1, type: 'USER_INPUT', content: '普通私聊'}),
      JSON.stringify({step_index: 2, type: 'PLANNER_RESPONSE', content: '普通私聊回复'}),
    ].join('\n'))
    assert.equal(extractReplyFromTranscript(file, randomUUID()), null)
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
})

test('a later user turn or unfinished tool call cannot be mistaken for a Threads reply', t => {
  const dir=mkdtempSync(join(tmpdir(),'threads-stop-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'transcript.jsonl')
  const id=randomUUID()
  const prompt={type:'USER_INPUT',content:'[Threads message:'+id+' from:coordinator]\nTest'}
  const answer={type:'PLANNER_RESPONSE',content:'first answer'}
  for (const items of [
    [prompt,answer,{type:'USER_INPUT',content:'private'},{type:'PLANNER_RESPONSE',content:'private reply'}],
    [prompt,answer,{type:'PLANNER_RESPONSE',content:'not final',tool_calls:[{name:'read_file'}]}]
  ]) {
    writeFileSync(file,items.map(x=>JSON.stringify(x)).join('\n'))
    assert.equal(extractReplyFromTranscript(file,id),null)
  }
})

test('the sidecar filters to the configured Antigravity project when discovery needs a fallback', async () => {
  const {listAntigravitySessions,getAntigravitySession} = await import('../packages/adapters/src/antigravity-session.ts')
  const id=randomUUID(),foreign=randomUUID()
  const local={id,metadata:{projectId:'project'},annotations:{title:'Selected'},state:{runState:'RUN_STATE_IDLE'}}
  const other={id:foreign,metadata:{projectId:'foreign'},annotations:{title:'PRIVATE'}}
  const service={projectId:'project',lsAddress:'localhost',csrfToken:'test',
    fetchImpl:async(url,init)=>{
      const body=JSON.parse(init.body)
      if (url.endsWith('GetConversation')) return Response.json({conversation:other})
      return Response.json({conversations:body.projectId?[]:[local,other]})
    }}
  assert.deepEqual((await listAntigravitySessions(service)).map(s=>s.id),[id])
  assert.equal(await getAntigravitySession(service,foreign),null)
  assert.equal(await getAntigravitySession(service,id),null)
})

test('sendAntigravityMessage only falls back when --as-user itself is unsupported', async () => {
  for (const [diagnostic, fallback] of [
    ['flag --as-user is only available to sidecars', true],
    ['Error: unknown flag: --as-user', true],
    ['unknown flag: --unrelated', false],
    ['Command timed out', false],
    ['Command failed: agentapi send-message --as-user ...\nunknown flag: --as-user', false],
  ]) {
    const calls = []
    const execSend = async args => {
      calls.push(args[1])
      if (calls.length === 1) throw Object.assign(new Error('exit 1'), {stderr: diagnostic})
      return {stdout: 'ok', stderr: ''}
    }
    const send = sendAntigravityMessage({execSend}, randomUUID(), randomUUID(), 'hello', 'coordinator')
    if (fallback) await send
    else await assert.rejects(send)
    assert.deepEqual(calls, fallback ? ['--as-user','--title=Threads'] : ['--as-user'], diagnostic)
  }
})

test('extractReplyFromTranscript ignores quoted markers in later turns and allows trailing system notices', t => {
  const dir = mkdtempSync(join(tmpdir(), 'threads-marker-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const file = join(dir, 'transcript.jsonl')
  const id = randomUUID()
  const marker = `[Threads message:${id} from:coordinator]`

  // A later user turn quoting an old marker must not be mistaken for the original turn.
  writeFileSync(file, [
    {step_index: 1, type: 'USER_INPUT', content: `${marker}\n原始任务`},
    {step_index: 2, type: 'PLANNER_RESPONSE', content: '原始回复'},
    {step_index: 3, type: 'USER_INPUT', content: `复述一下 ${marker} 的上下文`},
    {step_index: 4, type: 'PLANNER_RESPONSE', content: '不应串答的回复'},
  ].map(x => JSON.stringify(x)).join('\n') + '\n')
  assert.equal(extractReplyFromTranscript(file, id), null)

  // Trailing non-Threads system/generic notices after the final answer must not hide the reply.
  writeFileSync(file, [
    {step_index: 1, type: 'USER_INPUT', content: `${marker}\n请确认`},
    {step_index: 2, type: 'PLANNER_RESPONSE', content: '最终回复'},
    {step_index: 3, type: 'SYSTEM_MESSAGE', content: '[Message] background task finished'},
    {step_index: 4, type: 'GENERIC', content: 'metadata'},
  ].map(x => JSON.stringify(x)).join('\n') + '\n')
  assert.equal(extractReplyFromTranscript(file, id), '最终回复')
})

test('handleAntigravityStopHook fails canceled/errored matched turns without replying and ignores unmatched Stop errors', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'threads-hook-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const file = join(dir, 'transcript.jsonl')
  const sessionId = randomUUID()
  const matchedId = randomUUID()

  writeFileSync(file, [
    {type: 'USER_INPUT', content: `[Threads message:${matchedId} from:coordinator]\n执行任务`},
    {type: 'PLANNER_RESPONSE', content: '取消前的中间文字'},
  ].map(x => JSON.stringify(x)).join('\n'))

  async function stop(terminationReason, messageId) {
    const replies = []
    await handleAntigravityStopHook({
      hookEventName:'Stop', conversationId:sessionId, transcriptPath:file,
      terminationReason, error:terminationReason === 'ERROR' ? 'private detail' : undefined,
    }, {
      socketPath:join(dir,'unused.sock'),
      callRpc:async (_sock, method, params) => {
        if (method === 'antigravity/pendingForSession') return {messageId}
        if (method === 'antigravity/reply') replies.push(params)
        return {updated:true}
      },
    })
    return replies
  }
  for (const reason of ['USER_CANCELED','ERROR']) {
    const replies = await stop(reason,matchedId)
    assert.equal(replies.length,1)
    assert.equal(replies[0].reply,undefined)
    assert.equal(replies[0].terminationReason,reason)
    assert.equal(JSON.stringify(replies).includes('private detail'),false)
    assert.deepEqual(await stop(reason,randomUUID()),[])
  }
})
