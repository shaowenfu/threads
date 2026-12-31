import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {callBridgeRpc} from '../packages/adapters/src/antigravity-session.ts'

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(),'th-brief-'))
  const coordinatorId = randomUUID()
  const childSessionId = randomUUID()
  const jobs = []
  let service, origin
  t.after(async () => {
    try { await stop() }
    finally { rmSync(home,{recursive:true,force:true}) }
  })

  function withStore(use) {
    const store = openWorkbench(home)
    try { return use(store) }
    finally { store.close() }
  }
  const projectId = withStore(store => store.state().projects[0].id)
  function configure(use) {
    return withStore(store => use((action, sessionId) => store.action(
      readRequest({projectId,requestId:randomUUID(),...action}),
      sessionId ? {path:home,session:{id:sessionId,name:'Fixture session'}} : undefined,
    )))
  }
  const bind = sessionId => configure(act => act({type:'bindCoordinator',sessionId},sessionId))
  configure(act => {
    act({type:'editProject',name:'Brief fixture',path:home})
    const {id:threadId} = act({type:'createThread',title:'Antigravity reviewer'})
    act({type:'bindThread',threadId,sessionId:childSessionId,provider:'antigravity'},childSessionId)
  })
  bind(coordinatorId)

  async function stop() {
    if (!service) return
    const closed = once(service.server,'close')
    service.close()
    service = undefined
    await closed
  }
  async function start() {
    service = createWorkbenchServer(home,join(home,'no-codex'),{dir:join(home,'no-claude')},
      {claudeProjects:home,antigravityBrain:home},(job,progress,signal) => new Promise(resolve => {
        jobs.push({job,signal,resolve})
        progress('agent','Synthetic session confirmed')
      }))
    service.server.listen(0,'127.0.0.1')
    await once(service.server,'listening')
    origin = 'http://127.0.0.1:'+service.server.address().port
  }
  await start()
  const call = (method,params) => callBridgeRpc(service.antigravitySocketPath,method,params)
  const rpc = (method,params={}) => call(method,{coordinatorId,requestId:randomUUID(),...params})
  const brief = (params={}) => call('threads/brief',{coordinatorId,...params})
  const report = params => call('threads/sendToCoordinator',params)
  const state = async () => (await (await fetch(origin+'/api/state')).json()).projects[0]
  const request = {requestId:randomUUID(),title:'Review fixture',model:'sonnet',effort:'medium',text:'Check the example export.'}

  async function finish(receipt, answer) {
    jobs.at(-1).resolve(answer)
    for (let count=0; count<50; count++) {
      const result = await rpc('threads/result',receipt)
      if (result.delivery!=='running') return result
      await delay(20)
    }
    assert.fail('Synthetic run did not finish')
  }

  return {rpc,brief,report,state,request,jobs,bind,childSessionId,finish,restart:async () => { await stop(); await start() }}
}

