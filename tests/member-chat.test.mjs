import {tmpdir} from 'node:os'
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
  const dir=mkdtempSync(join(tmpdir(),'threads-member-chat-'))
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

test('public member pages survive restart, isolate concurrent threads and keep questions local',async t=>{
  const f=fixture(t)
  const a=f.start(), b=f.start()
  const full='段落一\n\n'+ 'x'.repeat(16378)+'📚\n\n```js\n'+
    'console.log("<img src=x onerror=alert(1)>")\n'.repeat(3000)+'```\n\n结尾'
  const progress='已核实\n\n'+ '📚'.repeat(20000)
  const read=(message,body,thread=a.threadId,version=body.version)=>{
    const pages=[]
    for(let page=0;page<body.pages;page++) {
      const query=new URLSearchParams({project:f.projectId,thread,message,part:body.part,version,page})
      const {text}=f.store.cli.output.read(query)
      assert.equal(text.isWellFormed(),true)
      assert.ok(text.length<=16384)
      pages.push(text)
    }
    return pages.join('')
  }
  const first=f.calls[0]
  for(const call of f.calls) call.progress('agent','ready')
  first.progress('commentary',progress)
  first.progress('agent','checkpoint')
  const steps=()=>f.message('activity-'+a.messageId).activity.steps
  const ref=steps().find(s=>s.kind==='commentary').body
  assert.equal(read(a.messageId,ref),progress)
  assert.throws(()=>read(a.messageId,ref,b.threadId),{status:404})
  assert.throws(()=>read(a.messageId,ref,a.threadId,'stale'),{status:404})
  first.progress('commentary',full)
  first.resolve(full)
  f.calls[1].resolve('【待回复】请选择输出格式')
  await f.delivery(a.messageId,'answered')
  await f.delivery(b.messageId,'waiting_user')
  const reply=f.state().messages.find(m=>m.threadId===a.threadId && m.kind==='reply')
  assert.equal(steps().filter(s=>s.kind==='commentary').length,1)
  assert.equal(read(reply.id,reply.body),full)
  f.restart()
  assert.equal(read(reply.id,f.message(reply.id).body),full)
  assert.equal(read(a.messageId,ref),progress)
  assert.equal(f.member(b.threadId).lifecycle,'waiting_user')
  assert.equal(f.member(a.threadId).lifecycle,'idle')
  const question=f.state().messages.find(m=>m.threadId===b.threadId && m.kind==='reply')
  assert.equal(question.questionOpen,true)
  assert.equal(read(question.id,question.body,b.threadId),'【待回复】请选择输出格式')
  assert.doesNotMatch(f.store.result(f.coordinatorId,b.messageId).reply,/请选择输出格式/u)
  assert.doesNotMatch(JSON.stringify(f.state().brief),/请选择输出格式/u)
  assert.ok(!f.state().messages.some(m=>!m.threadId && m.text.includes('请选择输出格式')))
  assert.throws(()=>f.send(a.threadId,'wrong thread',{questionId:question.id}),{status:409})
  const answer=f.send(b.threadId,'JSON',{questionId:question.id})
  assert.throws(()=>f.send(b.threadId,'duplicate',{questionId:question.id}),{status:409})
  const more=f.send(b.threadId,'附上说明')
  assert.equal(f.calls.length,3)
  for(const [i,id] of [answer,more].entries()) {
    const call=f.calls[2+i]
    assert.equal(call.job.sessionId,f.member(b.threadId).sessionId)
    assert.equal(call.job.resume,true)
    assert.match(call.job.memberInstructions,/待回复/u)
    call.progress('agent','ready')
    call.resolve('private reply '+i)
    await f.delivery(id,'answered')
    assert.equal(f.store.result(f.coordinatorId,id),undefined)
  }
  assert.equal(f.member(b.threadId).lifecycle,'idle')
  assert.equal(f.state().brief.tasks.length,2)
  assert.equal(f.state().messages.filter(m=>m.kind==='report').length,2)
  assert.equal(f.message(b.messageId).delivery,'answered')
  assert.equal(f.message(question.id).questionOpen,false)
  assert.doesNotMatch(f.store.result(f.coordinatorId,b.messageId).reply,/private reply/u)
  assert.equal(f.calls.length,4)
})

