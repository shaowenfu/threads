import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {WebSocketServer} from 'ws'
import {createWorkbenchServer} from '../../apps/web/src/index.ts'
import {handleAntigravityStopHook, startAntigravitySidecarBridge} from '../../packages/adapters/src/antigravity-session.ts'
import {threadsMessageId} from '../../packages/protocol/src/antigravity.ts'

export async function openDiscussionFixture({assistants=false,unloaded=false} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'threads-discussion-'))
  const home = join(root, 'workbench')
  const cwd = join(root, 'project')
  const socketPath = join(root, 'codex.sock')
  for (const dir of [home, cwd]) mkdirSync(dir, {mode:0o700})
  const ownerId = randomUUID()
  const sessionId = randomUUID()
  const nativeProjectId = randomUUID()
  const codexSends = []
  const gravitySends = []
  const assistantStarts = []
  const assistantSends = []
  const assistantPeers = new Map()
  const privateTurns = []
  const requests = []
  const unexpected = []
  let projectId, threadId, origin, app, gravity, gravityBusy
  let closed = false
  const control = createServer()
  const desktop = new WebSocketServer({server:control})
  const session = {id:ownerId, cwd, name:'Synthetic Codex', source:'vscode', originator:'Codex Desktop'}
  function codexTurns() {
    return [...(unloaded?[]:codexSends), ...privateTurns]
      .sort((first, second) => second.sequence - first.sequence)
  }
  function turnView(row, params) {
    const {turnId:id, startedAt, status, items} = row
    return {id, startedAt, status, ...(status === 'completed' ? {completedAt:Date.now()/1000} : {}),
      ...(params.itemsView === 'summary' ? {items} : {})}
  }
  function finishAssistant(row, status, text) {
    assert.equal(row.status,'inProgress','Synthetic assistant has already finished')
    const peer = assistantPeers.get(row.threadId)
    assert.equal(peer?.readyState,1,'Synthetic assistant connection closed before its result')
    const items = [{id:row.userItemId,type:'userMessage',content:row.input}]
    if (status==='completed') items.push({id:randomUUID(),type:'agentMessage',phase:'final_answer',text})
    row.status = status
    peer.send(JSON.stringify({method:'turn/completed',params:{
      threadId:row.threadId,turnId:row.turnId,turn:{id:row.turnId,status,items},
    }}))
    return row
  }

  function answerAssistant(text,{index=assistantSends.length-1}={}) {
    const row = assistantSends[index]
    assert.ok(row,'No synthetic assistant request to answer')
    return finishAssistant(row,'completed',text)
  }

  function rejectAssistant({index=assistantSends.length-1}={}) {
    const row = assistantSends[index]
    assert.ok(row,'No synthetic assistant request to reject')
    return finishAssistant(row,'failed')
  }

  let sequence = 0
  desktop.on('connection', peer => peer.on('message', raw => {
    const {id, method, params} = JSON.parse(raw)
    requests.push({method,params})
    if (method === 'initialized') return
    let result = {}
    if (method === 'thread/list') {
      const matches = (!params.cwd || params.cwd === cwd) &&
        (!params.includedThreadIds || params.includedThreadIds.includes(ownerId))
      result = {data:matches ? [{...session, status:{type:unloaded?'notLoaded':'idle'}}] : []}
    } else if (method === 'thread/queue/add' && params.threadId === ownerId) {
      const {clientUserMessageId:messageId, input} = params
      const turnId = randomUUID()
      const queueId = randomUUID()
      codexSends.push({messageId, queueId, turnId, sequence:++sequence, text:input[0].text,
        sessionId:params.threadId, status:'inProgress', startedAt:Date.now()/1000,
        items:[{id:randomUUID(),type:'userMessage',clientUserMessageId:messageId,content:input}]})
      result = {queuedSubmission:{id:queueId,clientUserMessageId:messageId}}
    } else if (method === 'thread/queue/list' && params.threadId === ownerId) {
      result = {data:unloaded?codexSends.map(row=>({id:row.queueId,clientUserMessageId:row.messageId})):[]}
    } else if (method === 'thread/resume' && unloaded && params.threadId===ownerId && params.excludeTurns===true) {
      unloaded=false
      result={thread:{...session,turns:[],status:{type:'idle'}}}
    } else if (method === 'thread/turns/list' && params.threadId === ownerId) {
      result = {data:codexTurns().slice(0,params.limit).map(row => turnView(row, params))}
    } else if (method === 'thread/items/list' && params.threadId === ownerId) {
      const row = codexTurns().find(turn => turn.turnId === params.turnId)
      const items = params.sortDirection === 'desc' ? row?.items.toReversed() : row?.items
      result = {data:(items ?? []).slice(0,params.limit).map(item => ({turnId:params.turnId,item}))}
    } else if (assistants && method==='model/list') {
      result = {data:[]}
    } else if (assistants && method==='account/rateLimits/read') {
      result = {ordinaryUsageAllowed:true}
    } else if (assistants && method==='thread/start' && params.ephemeral===true) {
      const threadId = randomUUID()
      assistantStarts.push({threadId,cwd:params.cwd,params})
      assistantPeers.set(threadId,peer)
      result = {
        thread:{id:threadId,cwd:params.cwd,ephemeral:true},
        sandbox:{type:'readOnly',networkAccess:false,access:{
          type:'restricted',includePlatformDefaults:false,readableRoots:[params.cwd],
        }},
      }
    } else if (assistants && method==='mcpServerStatus/list' && (!params.threadId || assistantPeers.get(params.threadId)===peer)) {
      result = {data:[]}
    } else if (assistants && method==='turn/start' && assistantPeers.get(params.threadId)===peer) {
      const {threadId,cwd,input} = params
      const turnId = randomUUID()
      const userItemId = randomUUID()
      assistantSends.push({threadId,cwd,turnId,input,userItemId,question:input[0]?.text,status:'inProgress'})
      result = {turn:{id:turnId,status:'inProgress',items:[{id:userItemId,type:'userMessage',content:input}]}}
    } else if (assistants && method==='turn/interrupt' && assistantPeers.get(params.threadId)===peer) {
      const row = assistantSends.find(item => item.threadId===params.threadId && item.turnId===params.turnId)
      if (row?.status==='inProgress') finishAssistant(row,'interrupted')
    } else if (method !== 'initialize') {
      unexpected.push(method)
      peer.send(JSON.stringify({id,error:{code:-32601,message:'Unsupported synthetic method'}}))
      return
    }
    peer.send(JSON.stringify({id,result}))
  }))

  async function startServer() {
    const forbidden = () => assert.fail('Discussion fixture must not launch a native process or read model accounts')
    app = createWorkbenchServer(home,socketPath,{dir:join(root,'empty-registry')},
      {claudeProjects:join(root,'empty-claude'),antigravityBrain:join(root,'empty-antigravity')},forbidden,forbidden,forbidden)
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    origin = 'http://127.0.0.1:' + app.server.address().port
  }
  async function stopServer() {
    if (!app) return
    const stopped = once(app.server,'close')
    app.close()
    await stopped
    app = undefined
  }
  async function state() {
    return (await fetch(origin+'/api/state')).json()
  }
  async function project() {
    return (await state()).projects.find(row => row.id === projectId)
  }
  async function action(fields) {
    const response = await fetch(origin+'/api/action',{
      method:'POST', headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({requestId:randomUUID(),projectId,...fields}),
    })
    return {status:response.status,body:await response.json()}
  }
  async function requireAction(fields) {
    const {status,body} = await action(fields)
    assert.equal(status,200,body.error)
    return body
  }
  async function until(label, predicate, timeout=12_000) {
    const end = Date.now()+timeout
    let snapshot
    do {
      snapshot = await project()
      if (await predicate(snapshot)) return snapshot
      await wait(30)
    } while(Date.now()<end)
    assert.fail(label+'\n'+JSON.stringify(snapshot?.discussion ?? snapshot))
  }
  const connectGravity = async () => {
    if (gravity) return
    gravity = startAntigravitySidecarBridge({
      socketPath:app.antigravitySocketPath, reconnectDelayMs:30,
      service:{
        lsAddress:'synthetic', csrfToken:'isolated-fixture', projectId:nativeProjectId, projectCwd:cwd,
        fetchImpl:async (url,opts) => {
          const row = {id:sessionId,metadata:{projectId:nativeProjectId},
            annotations:{title:'Synthetic Antigravity'},
            state:{runState:gravityBusy ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE'}}
          if (url.endsWith('/ListConversations')) return Response.json({conversations:[row]})
          assert.ok(url.endsWith('/GetConversation'),url)
          return Response.json(JSON.parse(opts.body).conversationId===sessionId ? {conversation:row} : {})
        },
        execSend:async args => {
          assert.deepEqual(args.slice(0,3),['send-message','--as-user',sessionId])
          const messageId = threadsMessageId(args[3])
          assert.ok(messageId)
          gravitySends.push({messageId,sessionId,text:args[3]})
          gravityBusy = messageId
          return {stdout:'ok',stderr:''}
        },
      },
    })
    await until('Antigravity synthetic sidecar did not connect',async () => (await state()).antigravityConnected)
  }
  const disconnectGravity = async () => {
    gravity?.close()
    gravity = undefined
    await until('Antigravity synthetic sidecar did not disconnect',async () => !(await state()).antigravityConnected)
  }

  function answerCodex(text,{index=codexSends.length-1,steer,commentary,tool,phase='final_answer'}={}) {
    const row = codexSends[index]
    assert.ok(row,'No synthetic Codex request to answer')
    if (steer) row.items.push({id:randomUUID(),type:'userMessage',content:[{type:'text',text:steer}]})
    if (commentary) row.items.push({id:randomUUID(),type:'agentMessage',phase:'commentary',text:commentary})
    if (tool) row.items.push({id:randomUUID(),type:'commandExecution',command:tool})
    row.items.push({id:randomUUID(),type:'agentMessage',phase,text})
    row.status = 'completed'
    return row
  }

  function privateCodex(prompt, reply) {
    const turnId = randomUUID()
    privateTurns.push({turnId, sequence:++sequence, status:'completed', startedAt:Date.now()/1000,
      items:[
        {id:randomUUID(),type:'userMessage',content:[{type:'text',text:prompt}]},
        {id:randomUUID(),type:'agentMessage',phase:'final_answer',text:reply},
      ]})
    return turnId
  }

  async function answerGravity(text,{index=gravitySends.length-1,steer,merged,tool,terminationReason='NO_TOOL_CALL'}={}) {
    const row = gravitySends[index]
    assert.ok(row,'No synthetic Antigravity request to answer')
    const transcriptPath = join(root,`gravity-${randomUUID()}.jsonl`)
    const input = merged ? row.text+'\n'+merged : row.text
    const transcript = [
      {type:'USER_INPUT',content:'<USER_REQUEST>\n'+input+'\n</USER_REQUEST>'},
      ...(steer ? [{type:'USER_INPUT',content:steer}] : []),
      ...(tool ? [{type:'PLANNER_RESPONSE',content:tool,tool_calls:[{name:'read_file'}]}] : []),
      {type:'PLANNER_RESPONSE',content:text},
    ]
    writeFileSync(transcriptPath,transcript.map(line => JSON.stringify(line)).join('\n'))
    if (row.messageId === gravityBusy) gravityBusy = undefined
    await handleAntigravityStopHook({hookEventName:'Stop',conversationId:sessionId,projectId:nativeProjectId,
      transcriptPath,terminationReason},{socketPath:app.antigravitySocketPath})
    return row
  }

  const restart = async () => {
    const wasConnected = Boolean(gravity)
    gravity?.close()
    gravity = undefined
    await stopServer()
    await startServer()
    if (wasConnected) await connectGravity()
    return origin
  }
  async function close() {
    if (closed) return
    closed = true
    gravity?.close()
    await stopServer()
    for (const peer of desktop.clients) peer.terminate()
    desktop.close()
    if (control.listening) await new Promise(resolve => control.close(resolve))
    rmSync(root,{force:true,recursive:true})
    assert.deepEqual(unexpected,[])
  }

  try {
    control.listen(socketPath)
    await once(control,'listening')
    chmodSync(socketPath,0o600)
    await startServer()
    projectId = (await requireAction({type:'createProject',name:'Synthetic discussion',path:cwd})).id
    await requireAction({type:'bindCoordinator',sessionId:ownerId})
    await connectGravity()
    threadId = (await requireAction({type:'inviteMember',provider:'antigravity',sessionId,nativeProjectId})).id
    const discussion = async (op,fields={}) => action({
      type:'discussion',op,ownerId,threadId,sessionId,version:(await project()).discussion?.version ?? 0,...fields,
    })
    return {get origin(){return origin},home,cwd,projectId,ownerId,threadId,sessionId,nativeProjectId,
      state,project,action,discussion,until,codexSends,gravitySends,requests,answerCodex,privateCodex,answerGravity,
      connectGravity,disconnectGravity,restart,close,assistantStarts,assistantSends,answerAssistant,rejectAssistant,
      counts:() => ({codex:codexSends.length,antigravity:gravitySends.length})}
  } catch (error) {
    await close()
    throw error
  }
}