test('task revisions leave late results stale and require current-version evidence for acceptance',async t => {
  const {rpc,brief,state,request,jobs,finish} = await fixture(t)
  const before = await brief()
  assert.deepEqual(before.tasks,[])
  assert.deepEqual(before.inbox,[])
  const receipt = await rpc('team/start',request)
  assert.deepEqual(await rpc('team/start',request),receipt)
  await assert.rejects(rpc('team/start',{...request,text:'Reused request with different content'}))
  assert.equal(jobs.length,1)

  const running = await brief({after:before.seq})
  assert.ok(running.seq>before.seq)
  assert.ok(running.changes.length>0)
  assert.equal(running.tasks.length,1)
  const [task] = running.tasks
  assert.ok(task.id)
  assert.equal(task.title,request.title)
  assert.equal(task.threadId,receipt.threadId)
  assert.equal(task.messageId,receipt.messageId)
  assert.equal(task.requirement,request.text)
  assert.equal(task.version,1)
  assert.equal(task.runVersion,1)
  assert.equal(task.attempt,1)
  assert.equal(task.status,'running')

  const revision = {requestId:randomUUID(),taskId:task.id,version:1,text:'Check the example export including empty rows.'}
  const revised = await rpc('team/revise',revision)
  assert.deepEqual(await rpc('team/revise',revision),revised)
  await assert.rejects(rpc('team/revise',{...revision,requestId:randomUUID(),text:'Version 1 has changed'}))
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].signal.aborted,false)
  const late = await finish(receipt,'Reviewed the earlier requirement.')
  assert.equal(late.reply,'Reviewed the earlier requirement.')
  assert.equal(late.stale,true)
  const [stale] = (await brief()).tasks
  assert.equal(stale.id,task.id)
  assert.equal(stale.version,2)
  assert.equal(stale.runVersion,1)
  assert.equal(stale.attempt,1)
  assert.equal(stale.requirement,revision.text)
  assert.equal(stale.status,'stale')

  const review = {taskId:task.id,version:2,messageId:receipt.messageId,verdict:'accept',text:'Checked the example output.'}
  await assert.rejects(rpc('team/review',review))
  const follow = {taskId:task.id,threadId:receipt.threadId,version:2,requestId:randomUUID(),text:'Use the empty-row fixture.'}
  await assert.rejects(rpc('team/follow',{...follow,threadId:randomUUID(),requestId:randomUUID()}))
  await assert.rejects(rpc('team/follow',{...follow,version:1,requestId:randomUUID()}))
  const retry = await rpc('team/follow',follow)
  assert.deepEqual(await rpc('team/follow',follow),retry)
  assert.equal(retry.threadId,receipt.threadId)
  assert.notEqual(retry.messageId,receipt.messageId)
  assert.equal(jobs.length,2)
  assert.equal(jobs[1].job.sessionId,jobs[0].job.sessionId)
  assert.match(jobs[1].job.text,/including empty rows/)
  assert.equal(jobs[1].job.resume,true)
  await finish(retry,'Verified the export and empty rows.')
  const waiting = await brief()
  assert.equal(waiting.tasks.length,1)
  assert.equal(waiting.tasks[0].id,task.id)
  assert.equal(waiting.tasks[0].attempt,2)
  assert.equal(waiting.tasks[0].runVersion,2)
  assert.equal(waiting.tasks[0].messageId,retry.messageId)
  assert.equal(waiting.tasks[0].status,'review')

  const accept = {...review,messageId:retry.messageId,requestId:randomUUID()}
  await assert.rejects(rpc('team/review',review))
  await assert.rejects(rpc('team/review',{...accept,version:1,requestId:randomUUID()}))
  await assert.rejects(rpc('team/review',{...accept,coordinatorId:randomUUID(),requestId:randomUUID()}))
  await assert.rejects(rpc('team/review',{...accept,text:' ',requestId:randomUUID()}))
  const accepted = await rpc('team/review',accept)
  assert.deepEqual(await rpc('team/review',accept),accepted)
  const current = await brief({after:waiting.seq})
  assert.equal(current.tasks[0].status,'accepted')
  const detail = await rpc('threads/task',{taskId:task.id})
  assert.deepEqual(detail.requirements.map(v=>v.text),[request.text,revision.text])
  assert.deepEqual(detail.attempts.map(a=>a.messageId),[receipt.messageId,retry.messageId])
  assert.equal(detail.attempts[1].evidence,accept.text)
  assert.ok(current.seq>waiting.seq)
  assert.ok(current.changes.length>0)
  assert.deepEqual(await brief({after:current.seq}),{...current,changes:[]})
  assert.deepEqual((await state()).brief,{seq:current.seq,tasks:current.tasks,inbox:current.inbox})
  assert.equal(jobs.length,2)
})

test('ordinary follow creates its own task and a returned result can be retried on the same child',async t => {
  const {rpc,brief,request,jobs,finish} = await fixture(t)
  const first = await rpc('team/start',request)
  await finish(first,'First review.')
  const second = await rpc('team/follow',{threadId:first.threadId,text:'Review the sampled rows.'})
  await finish(second,'Sampled only one row.')
  const {tasks} = await brief()
  assert.equal(tasks.length,2)
  const task = tasks.find(item => item.messageId===second.messageId)
  assert.ok(task)
  assert.equal(task.version,1)
  assert.equal(task.attempt,1)
  const decision = {taskId:task.id,version:1,messageId:second.messageId,verdict:'return'}
  await assert.rejects(rpc('team/review',{...decision,text:''}))
  await rpc('team/review',{...decision,text:'Sample at least two rows.'})
  const returned = (await brief()).tasks.find(item => item.id===task.id)
  assert.equal(returned.status,'returned')
  const retry = await rpc('team/follow',{taskId:task.id,version:1,threadId:second.threadId,text:'The second sample is in the fixture.'})
  await finish(retry,'Reviewed both samples.')
  assert.equal(jobs.length,3)
  assert.equal(jobs[2].job.sessionId,jobs[0].job.sessionId)
  const current = (await brief()).tasks
  assert.equal(current.length,2)
  assert.ok(current.some(item => item.messageId===first.messageId && item.status==='review'))
  const updated = current.find(item => item.id===task.id)
  assert.equal(updated.messageId,retry.messageId)
  assert.equal(updated.attempt,2)
  assert.equal(updated.status,'review')
  await rpc('team/revise',{taskId:task.id,version:1,text:'Review all rows instead of a sample.'})
  const stale = (await brief()).tasks.find(item => item.id===task.id)
  assert.equal(stale.version,2)
  assert.equal(stale.runVersion,1)
  assert.equal(stale.status,'stale')
  assert.equal(jobs.length,3)
})