test('offline public CLI events keep long finals and exclude tools, thinking and nested messages',async t=>{
  const {default:child}=await import('node:child_process')
  const {syncBuiltinESMExports}=await import('node:module')
  const {EventEmitter}=await import('node:events')
  const {PassThrough}=await import('node:stream')
  const sessionId=randomUUID(),signal=new AbortController().signal
  const job={sessionId,path:process.cwd(),resume:false,model:'default',effort:'default',
    text:'fixture',memberInstructions:'direct'}
  const answer='first\n\n```js\n'+'📚'.repeat(55000)+'\n```\nlast'
  const progress='public '.repeat(6000)
  const calls=[]
  const receive=(kind,text,_block,_replace,complete)=>calls.push([kind,text,complete])
  const mock=t.mock.method(child,'spawn',name=>{
    const proc=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()})
    const emit=row=>proc.stdout.write(JSON.stringify(row)+'\n')
    queueMicrotask(()=>{
      if(name==='claude-fixture') {
        const send=data=>emit({session_id:sessionId,...data})
        send({type:'system',subtype:'init'})
        send({type:'assistant',message:{content:[{type:'thinking',thinking:'SECRET'},{type:'text',text:progress}]}})
        for(const parent of ['nested',null]) send({type:'stream_event',parent_tool_use_id:parent,event:{
          type:'content_block_delta',delta:{type:'text_delta',text:parent?'SECRET':'delta'}}})
        send({type:'assistant',message:{content:[{type:'text',text:'delta'}]}})
        send({type:'result',subtype:'success',result:answer})
      } else {
        emit({event:'init',conversation_id:sessionId,init:{permission_mode:'strict'}})
        const step=(step_type,text)=>emit({event:'step_update',step_update:{
          conversation_id:sessionId,step_index:1,state:'DONE',step_type,text}})
        step('thinking','SECRET')
        step('agent_response',progress)
        emit({event:'result',result:{conversation_id:sessionId,status:'SUCCESS',response:answer}})
      }
      proc.stdout.end()
      proc.emit('close',0)
    })
    return proc
  })
  syncBuiltinESMExports()
  try {
    assert.equal(await executeClaude('claude-fixture',{...job,model:'sonnet',effort:'medium'},receive,signal),answer)
    assert.equal(await executeAgy('agy-fixture',job,receive,signal,()=>{}),answer)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  const codex=codexRunner(undefined,(_,work,observer)=>work(async method=>{
    if(method==='model/list') return {data:[]}
    if(method==='account/rateLimits/read') return {}
    if(method==='thread/start') return {thread:{id:sessionId,cwd:job.path},sandbox:{type:'readOnly'}}
    assert.equal(method,'turn/start')
    const turnId=randomUUID()
    const frame=(method,params)=>observer.frame({method,params:{threadId:sessionId,turnId,...params}},()=>{})
    frame('item/completed',{item:{type:'reasoning',text:'SECRET'}})
    frame('item/completed',{threadId:randomUUID(),item:{type:'agentMessage',text:'SECRET'}})
    for(let i=0;i<2;i++) frame('item/completed',{item:{id:'p',type:'agentMessage',phase:'commentary',text:progress}})
    frame('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:answer}})
    frame('turn/completed',{turn:{id:turnId,status:'completed'}})
    return {turn:{id:turnId}}
  }))
  assert.equal(await codex(job,receive,signal,()=>{}),answer)
  assert.equal(calls.filter(([,text])=>text===progress).length,3)
  assert.equal(calls.filter(([,text,complete])=>text==='delta' && complete===true).length,1)
  assert.doesNotMatch(JSON.stringify(calls),/SECRET/u)
})

