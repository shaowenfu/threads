import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,chmodSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as wait} from 'node:timers/promises'
import {WebSocketServer} from 'ws'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {inspectDelivery} from '../apps/web/src/codex-desktop.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {callBridgeRpc} from '../packages/adapters/src/antigravity-session.ts'

test('Desktop binding scopes each queue entry and reply to an existing conversation', {timeout:16000}, async t => {
  const home = mkdtempSync(join(tmpdir(),'threads-desktop-'))
  const socketPath = join(home,'control.sock')
  const control = createServer()
  const ws = new WebSocketServer({server:control})
  control.listen(socketPath)
  await once(control,'listening')
  chmodSync(socketPath,0o600)
  let service
  t.after(async () => {
    service.close()
    ws.close()
    control.close()
    rmSync(home,{recursive:true,force:true})
  })
  async function listen() {
    service = createWorkbenchServer(home,socketPath)
    service.server.listen(0,'127.0.0.1')
    await once(service.server,'listening')
    return 'http://127.0.0.1:' + service.server.address().port
  }
  let origin = await listen()
  async function project() {
    const state = await fetch(origin+'/api/state').then(r=>r.json())
    return state.projects[0]
  }
  const {id:projectId, path:cwd} = await project()
  const sessionId = randomUUID(), otherId = randomUUID()
  const queue = []
  let submissions = 0, current
  const requests = []
  const session = {id:sessionId, cwd, name:'Coordinator', source:'vscode', preview:'PRIVATE', status:{type:'notLoaded'}}
  ws.on('connection', peer => peer.on('message', data => {
    const {id,method,params} = JSON.parse(data)
    requests.push(method)
    if (method==='initialized') return
    let result = {}
    if (method==='thread/list') {
      if (params.cwd===undefined) {
        // The indexed, exact-ID fallback must still reject another folder.
        assert.deepEqual(params.includedThreadIds,[otherId])
        assert.equal(params.useStateDbOnly,true)
        result={data:[{...session,originator:'Codex Desktop',id:otherId,cwd:home}]}
      } else {
        assert.equal(params.cwd,cwd)
        result={data:[session,{...session,id:otherId,cwd:home},{...session,id:randomUUID(),source:'cli'}]}
      }
    } else if (method==='thread/queue/add') {
      assert.equal(params.threadId,sessionId)
      assert.match(params.input[0].text,/^\[Threads · 创造模式。.*\]\n只发给选中的对话$/u)
      const queuedSubmission = {id:randomUUID(), clientUserMessageId:params.clientUserMessageId}
      queue.push(queuedSubmission)
      submissions++
      result={queuedSubmission}
    } else if (method==='thread/queue/list') {
      result={data:queue}
    } else if (method==='thread/queue/delete') {
      assert.equal(params.queuedSubmissionId,queue[0].id)
      queue.shift()
      result={deleted:true}
    } else if (method==='thread/turns/list' && params.itemsView==='summary') {
      assert.equal(params.threadId,sessionId)
      assert.equal(params.deferImages,true)
      result={data:current ? [
        {id:'match',status:'completed',startedAt:10,durationMs:12000,items:[
          {id:'u',type:'userMessage',clientId:current.clientUserMessageId,content:[{type:'text',text:send.text}]},
          {id:'a',type:'agentMessage',phase:'final_answer',text:'对应的回复'}
        ]},
        {id:'native',startedAt:1,items:[
          {id:'p',type:'userMessage',content:[{type:'text',text:'来自桌面'},
            {type:'image',imageRef:{turnId:'native',itemId:'p',index:1}}]},
          {id:'r',type:'agentMessage',phase:'final_answer',text:'**桌面回复**'}
        ]}
      ] : []}
    } else if (method==='thread/images/read') {
      assert.deepEqual(params,{threadId:sessionId,turnId:'native',itemId:'p',index:1})
      result={url:'data:image/png;base64,iVBORw0KGgo='}
    } else if (method==='thread/turns/list') {
      assert.equal(params.itemsView,'notLoaded')
      result={data:[{id:'other',status:'completed'},{id:'match',status:'completed'}]}
    } else if (method==='thread/items/list') {
      const turnId = params.turnId
      if (params.limit===100) {
        assert.equal(turnId,'match')
        return peer.send(JSON.stringify({id,result:{data:[
          {turnId,item:{type:'agentMessage',id:'comment',phase:'commentary',text:'处理中'}},
          {turnId,item:{type:'commandExecution',id:'exec',command:'PRIVATE'}}
        ]}}))
      }
      const match = turnId==='match'
      const item = params.sortDirection==='asc'
        ? {type:'userMessage', clientId:match ? current.clientUserMessageId : 'unrelated'}
        : {type:'agentMessage',phase:'final_answer',text:match ? '对应的回复' : 'PRIVATE'}
      result={data:[{turnId,item}]}
    } else assert.equal(method,'initialize')
    peer.send(JSON.stringify({id,result}))
  }))
  async function post(action, status=200) {
    const response = await fetch(origin+'/api/action',{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({projectId,requestId:randomUUID(),...action})})
    const body=await response.json()
    assert.equal(response.status,status,body.error)
    return body.id
  }
  const list = await fetch(origin+'/api/coordinators?projectId='+projectId).then(r=>r.json())
  assert.deepEqual(list.sessions,[{id:sessionId,name:'Coordinator',status:'notLoaded'}])
  await post({type:'bindCoordinator',sessionId:otherId},409)
  const send = {type:'sendCoordinator',sessionId,text:'只发给选中的对话'}
  await post(send,409)
  await post({type:'bindCoordinator',sessionId})
  assert.equal((await project()).coordinator.id,sessionId)
  assert.equal(submissions,0)
  await post({type:'message',text:'只保存在网页里'})
  assert.equal(submissions,0)
  const first = {...send,requestId:randomUUID()}
  const [a,b] = await Promise.all([post(first),post(first)])
  assert.equal(a,b)
  assert.equal(submissions,1)
  assert.equal((await project()).messages.at(-1).delivery,'queued')
  await post(send,409)
  await post({type:'cancelCoordinator',messageId:a})
  assert.equal((await project()).messages.at(-1).delivery,'cancelled')
  assert.equal(queue.length,0)
  const second = await post(send)
  current = queue.shift()
  assert.equal(current.clientUserMessageId,second)
  service.close()
  await once(service.server,'close')
  origin = await listen()
  assert.equal((await project()).coordinator.id,sessionId)
  for (let i=0;i<60 && !(await project()).messages.some(m=>m.source==='desktop');i++) await wait(100)
  const restored=await project()
  assert.equal(restored.messages.at(-3).delivery,'answered')
  assert.equal(restored.messages.at(-2).kind,'activity')
  assert.equal(restored.messages.at(-2).activity.steps[0].text,'处理中')
  assert.equal(restored.messages.at(-2).activity.status,'completed')
  assert.equal(restored.messages.at(-1).kind,'reply')
  assert.equal(restored.messages.at(-1).text,'对应的回复')
  assert.equal(restored.messages.filter(m=>m.text==='对应的回复').length,1)
  const native = restored.messages.filter(m=>m.source==='desktop' && m.kind!=='activity')
  assert.deepEqual(native.map(m=>m.text),['来自桌面','**桌面回复**'])
  const imagePath = native[0].attachments[0].url
  assert.match(imagePath,/^\/api\/media\/[0-9a-f]{64}$/u)
  assert.equal((await fetch(origin+imagePath)).headers.get('content-type'),'image/png')
  assert.equal(JSON.stringify(restored).includes('PRIVATE'),false)
  assert.equal(submissions,2)
  assert.ok(!requests.some(m=>['thread/start','thread/resume','turn/start','turn/steer'].includes(m)))
  await post({type:'editProject',name:'工作区',path:home})
  assert.equal((await project()).coordinator,null)
  assert.equal((await project()).messages.some(m=>m.source==='desktop'),false)
  assert.equal((await fetch(origin+imagePath)).status,404)
})

