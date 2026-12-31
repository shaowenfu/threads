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
  const home = mkdtempSync(join(tmpdir(),'th-agy-'))
  const coordinatorId = randomUUID()
  const store = openWorkbench(home)
  const {id:projectId} = store.state().projects[0]
  store.action(readRequest({type:'editProject',projectId,name:'Synthetic fixture',path:home,requestId:randomUUID()}))
  store.action(readRequest({type:'bindCoordinator',projectId,sessionId:coordinatorId,requestId:randomUUID()}),
    {path:home,session:{id:coordinatorId,name:'Synthetic Coordinator'}})
  store.close()

  const jobs = []
  const claudeJobs = []
  let service,origin
  async function stop() {
    if (!service) return
    const closed = once(service.server,'close')
    service.close()
    service = undefined
    await closed
  }
  async function start() {
    service = createWorkbenchServer(home,join(home,'no-codex'),{dir:join(home,'no-claude')},
      {claudeProjects:home,antigravityBrain:home},async (job,progress) => {
        claudeJobs.push(job)
        progress('agent','Synthetic Claude session confirmed')
        return 'Claude reviewed the fixture.'
      },(job,progress,signal,identify) => new Promise((resolve,reject) => {
        jobs.push({job,progress,signal,identify,resolve,reject})
      }))
    service.server.listen(0,'127.0.0.1')
    await once(service.server,'listening')
    origin = 'http://127.0.0.1:'+service.server.address().port
  }
  t.after(async () => {
    await stop()
    rmSync(home,{recursive:true,force:true})
  })
  await start()
  const rpc = (method,params={}) => callBridgeRpc(service.antigravitySocketPath,method,
    {coordinatorId,requestId:randomUUID(),...params})
  const state = async () => (await (await fetch(origin+'/api/state')).json()).projects[0]
  const thread = async threadId => (await state()).threads.find(item => item.id===threadId)
  const activity = async messageId => (await state()).messages.find(item => item.id==='activity-'+messageId)?.activity
  const result = receipt => rpc('threads/result',receipt)
  const request = (text='Review the synthetic fixture.') => ({requestId:randomUUID(),title:'Fixture review',
    provider:'agy-cli',model:'default',effort:'default',text})
  return {rpc,state,thread,activity,result,request,jobs,claudeJobs,home,restart:async () => { await stop(); await start() }}
}

async function waitFor(read,predicate) {
  for (let attempt=0; attempt<100; attempt++) {
    const value = await read()
    if (predicate(value)) return value
    await delay(25)
  }
  assert.fail('Synthetic workbench state did not update')
}

function confirm(run,nativeId) {
  run.identify(nativeId)
  run.progress('agent','Synthetic Antigravity session confirmed')
}

function completeWithIdentity(run,nativeId,answer) {
  try {
    confirm(run,nativeId)
    run.resolve(answer)
  } catch (error) {
    run.reject(error)
  }
}