test('member timeline resumes a failed page before rendering, labels legacy progress and keeps untrusted HTML inert',async t=>{
  const {memberEntries,loadMemberBody,memberTexts}=await import('../apps/web/src/member-timeline.js')
  const [activity,note]=memberEntries({id:'activity-original',activity:{
    steps:[{kind:'commentary',text:'legacy'},{kind:'tool',text:'读取文件'}]}})
  assert.equal(note.legacy,true)
  assert.deepEqual(activity.activity.steps.map(s=>s.kind),['tool'])
  const [reply]=memberEntries({id:'result',threadId:'one',kind:'reply',exchange:{kind:'report'},
    body:{part:-1,version:'v1',pages:2}})
  assert.equal(reply.exchange,undefined)
  const pages=['one\n\n```html\n<img src=x ','onerror=alert(1)>\n```\nlast']
  const requests=[]
  t.mock.method(globalThis,'fetch',async path=>{
    const q=new URL(path,'http://localhost').searchParams
    requests.push(q.get('page'))
    if(requests.length===2) throw Error('disconnected')
    return {ok:true,json:async()=>({text:pages[q.get('page')]})}
  })
  const previous=globalThis.document
  t.after(()=>{if(previous) globalThis.document=previous;else delete globalThis.document})
  globalThis.document={createElement:()=>({}),createDocumentFragment:()=>({
    append(node){this.node=node},querySelectorAll(){return []}
  })}
  const bubble={isConnected:true,replaceChildren(node){this.child=node}}
  await loadMemberBody(bubble,reply,'project')
  assert.match(bubble.child.textContent,/继续/u)
  await bubble.child.onclick()
  assert.deepEqual(requests,['0','1','1'])
  assert.equal(memberTexts.get(bubble),pages.join(''))
  assert.equal(bubble.child.node.textContent,pages.join(''))
  assert.equal(bubble.child.node.innerHTML,undefined)
})

test('interrupted and archived members never start new sessions for private messages',async t=>{
  const f=fixture(t)
  const a=f.start()
  f.calls[0].reject(Error('SECRET'))
  await f.delivery(a.messageId,'failed')
  assert.throws(()=>f.send(a.threadId,'no session'),{status:409})
  assert.doesNotMatch(JSON.stringify(f.state()),/SECRET/u)
  const b=f.start()
  f.calls[1].progress('agent','ready')
  f.calls[1].resolve('complete')
  await f.delivery(b.messageId,'answered')
  f.request('archive',{threadId:b.threadId})
  assert.throws(()=>f.send(b.threadId,'archived'),{status:409})
  assert.equal(f.calls.length,2)
})

test('public snapshots replace earlier partials and filter split sensitive text before persistence',async t=>{
  const f=fixture(t)
  const turn=f.start()
  const call=f.calls[0]
  call.progress('agent','ready')
  call.progress('commentary','Authorization: Bearer SECRET','first',false,false)
  call.progress('agent','checkpoint')
  assert.doesNotMatch(JSON.stringify(f.state()),/SECRET/u)
  const token='sk-ant-'+ 'a'.repeat(42)
  call.progress('commentary','visible '+'x'.repeat(16372)+token.slice(0,18),'first',true,false)
  call.progress('agent','second checkpoint')
  assert.doesNotMatch(JSON.stringify(f.state()),/sk-ant/u)
  call.progress('commentary','visible '+'x'.repeat(16372)+token+'尾部','first',true,true)
  for(let i=0;i<110;i++) call.progress('tool','操作')
  call.progress('commentary','last progress','last')
  call.resolve('done <thinking>SECRET</thinking>\n\nlast')
  await f.delivery(turn.messageId,'answered')
  f.restart()
  const state=JSON.stringify(f.state())
  assert.doesNotMatch(state,/SECRET|sk-ant/u)
  assert.match(state,/visible/u)
  assert.match(state,/last progress/u)
  const step=f.message('activity-'+turn.messageId).activity.steps.find(s=>s.body)
  const {part,version,pages}=step.body
  const text=Array.from({length:pages},(_,page)=>f.store.cli.output.read(new URLSearchParams({
    project:f.projectId,thread:turn.threadId,message:turn.messageId,part,version,page
  })).text).join('')
  assert.match(text,/\[密钥已隐藏\]尾部/u)
  assert.ok(!text.includes(token))
})
