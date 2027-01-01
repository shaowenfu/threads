import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync,existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {WebSocketServer} from 'ws'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {codexRunner} from '../apps/web/src/codex-run.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {executeAgy} from '../packages/adapters/src/agy-run.ts'
import {executeClaude} from '../packages/adapters/src/claude-cli.ts'

async function until(read,done) {
  for (let retry=0;retry<150;retry++) {
    const value=read()
    if (done(value)) return value
    await wait(10)
  }
  assert.fail('fixture did not reach the expected state')
}

function fixture(t) {
  const dir=mkdtempSync('/tmp/threads-member-chat-')
  const home=join(dir,'home'), project=join(dir,'project')
  mkdirSync(project)
  let store, runner
  const calls=[]
  const coordinatorId=randomUUID()
  function fake(job,progress,signal,identify) {
    const {promise,resolve,reject}=Promise.withResolvers()
    calls.push({job,progress,signal,identify,resolve,reject})
    return promise
  }
  function open() {
    store=openWorkbench(home)
    runner=createCliRunner(store.cli,fake,()=>{},fake,fake)
    store.cli.recover()
    runner.drain()
  }
  open()
  const projectId=store.state().projects[0].id
  function action(type,details={},checked) {
    return store.action(readRequest({type,projectId,requestId:randomUUID(),...details}),checked).id
  }
  action('editProject',{name:'Chat fixture',path:project})
  action('bindCoordinator',{sessionId:coordinatorId},{path:project,session:{id:coordinatorId,name:'Fixture coordinator'}})
  t.after(()=>{runner.close(); store.close(); rmSync(dir,{recursive:true,force:true})})
  const state=()=>store.state().projects.find(p=>p.id===projectId)
  const member=id=>state().threads.find(thread=>thread.id===id)
  const message=id=>state().messages.find(row=>row.id===id)
  function request(op,params) {
    return runner.request(op,{coordinatorId,requestId:randomUUID(),...params})
  }
  function send(threadId,text,overrides={}) {
    const id=action('sendMemberChat',{threadId,sessionId:member(threadId)?.sessionId,text,...overrides})
    runner.drain()
    return id
  }
  function start(provider='claude-cli',options={}) {
    const settings=provider==='claude-cli'?{model:'sonnet',effort:'medium'}:{model:'default',effort:'default'}
    return request('start',{title:'Fixture member',text:'Formal dispatch',provider,...settings,...options})
  }
  return {action,calls,project,projectId,coordinatorId,start,send,request,state,member,message,
    get store(){return store}, get runner(){return runner},
    restart(){runner.close(); store.close(); open()},
    async delivery(id,status){return until(()=>message(id),row=>row?.delivery===status)},
  }
}

test('initial Antigravity binding adopts its queued messages and uses settings from each launch',async t=>{
  const f=fixture(t)
  const {threadId,messageId}=f.start('agy-cli')
  const provisional=`pending:${threadId}`
  assert.equal(f.calls[0].job.sessionId,provisional)
  const requestId=randomUUID()
  const first=f.send(threadId,'First direct message',{sessionId:provisional,requestId})
  assert.equal(f.send(threadId,'First direct message',{sessionId:provisional,requestId}),first)
  assert.throws(()=>f.send(threadId,'Different text',{sessionId:provisional,requestId}),{status:409})
  assert.throws(()=>f.send(threadId,'Wrong binding',{sessionId:randomUUID()}),{status:409})
  assert.throws(()=>f.send(threadId,'Wrong project',{projectId:randomUUID(),sessionId:provisional}),{status:404})
  const second=f.send(threadId,'Second direct message',{sessionId:provisional})
  const withdrawn=f.send(threadId,'Withdrawn message',{sessionId:provisional})
  f.action('withdrawMemberChat',{messageId:withdrawn})
  assert.equal(f.message(withdrawn).delivery,'withdrawn')
  assert.equal(f.message(first).delivery,'scheduled')
  assert.equal(f.store.cli.direct.hasPending(threadId),true)
  assert.throws(()=>f.action('bindCoordinator',{sessionId:null}),{status:409})
  f.action('cliSettings',{threadId,model:'gemini-fixture',effort:'high'})
  assert.equal(f.calls.length,1)

  const nativeId=randomUUID()
  f.calls[0].identify(nativeId)
  f.calls[0].resolve('Formal reply')
  await f.delivery(messageId,'answered')
  await until(()=>f.calls.length,count=>count===2)
  const a=f.calls[1]
  assert.deepEqual([a.job.text,a.job.sessionId,a.job.resume,a.job.model,a.job.effort],
    ['First direct message',nativeId,true,'gemini-fixture','high'])
  f.action('cliSettings',{threadId,model:'gemini-later',effort:'medium'})
  assert.equal(a.job.effort,'high')
  await f.delivery(first,'running')
  assert.equal(f.calls.length,2)
  assert.throws(()=>f.action('withdrawMemberChat',{messageId:first}),{status:409})
  assert.throws(()=>f.request('archive',{threadId}),{status:409})
  a.identify(nativeId)
  a.resolve('Personal first answer')
  await f.delivery(first,'answered')
  await until(()=>f.calls.length,count=>count===3)
  const b=f.calls[2]
  assert.deepEqual([b.job.text,b.job.sessionId,b.job.resume,b.job.model,b.job.effort],
    ['Second direct message',nativeId,true,'gemini-later','medium'])
  b.identify(nativeId)
  b.resolve('Personal second answer')
  await f.delivery(second,'answered')
  assert.equal(f.store.cli.direct.hasPending(threadId),false)
  assert.equal(f.store.result(f.coordinatorId,first),undefined)
  assert.deepEqual(f.state().brief.tasks.map(task=>task.messageId),[messageId])
  assert.ok(f.state().messages.some(row=>row.text==='Personal second answer' && row.threadId===threadId))
  assert.equal(f.state().messages.some(row=>row.threadId===null && /Personal/u.test(row.text)),false)
})