test('Antigravity CLI confirms a new native session, streams public progress and restores it by UUID',async t => {
  const {rpc,state,thread,activity,result,request,jobs,home,restart} = await fixture(t)
  const dispatch = request()
  const receipt = await rpc('team/start',dispatch)
  assert.deepEqual(await rpc('team/start',dispatch),receipt)
  await assert.rejects(rpc('team/start',{...dispatch,text:'Different task with the same request ID.'}))
  assert.equal(jobs.length,1)
  const [first] = jobs
  assert.equal(first.job.resume,false)
  assert.equal(first.job.path,home)
  assert.equal(first.job.model,'default')
  assert.equal(first.job.effort,'default')
  const pending = await thread(receipt.threadId)
  assert.equal(pending.provider,'agy-cli')
  assert.equal(pending.confirmed,false)
  assert.equal(pending.sessionId,undefined)
  assert.equal((await result(receipt)).delivery,'running')
  assert.equal(await rpc('threads/result',{...receipt,coordinatorId:randomUUID()}),null)
  await assert.rejects(rpc('team/follow',{threadId:receipt.threadId,text:'Do overlapping work.'}))
  await assert.rejects(rpc('team/archive',{threadId:receipt.threadId}))

  const nativeId = randomUUID()
  confirm(first,nativeId)
  first.progress('commentary','Checking the ')
  first.progress('commentary','example rows.')
  first.progress('tool','读取文件')
  const steps = await waitFor(() => activity(receipt.messageId),value => value?.steps.some(step => step.text==='读取文件'))
  assert.ok(steps.steps.some(step => step.kind==='commentary' && step.text==='Checking the example rows.'))
  const confirmed = await thread(receipt.threadId)
  assert.equal(confirmed.confirmed,true)
  assert.equal(confirmed.sessionId,nativeId)

  first.resolve('The fixture has two rows.')
  const finished = await waitFor(() => result(receipt),value => value.delivery!=='running')
  assert.equal(finished.delivery,'answered')
  assert.equal(finished.reply,'The fixture has two rows.')
  assert.equal((await activity(receipt.messageId)).status,'completed')
  const [task] = (await rpc('threads/brief')).tasks
  assert.equal(task.messageId,receipt.messageId)
  assert.equal(task.status,'review')
  await rpc('team/review',{taskId:task.id,version:task.version,messageId:receipt.messageId,
    verdict:'return',text:'Also check whether both rows contain data.'})

  await rpc('team/archive',{threadId:receipt.threadId})
  await assert.rejects(rpc('team/follow',{threadId:receipt.threadId,text:'Send to an archived member.'}))
  await restart()
  const saved = await thread(receipt.threadId)
  assert.equal(saved.status,'done')
  assert.equal(saved.sessionId,nativeId)
  assert.equal(saved.confirmed,true)
  assert.deepEqual(await rpc('team/start',dispatch),receipt)
  assert.deepEqual(await result(receipt),finished)
  assert.equal((await state()).messages.filter(message => message.id==='report-'+receipt.messageId).length,1)
  assert.equal(jobs.length,1)

  await rpc('team/restore',{threadId:receipt.threadId})
  const follow = {threadId:receipt.threadId,taskId:task.id,version:task.version,requestId:randomUUID(),
    text:'Check whether both rows contain data.'}
  const next = await rpc('team/follow',follow)
  assert.deepEqual(await rpc('team/follow',follow),next)
  assert.equal(next.threadId,receipt.threadId)
  assert.notEqual(next.messageId,receipt.messageId)
  assert.equal(jobs.length,2)
  const second = jobs[1]
  assert.equal(second.job.resume,true)
  assert.equal(second.job.sessionId,nativeId)
  assert.equal(second.job.path,home)
  assert.match(second.job.text,/Check whether both rows contain data/)
  completeWithIdentity(second,nativeId,'Both rows contain data.')
  const updated = await waitFor(() => result(next),value => value.delivery!=='running')
  assert.equal(updated.delivery,'answered')
  assert.equal(updated.reply,'Both rows contain data.')
  const decision = {taskId:task.id,version:task.version,verdict:'accept',text:'Verified both rows in the fixture.'}
  await assert.rejects(rpc('team/review',{...decision,messageId:receipt.messageId}))
  await rpc('team/review',{...decision,messageId:next.messageId})
  assert.equal((await rpc('threads/brief')).tasks.find(item => item.id===task.id).status,'accepted')
})

test('Antigravity CLI interruption retains its confirmed UUID and recovers without replay',async t => {
  const {rpc,state,thread,result,request,jobs,restart} = await fixture(t)
  const dispatch = request()
  const receipt = await rpc('team/start',dispatch)
  const [first] = jobs
  const nativeId = randomUUID()
  confirm(first,nativeId)
  first.progress('commentary','Partial synthetic output.')
  await restart()
  assert.ok(first.signal.aborted)
  assert.throws(() => first.identify(randomUUID()))
  first.resolve('Late synthetic output.')
  assert.equal((await result(receipt)).delivery,'unknown')
  assert.equal((await thread(receipt.threadId)).sessionId,nativeId)
  assert.deepEqual(await rpc('team/start',dispatch),receipt)
  await assert.rejects(rpc('team/follow',{threadId:receipt.threadId,text:'Retry before checking the result.'}))
  await assert.rejects(rpc('team/archive',{threadId:receipt.threadId}))
  await assert.rejects(rpc('team/resolve',{...receipt,messageId:randomUUID()}))
  assert.equal(jobs.length,1)
  await rpc('team/resolve',receipt)
  const resolved = await result(receipt)
  assert.equal(resolved.reply,null)
  assert.equal((await state()).messages.some(message => message.text==='Late synthetic output.'),false)
  const next = await rpc('team/follow',{threadId:receipt.threadId,text:'Resume the checked native session.'})
  assert.equal(jobs.length,2)
  assert.equal(jobs[1].job.resume,true)
  assert.equal(jobs[1].job.sessionId,nativeId)
  completeWithIdentity(jobs[1],nativeId,'Resumed the fixture review.')
  assert.equal((await waitFor(() => result(next),value => value.delivery!=='running')).delivery,'answered')
})