test('an in-progress Desktop turn observed from a different server is not a failed turn', async () => {
  const d={turnId:'live',delivery:'running',sessionId:'session'}
  const rpc = async () => ({data:[{id:'live',status:'interrupted',completedAt:null}]})
  assert.deepEqual(await inspectDelivery(rpc,d),{delivery:'running',turnId:'live'})
})

test('Antigravity child report waits while Coordinator is busy and enqueues once when idle', {timeout:18000}, async t => {
  const home = mkdtempSync(join(tmpdir(),'threads-report-'))
  const socketPath = join(home,'control.sock')
  const control = createServer()
  const ws = new WebSocketServer({server:control})
  control.listen(socketPath)
  await once(control,'listening')
  chmodSync(socketPath,0o600)
  const service = createWorkbenchServer(home,socketPath)
  service.server.listen(0,'127.0.0.1')
  await once(service.server,'listening')
  const origin = 'http://127.0.0.1:' + service.server.address().port
  t.after(async () => {
    service.close()
    ws.close()
    control.close()
    rmSync(home,{recursive:true,force:true})
  })

  async function project() {
    return (await fetch(origin+'/api/state').then(r=>r.json())).projects[0]
  }
  const {id:projectId, path:cwd} = await project()
  const coordinatorId = randomUUID(), childSessionId = randomUUID()
  const db = openWorkbench(home)
  db.action(readRequest({type:'bindCoordinator',projectId,sessionId:coordinatorId,requestId:randomUUID()}),
    {path:cwd,session:{id:coordinatorId,name:'Coordinator'}})
  const {id:threadId} = db.action(readRequest({type:'createThread',projectId,title:'Antigravity 子会话',text:'',requestId:randomUUID()}))
  db.action(readRequest({type:'bindThread',projectId,threadId,provider:'antigravity',sessionId:childSessionId,requestId:randomUUID()}),
    {path:cwd,session:{id:childSessionId,name:'AG Worker'}})
  db.close()

  let busy = true, busyPolls = 0, submissions = 0, queuedInput = '', queuedClientId = ''
  const queue = []
  ws.on('connection', peer => peer.on('message', data => {
    const {id,method,params} = JSON.parse(data)
    if (method === 'initialized') return
    let result = {}
    if (method === 'thread/list') {
      result = {data:[{id:coordinatorId,cwd,name:'Coordinator',source:'vscode',status:{type:busy ? 'notLoaded' : 'idle'}}]}
    } else if (method === 'thread/turns/list' && params.itemsView === 'notLoaded') {
      if (busy) busyPolls++
      result = {data:[busy ? {id:'live',status:'interrupted',completedAt:null} : {id:'live',status:'completed',completedAt:Date.now()}]}
    } else if (method === 'thread/turns/list') {
      result = {data:[]}
    } else if (method === 'thread/queue/list') {
      result = {data:queue}
    } else if (method === 'thread/queue/add') {
      assert.equal(params.threadId,coordinatorId)
      submissions++
      queuedInput = params.input[0].text
      queuedClientId = params.clientUserMessageId
      const queuedSubmission = {id:randomUUID(),clientUserMessageId:params.clientUserMessageId}
      queue.push(queuedSubmission)
      result = {queuedSubmission}
    } else assert.equal(method,'initialize')
    peer.send(JSON.stringify({id,result}))
  }))

  const rpc = (method,params) => callBridgeRpc(service.antigravitySocketPath,method,params)
  const reportText = '反向汇报测试正文'
  const requestId = randomUUID()
  await assert.rejects(rpc('threads/sendToCoordinator',{sessionId:randomUUID(),requestId:randomUUID(),text:reportText}))
  const sent = await rpc('threads/sendToCoordinator',{sessionId:childSessionId,requestId,text:reportText})
  assert.ok(sent?.messageId)
  assert.deepEqual(await rpc('threads/sendToCoordinator',{sessionId:childSessionId,requestId,text:reportText}),sent)

  const initial = (await project()).messages.find(m => m.id === sent.messageId)
  assert.equal(initial?.threadId,null)
  assert.equal(initial?.sender,'antigravity')
  assert.equal(initial?.delivery,'waiting')
  assert.equal((await rpc('threads/reportResult',{sessionId:childSessionId,messageId:sent.messageId}))?.delivery,'waiting')
  assert.equal(await rpc('threads/reportResult',{sessionId:randomUUID(),messageId:sent.messageId}),null)

  for (let i=0;i<50 && busyPolls < 1;i++) await wait(100)
  assert.ok(busyPolls >= 1)
  assert.equal(submissions,0)

  busy = false
  for (let i=0;i<70 && submissions < 1;i++) await wait(100)
  assert.equal(submissions,1)
  assert.equal(queuedClientId,sent.messageId)
  assert.ok(queuedInput.includes(reportText))
  assert.ok(queuedInput.length > reportText.length && /Antigravity|子会话|AG Worker|来自/iu.test(queuedInput))
  assert.equal((await rpc('threads/reportResult',{sessionId:childSessionId,messageId:sent.messageId}))?.delivery,'queued')
  assert.equal(await rpc('threads/reportResult',{sessionId:randomUUID(),messageId:sent.messageId}),null)
  await wait(3200)
  assert.equal(submissions,1)
})