test('restart retains FIFO and holds later chat behind an unconfirmed turn until resolution',async t=>{
  const f=fixture(t)
  const {threadId,messageId}=f.start()
  f.calls[0].progress('agent','confirmed')
  f.calls[0].resolve('formal reply')
  await f.delivery(messageId,'answered')
  const nativeId=f.member(threadId).sessionId
  const first=f.send(threadId,'Was active')
  f.calls[1].progress('agent','confirmed')
  const second=f.send(threadId,'Next after restart')
  const third=f.send(threadId,'Third after restart')
  f.restart()
  assert.equal(f.message(first).delivery,'unknown')
  assert.equal(f.message(second).delivery,'scheduled')
  assert.equal(f.message(third).delivery,'scheduled')
  assert.equal(f.calls.length,2)
  assert.equal(f.member(threadId).lifecycle,'blocked')
  assert.throws(()=>f.request('archive',{threadId}),{status:409})
  assert.throws(()=>f.request('follow',{threadId,text:'Do not overtake'}),{status:409})
  f.calls[1].resolve('Late result from before restart')
  f.request('resolve',{threadId,messageId:first})
  assert.equal(f.calls[2].job.sessionId,nativeId)
  assert.equal(f.calls[2].job.text,'Next after restart')
  f.calls[2].progress('agent','confirmed')
  f.calls[2].resolve('Restored next reply')
  await f.delivery(second,'answered')
  await until(()=>f.calls.length,count=>count===4)
  assert.equal(f.calls[3].job.text,'Third after restart')
  f.calls[3].progress('agent','confirmed')
  f.calls[3].resolve('Restored third reply')
  await f.delivery(third,'answered')
  assert.equal(f.state().messages.some(row=>row.text==='Late result from before restart'),false)
})

test('stopping stays visible until acknowledged and late unconfirmed answers never count as success',async t=>{
  const f=fixture(t)
  const {threadId,messageId}=f.start()
  const formal=f.calls[0]
  formal.progress('agent','confirmed')
  const next=f.send(threadId,'Chat after stop')
  assert.throws(()=>f.runner.cancel({coordinatorId:randomUUID(),messageId}),{status:403})
  assert.equal(formal.signal.aborted,false)
  const local={path:f.project,session:{id:f.coordinatorId,name:'Fixture coordinator'}}
  const requestStop=()=>f.runner.cancel({coordinatorId:f.coordinatorId,messageId})
  assert.throws(()=>f.action('cancelMember',{messageId},{...local,stopMember:()=>{
    requestStop()
    throw Error('fixture rolls back the action')
  }}),/rolls back/u)
  await wait(0)
  assert.equal(f.store.cli.isCancelling(messageId),false)
  assert.equal(formal.signal.aborted,false)
  f.action('cancelMember',{messageId},{...local,stopMember:requestStop})
  assert.equal(f.store.cli.isCancelling(messageId),true)
  assert.equal(f.message(messageId).delivery,'running')
  assert.equal(f.message(messageId).cancelling,true)
  assert.equal(formal.signal.aborted,false)
  await until(()=>formal.signal.aborted,Boolean)
  assert.equal(f.calls.length,1)
  formal.job.onStopped()
  formal.reject(new Error('Confirmed interruption'))
  await f.delivery(messageId,'cancelled')
  assert.equal(f.store.cli.isCancelling(messageId),false)
  await until(()=>f.calls.length,count=>count===2)

  const unknown=f.calls[1]
  unknown.progress('agent','confirmed')
  const following=f.send(threadId,'Keep me queued')
  f.runner.cancel({coordinatorId:f.coordinatorId,messageId:next})
  assert.equal(unknown.signal.aborted,true)
  assert.equal(f.runner.isCancelling(next),true)
  unknown.resolve('Late unconfirmed reply')
  await f.delivery(next,'unknown')
  assert.equal(f.message(following).delivery,'scheduled')
  assert.equal(f.state().messages.some(row=>row.text==='Late unconfirmed reply'),false)
  assert.equal(f.store.cli.isCancelling(next),false)
})