test('restart retains the interrupted task and its receipt without replaying the run',async t => {
  const {rpc,brief,request,jobs,restart} = await fixture(t)
  const receipt = await rpc('team/start',request)
  const before = await brief()
  await restart()
  assert.ok(jobs[0].signal.aborted)
  jobs[0].resolve('Ignored completion after restart.')
  assert.deepEqual(await rpc('team/start',request),receipt)
  assert.equal((await rpc('threads/result',receipt)).delivery,'unknown')
  const recovered = await brief({after:before.seq})
  assert.equal(recovered.tasks.length,1)
  const [task] = recovered.tasks
  assert.equal(task.id,before.tasks[0].id)
  assert.equal(task.status,'blocked')
  assert.equal(task.attempt,1)
  assert.ok(recovered.changes.length>0)
  await assert.rejects(rpc('team/follow',{taskId:task.id,version:task.version,threadId:task.threadId,text:'Retry before verification.'}))
  assert.equal(jobs.length,1)
})

test('a bound child report appears once in the originating Coordinator inbox and stays isolated on rebind',async t => {
  const {rpc,brief,report,state,request,bind,childSessionId,jobs,finish} = await fixture(t)
  const receipt = await rpc('team/start',request)
  await finish(receipt,'Reviewed the example.')
  const before = await brief()
  const inbound = {sessionId:childSessionId,requestId:randomUUID(),text:'The example now has a second sample.'}
  await assert.rejects(report({...inbound,sessionId:randomUUID()}))
  const sent = await report(inbound)
  assert.ok(sent.messageId)
  assert.deepEqual(await report(inbound),sent)
  const received = await brief({after:before.seq})
  assert.equal(received.inbox.length,1)
  assert.ok(JSON.stringify(received.inbox).includes(inbound.text))
  assert.deepEqual(received.tasks,before.tasks)
  assert.ok(received.seq>before.seq)
  assert.ok(received.changes.length>0)
  assert.deepEqual((await state()).brief.inbox,received.inbox)

  const replacement = randomUUID()
  bind(replacement)
  const next = await brief({coordinatorId:replacement})
  assert.equal((await rpc('threads/list',{coordinatorId:replacement})).threads.some(t=>t.threadId===receipt.threadId),false)
  await assert.rejects(rpc('threads/task',{coordinatorId:replacement,taskId:before.tasks[0].id}))
  assert.deepEqual(next.tasks,[])
  assert.deepEqual(next.inbox,[])
  await assert.rejects(brief())
  await assert.rejects(rpc('team/review',{coordinatorId:replacement,taskId:before.tasks[0].id,version:1,
    messageId:receipt.messageId,verdict:'accept',text:'Checked the example.'}))
  assert.equal(await rpc('threads/result',{...receipt,coordinatorId:replacement}),null)
  assert.deepEqual((await state()).brief.tasks,[])
  assert.deepEqual((await state()).brief.inbox,[])
  assert.equal(jobs.length,1)
})

test('a brief pages through delivery events without hiding pending work or waking models',async t => {
  const {rpc,brief,childSessionId,jobs,restart}=await fixture(t)
  const messages=[]
  for (let i=0;i<103;i++) {
    const report={requestId:randomUUID(),sessionId:childSessionId,text:'Report '+i}
    const sent=await rpc('threads/sendToCoordinator',report)
    messages.push(sent.messageId)
  }
  const page=await brief()
  assert.equal(page.more,true)
  assert.equal(page.next,page.changes.at(-1).seq)
  assert.equal(page.inbox.length,103)
  assert.equal(page.changes.length,100)
  await restart()
  const rest=await brief({after:page.next})
  assert.equal(rest.more,false)
  assert.equal(rest.next,page.seq)
  assert.deepEqual([...page.changes,...rest.changes].map(e=>e.messageId),messages)
  assert.deepEqual(rest.inbox,page.inbox)
  assert.deepEqual((await brief({after:rest.next})).changes,[])
  assert.equal(jobs.length,0)
})