test('reports survive restart, can be withdrawn, and never follow a changed binding', t => {
  const home=mkdtempSync(join(tmpdir(),'threads-reports-'))
  let db=openWorkbench(home)
  t.after(()=>{ db.close(); rmSync(home,{recursive:true,force:true}) })
  const {id:projectId,path}=db.state().projects[0]
  const act=(input,sessionId)=>db.action(readRequest({requestId:randomUUID(),projectId,...input}),
    sessionId ? {path,session:{id:sessionId,name:'test'}} : undefined)
  const bind=id=>act({type:'bindCoordinator',sessionId:id},id)
  const sessionId=randomUUID()
  const {id:threadId}=act({type:'createThread',title:'child'})
  act({type:'bindThread',threadId,provider:'antigravity',sessionId},sessionId)
  const report=()=>({sessionId,text:'来自子会话',requestId:randomUUID()})
  assert.throws(()=>db.report(report()))
  const coordinator=randomUUID()
  bind(coordinator)
  const input=report()
  const first=db.report(input)
  const second=db.report(report())
  db.close()
  db=openWorkbench(home)
  assert.deepEqual(db.report(input),{id:first.id,changed:false})
  assert.throws(()=>db.report({...input,text:'changed'}))
  assert.deepEqual(db.pending().map(d=>d.messageId),[first.id,second.id])
  assert.equal(db.update(db.pending()[1],{delivery:'sending'}),false)
  const pending=db.pending()[0]
  act({type:'cancelCoordinator',messageId:first.id})
  assert.equal(db.update(pending,{delivery:'sending'}),false)
  assert.equal(db.reportResult(sessionId,first.id).delivery,'cancelled')
  assert.equal(db.reportResult(sessionId,second.id).delivery,'waiting')
  bind(randomUUID())
  assert.equal(db.reportResult(sessionId,second.id),undefined)
  assert.equal(db.waitingReport(second.id),undefined)
  assert.equal(db.pending().length,0)
  bind(coordinator)
  assert.equal(db.reportResult(sessionId,second.id).delivery,'cancelled')
  const third=db.report(report())
  act({type:'bindThread',threadId,sessionId:null})
  assert.equal(db.waitingReport(third.id),undefined)
  assert.equal(db.reportResult(sessionId,third.id),undefined)
  assert.throws(()=>db.report(report()))
  assert.throws(()=>readRequest({type:'report',requestId:randomUUID(),sessionId,text:'web'}))
  const spoof=readRequest({type:'sendCoordinator',requestId:randomUUID(),projectId,sessionId:coordinator,
    text:'hello',reporter:{sessionId,threadId}})
  assert.equal(spoof.action.reporter,undefined)
})

