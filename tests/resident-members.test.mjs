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
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {startAntigravitySidecarBridge} from '../packages/adapters/src/antigravity-session.ts'

test('a stale picker cannot replace or release a new binding or withdraw its queue',t=>{
  const home=mkdtempSync(join(tmpdir(),'threads-resident-picker-'))
  const store=openWorkbench(home)
  t.after(()=>{store.close();rmSync(home,{recursive:true,force:true})})
  const projectId=store.state().projects[0].id
  const act=(data,checked)=>store.action(readRequest({requestId:randomUUID(),projectId,...data}),checked).id
  const a=randomUUID(),b=randomUUID(),c=randomUUID()
  const threadId=act({type:'createThread',title:'test',text:''})
  const bind=(sessionId,expectedSessionId,expectedProvider)=>act({
    type:'bindThread',provider:'codex-desktop',threadId,sessionId,expectedSessionId,expectedProvider
  },{path:store.location(projectId),session:{id:sessionId,name:'same name'}})
  const conflict=fn=>assert.throws(fn,{status:409})
  bind(a,null)
  conflict(()=>bind(c,null))
  bind(b,a,'codex-desktop')
  const id=act({type:'sendThread',threadId,provider:'codex-desktop',sessionId:b,text:'queued',mode:'queue'})
  conflict(()=>bind(c,a))
  conflict(()=>bind(null,a))
  conflict(()=>bind(null,b,'antigravity'))
  assert.equal(store.state().projects[0].threads.find(t=>t.id===threadId).sessionId,b)
  assert.equal(store.pending().find(m=>m.messageId===id).delivery,'scheduled')
  bind(null,b,'codex-desktop')
  assert.equal(store.state().projects[0].messages.find(m=>m.id===id).delivery,'withdrawn')
})

test('an online sidecar only marks the original Antigravity session online',{timeout:20000},async t=>{
  const home=mkdtempSync(join(tmpdir(),'threads-resident-status-'))
  const service=createWorkbenchServer(home,join(home,'fake.sock'),{dir:home},{claudeProjects:home,antigravityBrain:home})
  const abort=new AbortController()
  let sidecar
  t.after(()=>{
    abort.abort()
    sidecar?.close()
    service.close()
    rmSync(home,{recursive:true,force:true})
  })
  service.server.listen(0,'127.0.0.1')
  await once(service.server,'listening')
  const origin='http://127.0.0.1:'+service.server.address().port
  const state=async()=>await (await fetch(origin+'/api/state')).json()
  const sessionId=randomUUID(),other=randomUUID()
  let current=sessionId
  const sent=[]
  sidecar=startAntigravitySidecarBridge({
    socketPath:service.antigravitySocketPath,reconnectDelayMs:50,
    service:{lsAddress:'localhost',csrfToken:'fixture',projectId:'original',fetchImpl:async(url,init)=>{
      assert.ok(url.endsWith('GetConversation'))
      assert.equal(JSON.parse(init.body).conversationId,sessionId)
      return Response.json({conversation:{id:current,metadata:{projectId:'original'},annotations:{title:'same name'},state:{runState:'RUN_STATE_IDLE'}}})
    },execSend:async args=>{sent.push(args);return {stdout:'',stderr:''}}}
  })
  async function until(check){
    for(let i=0;i<100;i++) {
      const row=await state()
      if(check(row)) return row
      await wait(65)
    }
    assert.fail('no matching session state')
  }
  const projectId=(await until(s=>s.antigravityConnected)).projects[0].id
  async function post(data){
    const response=await fetch(origin+'/api/action',{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({requestId:randomUUID(),projectId,provider:'antigravity',sessionId,...data})})
    const body=await response.json()
    assert.equal(response.status,200,body.error)
    return body.id
  }
  await post({type:'mapSessionDirectory',nativeProjectId:'original',expectedPath:(await state()).projects[0].path})
  const threadId=await post({type:'inviteMember'})
  const status=s=>s.projects[0].threads.find(t=>t.id===threadId).sessionStatus
  // Session probes run while a UI is subscribed. Keep the response alive
  // throughout the test so GC cannot silently close the event stream.
  const feed=await fetch(origin+'/api/events',{signal:abort.signal})
  assert.equal(feed.status,200)
  assert.match(feed.headers.get('content-type'),/^text\/event-stream/u)
  await until(s=>status(s)==='idle')
  current=other
  await until(s=>s.antigravityConnected && status(s)==='offline')
  const mid=await post({type:'sendThread',threadId,text:'only for the original',mode:'queue'})
  await wait(100)
  assert.equal((await state()).projects[0].messages.find(m=>m.id===mid).delivery,'scheduled')
  assert.deepEqual(sent,[])
  current=sessionId
  await until(s=>status(s)==='idle' && sent.length===1)
  assert.ok(sent[0].includes(sessionId))
  await feed.body.cancel()
})