test('a desktop task keeps its dispatched version and cannot be retried on a replacement session',t => {
  const home = mkdtempSync(join(tmpdir(),'th-brief-desktop-'))
  const db = openWorkbench(home)
  t.after(() => {
    db.close()
    rmSync(home,{recursive:true,force:true})
  })
  const {id:projectId} = db.state().projects[0]
  const coordinatorId = randomUUID()
  const originalSessionId = randomUUID()
  const replacementSessionId = randomUUID()
  const provider = 'claude'
  const act = (input, checked) => db.action(readRequest({projectId,requestId:randomUUID(),...input}),checked)
  const checkedSession = id => ({path:home,session:{id,name:'Desktop fixture'}})
  act({type:'editProject',name:'Desktop fixture',path:home})
  act({type:'bindCoordinator',sessionId:coordinatorId},checkedSession(coordinatorId))
  const {id:threadId} = act({type:'createThread',title:'Desktop reviewer'})
  const bind = sessionId => act({type:'bindThread',threadId,provider,sessionId},checkedSession(sessionId))
  const brief = params => db.brief.read({coordinatorId,...params})
  function dispatch(sessionId,text,retry) {
    const request = readRequest({type:'sendThread',projectId,threadId,provider,sessionId,text,requestId:randomUUID()})
    // The private Coordinator path supplies the validated retry separately.
    if (retry) request.action.retry = retry
    return db.action(request,{...checkedSession(sessionId),coordinatorId})
  }

  bind(originalSessionId)
  const {id:messageId} = dispatch(originalSessionId,'Review the first row.')
  const [sending] = db.pending()
  assert.equal(sending.messageId,messageId)
  assert.equal(db.update(sending,{delivery:'running'}),true)
  const [task] = brief().tasks
  assert.equal(task.status,'running')
  assert.equal(task.messageId,messageId)
  assert.equal(task.runVersion,1)
  assert.equal(task.owner,'Desktop reviewer')

  const revision = db.brief.decide('revise',{coordinatorId,requestId:randomUUID(),taskId:task.id,version:1,text:'Review both rows.'})
  const beforeReply = brief()
  const [running] = db.pending()
  assert.equal(running.messageId,messageId)
  assert.equal(db.update(running,{delivery:'answered',reply:'Reviewed the first row.'}),true)
  const afterReply = brief({after:beforeReply.seq})
  assert.equal(afterReply.tasks[0].id,task.id)
  assert.equal(afterReply.tasks[0].version,2)
  assert.equal(afterReply.tasks[0].runVersion,1)
  assert.equal(afterReply.tasks[0].status,'stale')
  assert.ok(afterReply.changes.length>0)
  assert.equal(db.result(coordinatorId,messageId).reply,'Reviewed the first row.')

  bind(replacementSessionId)
  assert.throws(() => dispatch(replacementSessionId,'Check the empty row too.',revision),{status:409,message:/会话绑定已变更/})
  assert.deepEqual(db.pending(),[])
  assert.equal(brief().tasks[0].messageId,messageId)
  assert.equal(brief().tasks[0].status,'stale')

  bind(originalSessionId)
  const retry = dispatch(originalSessionId,'Check the empty row too.',revision)
  const [reattempt] = brief().tasks
  assert.equal(reattempt.id,task.id)
  assert.equal(reattempt.messageId,retry.id)
  assert.equal(reattempt.attempt,2)
  assert.equal(reattempt.runVersion,2)
  assert.match(db.outgoing(retry.id),/Review both rows\./)
  assert.match(db.outgoing(retry.id),/Check the empty row too\./)
})

test('a versioned plan survives restart, keeps critical work with the lead and never approves tasks',async t=>{
  const {rpc,brief,finish,request,bind,state,restart}=await fixture(t)
  assert.equal((await brief()).mode,'create')
  const rec=await rpc('team/start',request)
  await finish(rec,'A suggestion, not a decision')
  const first={id:'research',title:'Check the design',owner:'reviewer',critical:false,status:'pending'}
  const gate={id:'gate',title:'Confirm',owner:'Coordinator',critical:true,status:'pending',dependsOn:['research']}
  const input={version:0,requestId:randomUUID(),plan:{goal:'Plan without replaying raw replies',steps:[first,gate]}}
  const saved=await rpc('team/plan',input)
  assert.deepEqual(saved.ready,['research'])
  assert.deepEqual(await rpc('team/plan',input),saved)
  await assert.rejects(rpc('team/plan',{...input,requestId:randomUUID()}))
  await restart()
  assert.deepEqual((await state()).brief.plan,saved)
  const modify=steps=>rpc('team/plan',{version:1,plan:{goal:'Prove the change',steps}})
  for(const bad of [[first,first],[first,{...gate,owner:'reviewer'}],[gate],
    [{...first,dependsOn:['gate']},gate],[first,{...gate,status:'running'}],
    [{...first,status:'done'},gate],[{...first,status:'blocked'},gate]]) await assert.rejects(modify(bad))
  const updated=await modify([{...first,status:'done',evidence:'Compared both replies'},gate])
  assert.equal(updated.version,2)
  assert.deepEqual(updated.ready,['gate'])
  assert.equal((await brief()).tasks[0].status,'review')
  bind(randomUUID())
  assert.equal((await state()).brief.plan,undefined)
  await assert.rejects(modify([first]))
})