test('two child reports yield to user input during an idle check and across restart', t => {
  const home=mkdtempSync(join(tmpdir(),'threads-priority-'))
  let db=openWorkbench(home)
  t.after(()=>{ db.close(); rmSync(home,{recursive:true,force:true}) })
  const {id:projectId,path}=db.state().projects[0]
  const coordinator=randomUUID()
  const act=(input,sessionId=coordinator)=>db.action(readRequest({requestId:randomUUID(),projectId,sessionId,...input}),
    {path,session:{id:sessionId,name:'test'}})
  act({type:'bindCoordinator'})
  const reports=['antigravity','claude'].map(provider=>{
    const sessionId=randomUUID()
    const {id:threadId}=act({type:'createThread',title:provider})
    act({type:'bindThread',threadId,provider},sessionId)
    return db.report({provider,sessionId,text:provider,requestId:randomUUID()}).id
  })
  const [observed]=db.pending()
  assert.equal(db.waitingReport(observed.messageId).provider,'antigravity')
  const send=text=>act({type:'sendCoordinator',mode:'queue',text}).id
  const users=['one','two','three'].map(send)
  const [first,second,third]=db.pending()
  assert.deepEqual(db.pending().map(d=>d.messageId),[...users,...reports])
  assert.deepEqual([first.delivery,second.delivery,third.delivery],['sending','scheduled','scheduled'])
  // Both reports leave all 12 scheduled slots available for user messages.
  const extra=Array.from({length:10},(_,i)=>send('extra '+i))
  assert.throws(()=>send('overflow'),{status:409})
  for (const messageId of extra) act({type:'cancelCoordinator',messageId})
  assert.equal(db.update(observed,{delivery:'sending'}),false)
  assert.equal(db.update(first,{delivery:'answered',reply:'done'}),true)
  // An idle reply from Desktop is stale even when only local user messages remain.
  assert.equal(db.update(observed,{delivery:'sending'}),false)
  db.close()
  db=openWorkbench(home)
  assert.equal(db.claim(third),undefined)
  for (const user of [second,third]) {
    const claimed=db.claim(user)
    assert.equal(claimed.messageId,user.messageId)
    assert.equal(db.update(claimed,{delivery:'answered',reply:'done'}),true)
  }
  assert.deepEqual(db.pending().map(d=>d.messageId),reports)
  for (const id of reports) {
    const [head]=db.pending()
    assert.equal(head.messageId,id)
    assert.equal(db.update(head,{delivery:'sending'}),true)
    assert.equal(db.update(head,{delivery:'sending'}),false)
    assert.equal(db.update({...head,delivery:'sending'},{delivery:'answered',reply:'done'}),true)
  }
  assert.equal(db.pending().length,0)
})