test('resident Desktop invitation reconnects only to the original ID and never imports or resends history',{timeout:30000},async t=>{
  const home=mkdtempSync(join(tmpdir(),'threads-resident-'))
  const socket=join(home,'control.sock')
  const control=createServer()
  const ws=new WebSocketServer({server:control})
  let service,origin,browser
  t.after(async()=>{
    await browser?.close()
    service?.close()
    ws.close()
    control.close()
    rmSync(home,{recursive:true,force:true})
  })
  control.listen(socket)
  await once(control,'listening')
  chmodSync(socket,0o600)
  async function start(){
    service=createWorkbenchServer(home,socket)
    service.server.listen(0,'127.0.0.1')
    await once(service.server,'listening')
    origin='http://127.0.0.1:'+service.server.address().port
  }
  await start()
  let projectId
  const state=()=>fetch(origin+'/api/state').then(r=>r.json()).then(s=>s.projects.find(p=>p.id===projectId))
  const cwd=home
  projectId=await post({type:'createProject',name:'新项目',path:cwd,environment:'WSL'})
  const sessionId=randomUUID(),provider='codex-desktop',other=randomUUID()
  const sent=[]
  let online=true
  ws.on('connection',peer=>peer.on('message',raw=>{
    const {id,method,params}=JSON.parse(raw)
    if (method==='initialized') return
    let result={}
    if (method==='thread/list') {
      const entry={id:other,name:'成员',cwd,source:'vscode',status:{type:'idle'},preview:'private'}
      result={data:online?[entry,{...entry,id:sessionId}]:[entry]}
    } else if(method==='thread/queue/add'){
      assert.equal(params.threadId,sessionId)
      sent.push(params.clientUserMessageId)
      result={queuedSubmission:{id:'receipt',clientUserMessageId:sent[0]}}
    } else if(method==='thread/queue/list') result={data:[]}
    else if(method==='thread/turns/list') result={data:sent.length?[{id:'turn',status:'completed'}]:[]}
    else if(method==='thread/items/list') result={data:[{turnId:'turn',item:params.sortDirection==='asc'
      ?{type:'userMessage',clientId:sent[0]}:{type:'agentMessage',phase:'final_answer',text:'成员回信'}}]}
    else assert.equal(method,'initialize')
    peer.send(JSON.stringify({id,result}))
  }))
  async function post(data,status=200){
    const r=await fetch(origin+'/api/action',{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({projectId,requestId:randomUUID(),...data})})
    const body=await r.json()
    assert.equal(r.status,status,body.error)
    return body.id
  }
  const invite={type:'inviteMember',provider,sessionId}
  let threadId
  if(process.env.THREADS_UI_PLAYWRIGHT_MODULE && process.env.THREADS_UI_CHROMIUM){
    const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE)
    browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
    const page=await browser.newPage()
    page.setDefaultTimeout(4000)
    page.on('pageerror',e=>t.diagnostic(e.message))
    await page.goto(origin)
    await page.locator('[data-action=project][data-id="'+projectId+'"]').click()
    await page.locator('#breadcrumb [data-action=edit]').click()
    await page.getByText('邀请已有会话',{exact:true}).click()
    await page.locator('[data-service=codex-desktop]').click()
    await page.locator('.resident-members button[title="'+sessionId+'"]').click()
    await page.locator('form[data-external-session="'+sessionId+'"] textarea').waitFor()
    threadId=(await state()).threads.find(t=>t.sessionId===sessionId).id
    await browser.close()
  } else threadId=await post(invite)
  await post(invite,409)
  await post({type:'bindCoordinator',sessionId},409)
  online=false
  const send={type:'sendThread',provider,sessionId,threadId,mode:'queue',text:'第一条'}
  const mid=await post(send)
  await wait(100)
  service.close()
  await once(service.server,'close')
  await start()
  assert.equal((await state()).threads.find(t=>t.id===threadId).sessionId,sessionId)
  await wait(3200)
  assert.deepEqual(sent,[])
  online=true
  for(let i=0;i<90;i++){
    if((await state()).messages.some(m=>m.threadId===threadId && m.text==='成员回信')) break
    await wait(100)
  }
  assert.deepEqual(sent,[mid])
  assert.ok((await state()).messages.some(m=>m.threadId===threadId && m.text==='成员回信'))
  assert.ok(!JSON.stringify(await state()).includes('private'))
  online=false
  const second=await post({...send,text:'取消'})
  await post({type:'bindThread',threadId,sessionId:null,expectedSessionId:other},409)
  await post({type:'bindThread',threadId,sessionId:null,expectedSessionId:sessionId})
  assert.equal((await state()).messages.find(m=>m.id===second).delivery,'withdrawn')
  assert.equal((await state()).threads.find(t=>t.id===threadId).sessionId,undefined)
})

test('native search follows later pages, deduplicates IDs and keeps the workspace scope',async()=>{
  const {sessions}=await import('../apps/web/src/codex-desktop.ts')
  const {listAntigravitySessions}=await import('../packages/adapters/src/antigravity-session.ts')
  const first=Array.from({length:200},()=>({id:randomUUID(),cwd:'/project',source:'vscode'}))
  const last={...first[0],id:randomUUID()}
  const found=await sessions(async(_,{cursor})=>cursor
    ?{data:[first[0],last,{...last,id:randomUUID(),cwd:'/elsewhere'}],nextCursor:cursor}
    :{data:first,nextCursor:'more'},'/project')
  assert.equal(found.length,201)
  assert.equal(found.at(-1).id,last.id)
  const a={id:randomUUID(),metadata:{projectId:'selected'}},b={...a,id:randomUUID()}
  const list=await listAntigravitySessions({lsAddress:'localhost',csrfToken:'test',projectId:'selected',
    fetchImpl:async(_,init)=>Response.json({nextPageToken:'more',conversations:JSON.parse(init.body).pageToken
      ?[a,b,{id:randomUUID(),metadata:{projectId:'other'}}]:[a]})})
  assert.deepEqual(list.map(s=>s.id),[a.id,b.id])
})