test('workspace conversation resumes the same work copy and leaves the formal patch available',async t=>{
  const f=fixture(t)
  const {threadId,messageId}=f.start('claude-cli',{execution:'workspace'})
  const worker=await until(()=>f.calls[0],Boolean)
  worker.progress('agent','confirmed')
  writeFileSync(join(worker.job.path,'first.mjs'),'export default 1\n')
  worker.resolve('formal workspace reply')
  await f.delivery(messageId,'answered')
  const original=f.store.cli.jobs.read({coordinatorId:f.coordinatorId,messageId}).workspace
  assert.ok(original)
  const patch=await f.store.cli.jobs.patch(messageId)
  const chat=f.send(threadId,'Please explain the working copy')
  const direct=await until(()=>f.calls[1],Boolean)
  assert.deepEqual([direct.job.path,direct.job.sessionId,direct.job.execution,direct.job.resume],
    [worker.job.path,worker.job.sessionId,'workspace',true])
  direct.progress('agent','confirmed')
  writeFileSync(join(direct.job.path,'chat.mjs'),'export default 2\n')
  direct.job.onUsage({model:'fixture',input:3})
  direct.resolve('{"question":"This stays in the member timeline"}')
  await f.delivery(chat,'answered')
  assert.equal(f.calls.length,2)
  assert.deepEqual(f.store.cli.jobs.read({coordinatorId:f.coordinatorId,messageId}).workspace,original)
  assert.equal(f.member(threadId).workspace.messageId,messageId)
  assert.deepEqual(f.member(threadId).usage,{model:'fixture',input:3})
  assert.deepEqual(await f.store.cli.jobs.patch(messageId),patch)
  assert.equal(existsSync(join(f.project,'first.mjs')),false)
  assert.equal(f.state().brief.tasks.length,1)
  assert.equal(f.state().messages.some(row=>row.threadId===null && row.text.includes('This stays')),false)
})

test('local adapters acknowledge stopping only after their synthetic CLI processes exit',async t=>{
  const dir=mkdtempSync('/tmp/threads-stop-cli-')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  for (const provider of ['claude','agy']) {
    const sessionId=randomUUID(),binary=join(dir,provider)
    const init=provider==='claude'?{type:'system',subtype:'init',session_id:sessionId}
      :{event:'init',conversation_id:sessionId,init:{permission_mode:'strict'}}
    writeFileSync(binary,`#!${process.execPath}\nprocess.stdin.resume(); process.stdin.on('end',()=>{console.log(${JSON.stringify(JSON.stringify(init))}); setInterval(()=>{},100);});\n`,{mode:0o700})
    const controller=new AbortController()
    let stopped=0
    const job={path:dir,sessionId,resume:false,model:provider==='claude'?'sonnet':'default',
      effort:provider==='claude'?'medium':'default',text:'fixture',onStopped:()=>stopped++}
    const run=provider==='claude'?executeClaude:executeAgy
    await assert.rejects(run(binary,job,()=>{
      controller.abort()
      assert.equal(stopped,0)
    },controller.signal,()=>{}),Error)
    assert.equal(stopped,1,provider)
  }
})

test('Codex interrupt acknowledgment waits for the matching turn to report that it stopped',async t=>{
  const dir=mkdtempSync('/tmp/threads-stop-codex-')
  const socket=join(dir,'sock'), server=createServer(), ws=new WebSocketServer({server})
  server.listen(socket)
  await once(server,'listening')
  chmodSync(socket,0o600)
  t.after(()=>{for (const client of ws.clients) client.terminate(); ws.close(); server.close(); rmSync(dir,{recursive:true,force:true})})
  const sessionId=randomUUID(), turnId=randomUUID(), start=Promise.withResolvers(), interrupt=Promise.withResolvers()
  ws.on('connection',client=>client.on('message',raw=>{
    const {method,id,params}=JSON.parse(raw)
    const result=(value={})=>client.send(JSON.stringify({id,result:value}))
    switch (method) {
      case 'initialize': result();break
      case 'model/list': result({data:[]});break
      case 'account/rateLimits/read': result();break
      case 'thread/start': result({thread:{id:sessionId,cwd:dir},sandbox:{type:'readOnly',networkAccess:false}});break
      case 'turn/start': result({turn:{id:turnId}});start.resolve();break
      case 'turn/interrupt': result();interrupt.resolve({client,params});break
    }
  }))
  const controller=new AbortController()
  let stopped=0
  const run=codexRunner(socket)({path:dir,sessionId,resume:false,model:'default',effort:'default',text:'fixture',onStopped:()=>stopped++},
    ()=>{},controller.signal,()=>{})
  const failed=assert.rejects(run,Error)
  await start.promise
  controller.abort()
  const {client,params}=await interrupt.promise
  assert.deepEqual(params,{threadId:sessionId,turnId})
  function stoppedTurn(id) {
    client.send(JSON.stringify({method:'turn/completed',params:{threadId:sessionId,turn:{id,status:'interrupted'}}}))
  }
  stoppedTurn(randomUUID())
  await wait(20)
  assert.equal(stopped,0)
  stoppedTurn(turnId)
  await failed
  assert.equal(stopped,1)
})