test('web sends queue behind a pending delivery and steer only the observed Codex turn', async t => {
  const home = mkdtempSync(join(tmpdir(),'threads-steer-'))
  const socketPath = join(home,'control.sock')
  const control = createServer()
  const ws = new WebSocketServer({server:control})
  control.listen(socketPath)
  await once(control,'listening')
  chmodSync(socketPath,0o600)
  const service = createWorkbenchServer(home,socketPath)
  service.server.listen(0,'127.0.0.1')
  await once(service.server,'listening')
  t.after(async () => {
    service.close()
    await once(service.server,'close')
    ws.close()
    control.close()
    rmSync(home,{recursive:true,force:true})
  })
  const origin = 'http://127.0.0.1:'+service.server.address().port
  const project = async () => (await fetch(origin+'/api/state').then(r=>r.json())).projects[0]
  const {id:projectId,path:cwd} = await project()
  const sessionId = randomUUID()
  let active = true, reject = false
  const steers = [], queue = []
  ws.on('connection', socket => socket.on('message', data => {
    const {method,id,params} = JSON.parse(data)
    if (method === 'initialized') return
    let result = {}
    if (method === 'thread/list') result={data:[{id:sessionId,name:'test',source:'vscode',cwd}]}
    else if (method === 'thread/queue/add') {
      const queuedSubmission={id:randomUUID(),clientUserMessageId:params.clientUserMessageId}
      queue.push(queuedSubmission)
      result={queuedSubmission}
    } else if (method === 'thread/queue/list') result={data:queue}
    else if (method === 'thread/queue/delete') { queue.shift(); result={deleted:true} }
    else if (method === 'thread/turns/list') result={data:active ? [{id:'turn',status:'inProgress',items:[]}] : []}
    else if (method === 'turn/steer') {
      steers.push(params)
      if (reject) return socket.send(JSON.stringify({id,error:{code:-1}}))
      result={turnId:'turn'}
    } else assert.equal(method,'initialize')
    socket.send(JSON.stringify({id,result}))
  }))
  async function send(details,status=200) {
    const response = await fetch(origin+'/api/send',{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({projectId,sessionId,type:'sendCoordinator',requestId:randomUUID(),text:'more',...details})})
    const result = await response.json()
    assert.equal(response.status,status,result.error)
    return result
  }
  await send({type:'bindCoordinator'})
  const first = await send({mode:'queue'})
  const second = await send({mode:'queue'})
  assert.equal((await project()).messages.at(-1).delivery,'scheduled')
  const request = {mode:'steer',requestId:randomUUID()}
  const {id} = await send(request)
  assert.equal((await project()).messages.at(-1).delivery,'steered')
  assert.equal(steers[0].clientUserMessageId,id)
  assert.equal((await send(request)).id,id)
  assert.equal(steers.length,1)
  assert.equal(steers[0].expectedTurnId,'turn')
  assert.equal(steers[0].threadId,sessionId)
  assert.match(steers[0].input[0].text,/创造模式.*\nmore$/)
  reject = true
  await send({mode:'steer'},409)
  active = false
  await send({mode:'steer'},409)
  assert.equal(steers.length,2)
  assert.equal(queue.length,1)
  reject=false
  active=true
  const auto=await send({mode:'auto'})
  assert.equal(steers[2].clientUserMessageId,auto.id)
  assert.match(steers[2].input[0].text,/创造模式.*\nmore$/)
  assert.equal((await project()).messages.at(-1).text,'more')
  await send({type:'setMode',mode:'work'})
  await send({mode:'auto'})
  assert.equal(steers.length,3)
  assert.equal((await project()).messages.at(-1).delivery,'scheduled')
  await send({type:'setMode',mode:'create'})
  active=false
  await send({mode:'auto'})
  assert.equal(steers.length,3)
  assert.equal((await project()).messages.at(-1).delivery,'scheduled')
  await send({type:'cancelCoordinator',messageId:first.id})
  for (let i=0;i<50 && !queue.length;i++) await wait(100)
  assert.equal(queue[0]?.clientUserMessageId,second.id)
})