test('Antigravity CLI failure, missing identity and conflicting UUIDs cannot supply review evidence',async t => {
  const {rpc,state,thread,result,request,jobs,claudeJobs} = await fixture(t)
  const dispatch = request('Review using an unavailable CLI.')
  const failed = await rpc('team/start',dispatch)
  jobs[0].reject(new Error('SYNTHETIC_RAW_CLI_ERROR'))
  const rejected = await waitFor(() => result(failed),value => value.delivery!=='running')
  assert.equal(rejected.delivery,'failed')
  assert.equal(rejected.reply,null)
  assert.deepEqual(await rpc('team/start',dispatch),failed)
  assert.equal(jobs.length,1)

  const unidentified = await rpc('team/start',request('Receipt from an unidentified session.'))
  jobs[1].progress('agent','Synthetic public progress without identity')
  assert.equal((await thread(unidentified.threadId)).confirmed,false)
  jobs[1].resolve('Unidentified synthetic response.')
  const missing = await waitFor(() => result(unidentified),value => value.delivery!=='running')
  assert.equal(missing.reply,null)
  await assert.rejects(rpc('team/follow',{threadId:unidentified.threadId,text:'Resume a placeholder.'}))

  const original = await rpc('team/start',request('Establish the original native session.'))
  const nativeId = randomUUID()
  completeWithIdentity(jobs[2],nativeId,'Original synthetic response.')
  assert.equal((await waitFor(() => result(original),value => value.delivery!=='running')).delivery,'answered')

  const duplicate = await rpc('team/start',request('Receive a UUID owned by another thread.'))
  completeWithIdentity(jobs[3],nativeId,'Duplicate synthetic response.')
  const conflict = await waitFor(() => result(duplicate),value => value.delivery!=='running')
  assert.equal(conflict.reply,null)
  assert.equal((await thread(duplicate.threadId)).confirmed,false)

  const wrongSession = await rpc('team/follow',{threadId:original.threadId,text:'Receive a foreign UUID when resuming.'})
  completeWithIdentity(jobs[4],randomUUID(),'Foreign synthetic response.')
  const mismatch = await waitFor(() => result(wrongSession),value => value.delivery!=='running')
  assert.equal(mismatch.reply,null)
  assert.equal((await thread(original.threadId)).sessionId,nativeId)

  const {tasks} = await rpc('threads/brief')
  for (const receipt of [failed,unidentified,duplicate,wrongSession]) {
    const task = tasks.find(item => item.messageId===receipt.messageId)
    assert.ok(task)
    await assert.rejects(rpc('team/review',{taskId:task.id,version:task.version,messageId:receipt.messageId,
      verdict:'accept',text:'No confirmed answer to review.'}))
  }
  const timeline = await state()
  assert.equal(timeline.threads.filter(member => member.sessionId===nativeId).length,1)
  assert.doesNotMatch(JSON.stringify(timeline),/SYNTHETIC_RAW_CLI_ERROR|(?:Unidentified|Duplicate|Foreign) synthetic response/)

  const {provider,...claude} = request('Review the same fixture with Claude.')
  const existing = await rpc('team/start',{...claude,model:'sonnet',effort:'medium'})
  assert.equal((await waitFor(() => result(existing),value => value.delivery!=='running')).reply,'Claude reviewed the fixture.')
  assert.equal((await thread(existing.threadId)).provider,'claude-cli')
  assert.equal(claudeJobs.length,1)
  assert.equal(jobs.length,5)
})