test('a steer is visible once and never swallows the original Desktop prompt or final answer', t => {
  const home = mkdtempSync(join(tmpdir(),'threads-steer-sync-'))
  const db = openWorkbench(home)
  t.after(() => { db.close(); rmSync(home,{recursive:true,force:true}) })
  const {id:projectId,path} = db.state().projects[0]
  const sessionId = randomUUID()
  const checked = {path,session:{id:sessionId,name:'test'}}
  const apply = (action,opts) => db.action(readRequest({projectId,sessionId,requestId:randomUUID(),...action}),{...checked,...opts})
  apply({type:'bindCoordinator'})
  const {id} = apply({type:'sendCoordinator',mode:'steer',text:'same'},{steerTurn:'turn'})
  db.finishSteer(id,'unknown','missing receipt')
  const entry = {kind:'prompt',text:'same',createdAt:1,attachments:[]}
  const snapshot = {latest:'turn',turns:[{id:'turn',clients:[id],entries:[
    {...entry,id:'original'}, {...entry,id:'steer',clientId:id},
    {...entry,id:'final',kind:'reply',text:'answer',createdAt:Date.now()+1},
  ]}]}
  db.sync(db.bindings()[0],snapshot)
  db.sync(db.bindings()[0],snapshot)
  const entries = db.state().projects[0].messages
  assert.deepEqual(entries.map(m=>m.text),['same','same','answer'])
  assert.equal(entries[1].id,id)
  assert.equal(entries[1].delivery,'steered')
})

test('Desktop-only activity, definite rejection and unconfirmed steer use distinct delivery paths', {timeout:12000},async t=>{
  const home=mkdtempSync(join(tmpdir(),'threads-owner-'))
  const socketPath=join(home,'desktop.sock')
  const server=createServer()
  const ws=new WebSocketServer({server})
  server.listen(socketPath)
  await once(server,'listening')
  chmodSync(socketPath,0o600)
  const service=createWorkbenchServer(home,socketPath)
  service.server.listen(0,'127.0.0.1')
  await once(service.server,'listening')
  t.after(async()=>{
    const closing=once(service.server,'close')
    service.close()
    await closing
    ws.close()
    server.close()
    rmSync(home,{recursive:true,force:true})
  })
  const origin='http://127.0.0.1:'+service.server.address().port
  const project=async()=>(await (await fetch(origin+'/api/state')).json()).projects[0]
  const {id:projectId,path:cwd}=await project()
  const sessionId=randomUUID()
  const send=async(mode,requestId=randomUUID(),status=200)=>{
    const body={projectId,sessionId,requestId,...(mode==='bind'?{type:'bindCoordinator'}:
      {type:'sendCoordinator',text:'A note',mode})}
    const response=await fetch(origin+'/api/send',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)})
    const data=await response.json()
    assert.equal(response.status,status,data.error)
    return data
  }
  let behavior='remote',rejectQueue=false
  const queue=[],steers=[]
  ws.on('connection',socket=>socket.on('message',raw=>{
    const {method,id,params}=JSON.parse(raw)
    const ok=result=>socket.send(JSON.stringify({id,result}))
    if(method==='initialized') return
    if(method==='initialize') return ok({})
    if(method==='thread/list') return ok({data:[{id:sessionId,cwd,source:'vscode',status:{type:behavior==='remote'?'notLoaded':'active'}}]})
    if(method==='thread/turns/list') {
      return ok({data:[{id:'original',status:behavior==='remote'?'interrupted':'inProgress',completedAt:null,items:[]}]})
    }
    if(method==='turn/steer') {
      steers.push(params)
      if(behavior==='disconnect') return socket.terminate()
      if(behavior==='mismatch') return ok({turnId:'other'})
      const error={code:-32600,message:behavior==='denied'?'permission denied, private details':'thread not found: '+sessionId}
      return socket.send(JSON.stringify({id,error}))
    }
    if(method==='thread/queue/add') {
      if(rejectQueue) return socket.send(JSON.stringify({id,error:{code:-32600,message:'permission denied'}}))
      const queuedSubmission={id:randomUUID(),clientUserMessageId:params.clientUserMessageId}
      queue.push(queuedSubmission)
      return ok({queuedSubmission})
    }
    if(method==='thread/queue/list') return ok({data:queue})
    assert.fail('Unexpected command '+method)
  }))
  await send('bind')
  const refused=await send('steer',randomUUID(),409)
  assert.match(refused.error,/原窗口插话/)
  assert.equal((await project()).messages.length,0)
  rejectQueue=true
  const failedQueue=await send('auto',randomUUID(),409)
  assert.match(failedQueue.error,/未接受排队/)
  assert.equal(failedQueue.queuedInstead,undefined)
  rejectQueue=false
  const request=randomUUID()
  const first=await send('auto',request)
  assert.equal(first.queuedInstead,true)
  assert.equal((await send('auto',request)).id,first.id)
  assert.equal(steers.length,0)
  assert.deepEqual(queue.map(q=>q.clientUserMessageId),[first.id])
  const second=await send('auto')
  assert.equal(second.queuedInstead,true)
  behavior='race'
  const retry=randomUUID()
  const third=await send('auto',retry)
  assert.equal(third.queuedInstead,true)
  assert.equal((await send('auto',retry)).id,third.id)
  assert.equal(steers.length,1)
  assert.equal(steers[0].clientUserMessageId,third.id)
  const messages=async()=>(await project()).messages.filter(m=>m.delivery).slice(1)
  assert.deepEqual((await messages()).map(m=>[m.id,m.delivery]),[
    [first.id,'queued'],[second.id,'scheduled'],[third.id,'scheduled']
  ])
  const explicit=await send('steer',randomUUID(),409)
  assert.match(explicit.error,/原窗口插话/)
  behavior='denied'
  await send('auto',randomUUID(),409)
  assert.doesNotMatch(JSON.stringify(await messages()),/private details/)
  for(behavior of ['mismatch','disconnect']) {
    const requestId=randomUUID()
    const uncertain=await send('auto',requestId)
    assert.equal(uncertain.queuedInstead,undefined)
    assert.equal((await send('auto',requestId)).id,uncertain.id)
  }
  assert.deepEqual((await messages()).slice(3).map(m=>m.delivery),['failed','failed','unknown','unknown'])
  assert.equal(steers.length,5)
  assert.equal(queue.length,1)
})

test('confirmed, detached and interrupted steers cannot become queued retries',t=>{
  const home=mkdtempSync(join(tmpdir(),'threads-steer-guard-'))
  const db=openWorkbench(home)
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true})})
  const {id:projectId,path}=db.state().projects[0]
  const sessionId=randomUUID()
  const checked={path,session:{id:sessionId,name:'fixture'}}
  const apply=action=>db.action(readRequest({projectId,sessionId,requestId:randomUUID(),...action}),{...checked,steerTurn:'turn'})
  apply({type:'bindCoordinator'})
  const submit=()=>apply({type:'sendCoordinator',mode:'auto',text:'message'}).id
  const accepted=submit()
  db.finishSteer(accepted,'steered')
  assert.equal(db.queueRejectedSteer(projectId,sessionId,accepted),false)
  const unknown=submit()
  db.recoverSteers()
  assert.equal(db.queueRejectedSteer(projectId,sessionId,unknown),false)
  const detached=submit()
  apply({type:'bindCoordinator',sessionId:null})
  assert.equal(db.queueRejectedSteer(projectId,sessionId,detached),false)
  assert.deepEqual(db.pending(),[])
})
