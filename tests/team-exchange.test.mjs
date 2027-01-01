import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {memberQuestion} from '../apps/web/src/team-exchange.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'threads-member-exchange-'))
  let store=openWorkbench(home)
  const project=store.state().projects[0]
  const coordinatorId=randomUUID()
  const jobs=[]
  const action=(params,check) => store.action(readRequest({requestId:randomUUID(),...params}),check)
  function bind(sessionId,projectId=project.id) {
    action({type:'bindCoordinator',projectId,sessionId},
      {path:home,session:{id:sessionId,name:'Synthetic Coordinator'}})
  }
  action({type:'editProject',projectId:project.id,name:'Synthetic project',path:home})
  bind(coordinatorId)
  const run=(task,progress,signal,identify) => new Promise((resolve,reject) => {
    jobs.push({task,signal,reject,answer(text,nativeId=task.resume?task.sessionId:randomUUID()) {
      try {
        if (identify) identify(nativeId)
        progress('agent','Synthetic identity confirmed')
        resolve(text)
      } catch (error) { reject(error) }
      return nativeId
    }})
  })
  let runner=createCliRunner(store.cli,run,()=>{},run,run)
  t.after(()=>{
    runner.close()
    store.close()
    rmSync(home,{recursive:true,force:true})
  })
  const request=(op,p={}) => runner.request(op,{coordinatorId,requestId:randomUUID(),...p})
  const result=({messageId}) => store.result(coordinatorId,messageId)
  const state=() => store.state().projects.find(p=>p.id===project.id)
  function start(provider='claude-cli',p={}) {
    return request('start',{provider,title:'Synthetic member',text:'Establish the example member.',
      model:provider==='agy-cli'?'default':'sonnet',effort:provider==='agy-cli'?'default':'medium',...p})
  }
  async function members() {
    const alice=start('claude-cli',{title:'Alice'})
    const bob=start('agy-cli',{title:'Bob'})
    jobs[0].answer('Ready, Alice.')
    const bobNative=jobs[1].answer('Ready, Bob.')
    await tick()
    return {alice,bob,aliceNative:jobs[0].task.sessionId,bobNative}
  }
  const follow=(receipt,p={}) => request('follow',{threadId:receipt.threadId,text:'Review the export fixture.',...p})
  const publish=(version,text) => store.brief.publish({coordinatorId,requestId:randomUUID(),name:'export',version,text})
  const revise=(taskId,version,text) => store.brief.decide('revise',{coordinatorId,requestId:randomUUID(),taskId,version,text})
  const brief=() => store.brief.read({coordinatorId})
  function restart() {
    runner.close()
    store.close()
    store=openWorkbench(home)
    store.cli.recover()
    runner=createCliRunner(store.cli,run,()=>{},run,run)
  }
  return {coordinatorId,request,result,state,bind,action,jobs,start,members,follow,publish,revise,brief,restart,home}
}

test('confirming a new Codex identity preserves its authorized question through to the reply',async t=>{
  const {jobs,start,result}=fixture(t)
  const peer=start()
  jobs[0].answer('Ready')
  await tick()
  const receipt=start('codex-cli',{model:'default',askPeer:peer.threadId})
  const id=jobs[1].answer('{"question":"Is zero allowed?"}')
  await tick()
  assert.equal(jobs[2].task.threadId,peer.threadId)
  jobs[2].answer('Yes')
  await tick()
  assert.equal(jobs[3].task.sessionId,id)
  assert.equal(jobs[3].task.resume,true)
  jobs[3].answer('Verified')
  await tick()
  assert.equal(result(receipt).delivery,'answered')
})

test('managed CLI members exchange a question when the peer is idle and the original dispatch finishes',async t=>{
  const {members,jobs,follow,request,result,state,brief,publish,restart,home}=fixture(t)
  const {alice,bob,aliceNative,bobNative}=await members()
  publish(0,'Zero is a significant value.')
  const peerTask=follow(bob,{text:'A separate review already running.'})
  const p={requestId:randomUUID(),threadId:alice.threadId,askPeer:bob.threadId,
    text:'Review a synthetic CSV export.',context:{name:'export',version:1}}
  const assignment=request('follow',p)
  assert.deepEqual(request('follow',p),assignment)
  assert.throws(()=>request('follow',{...p,askPeer:alice.threadId}),/请求编号已使用/u)
  assert.equal(jobs.length,4)
  assert.equal(jobs[3].task.sessionId,aliceNative)
  assert.match(jobs[3].task.text,/向 Coordinator 指定的成员提问一次/u)
  assert.match(jobs[3].task.text,/Zero is a significant value/u)
  jobs[3].answer('{"question":"Does the CSV preserve zero?"}')
  await tick()
  assert.equal(result(assignment).delivery,'running')
  assert.equal(jobs.length,4)
  assert.throws(()=>follow(alice),/任务运行中/u)
  jobs[2].answer('Peer finished its separate review.')
  await tick()
  assert.equal(result(peerTask).delivery,'answered')
  assert.equal(jobs.length,5)
  const peer=jobs[4].task
  assert.deepEqual([peer.threadId,peer.sessionId,peer.path,peer.resume],[bob.threadId,bobNative,home,true])
  assert.notEqual(peer.messageId,assignment.messageId)
  assert.match(peer.text,/Does the CSV preserve zero\?/u)
  assert.match(peer.text,/Zero is a significant value/u)
  assert.doesNotMatch(peer.text,/Review a synthetic CSV export|A separate review already running/u)
  assert.equal(result(peer),undefined)
  jobs[4].answer('Yes. The second row contains zero.')
  await tick()
  assert.equal(jobs.length,6)
  const continuation=jobs[5].task
  assert.deepEqual([continuation.messageId,continuation.threadId,continuation.sessionId,continuation.resume],
    [assignment.messageId,alice.threadId,aliceNative,true])
  assert.match(continuation.text,/The second row contains zero/u)
  assert.match(continuation.text,/不能再向成员提问/u)
  jobs[5].answer('Confirmed that the export preserves zero.')
  await tick()
  assert.equal(result(assignment).reply,'Confirmed that the export preserves zero.')
  assert.equal(brief().tasks.length,4)
  const task=brief().tasks.find(task=>task.messageId===assignment.messageId)
  assert.equal(task.status,'review')
  function assertExchange() {
    const timeline=state().messages
    const exchanges=timeline.filter(message=>message.kind!=='activity' && message.exchange?.kind==='peer')
    assert.equal(exchanges.length,4)
    assert.equal(new Set(exchanges.map(message=>message.id)).size,4)
    const link={runId:assignment.messageId,taskId:task.id,version:1,attempt:1,status:'answered'}
    for (const {threadId} of [alice,bob]) {
      const [question,answer]=exchanges.filter(message=>message.threadId===threadId)
      assert.equal(question.text,'【成员交流 · 提问】\nDoes the CSV preserve zero?')
      assert.equal(answer.text,'【成员交流 · 答复】\nYes. The second row contains zero.')
      for (const [message,from,to] of [[question,'Alice','Bob'],[answer,'Bob','Alice']]) {
        assert.deepEqual(message.exchange,{...link,kind:'peer',messageId:message.id,threadId,from,to})
      }
      if (threadId===bob.threadId) assert.equal(question.id,peer.messageId)
    }
    assert.deepEqual(timeline.find(message=>message.id==='activity-'+peer.messageId).exchange,
      exchanges.find(message=>message.id===peer.messageId).exchange)
    const workerPrompt=timeline.find(message=>message.id===assignment.messageId)
    assert.deepEqual(workerPrompt.exchange,{...link,kind:'assignment',messageId:workerPrompt.id,
      threadId:alice.threadId,from:'Coordinator',to:'Alice'})
    const report=timeline.find(message=>message.id==='report-'+assignment.messageId)
    assert.equal(report.threadId,null)
    const original=timeline.find(message=>message.id===report.exchange.messageId)
    assert.equal(original.threadId,alice.threadId)
    assert.equal(original.text,report.text)
    assert.deepEqual(report.exchange,{...link,kind:'report',messageId:original.id,
      threadId:alice.threadId,from:'Alice',to:'Coordinator'})
    assert.deepEqual(original.exchange,report.exchange)
  }
  assertExchange()
  restart()
  assertExchange()
})

test('question envelopes cannot select a recipient or authorize a second question',async t=>{
  for (const invalid of ['{"question":"A","question":"B"}','{"question":"A","to":"B"}',
    '```json\n{"question":"A"}\n```','{"question":""}','{"question":"\\u0000"}',
    '{"question":"'+'a'.repeat(4001)+'"}']) assert.equal(memberQuestion(invalid),undefined)
  assert.equal(memberQuestion(' { "question": "A \\"quotation\\"\n" } '),undefined)
  assert.equal(memberQuestion(' { "question": "A \\"quotation\\"\\n" } '),'A "quotation"')

  const {members,jobs,follow,start,result,request,action,home,bind,brief}=fixture(t)
  const {alice,bob}=await members()
  assert.throws(()=>follow(alice,{askPeer:alice.threadId}),/另一名/u)
  const foreign=action({type:'createProject',name:'Other synthetic project',path:home})
  const foreignCoordinator=randomUUID()
  bind(foreignCoordinator,foreign.id)
  const outsider=start('claude-cli',{coordinatorId:foreignCoordinator})
  assert.throws(()=>follow(alice,{askPeer:outsider.threadId}),/不属于/u)
  const unauthenticated=start()
  assert.throws(()=>follow(alice,{askPeer:unauthenticated.threadId}),/核实身份/u)
  request('archive',{threadId:bob.threadId})
  assert.throws(()=>follow(alice,{askPeer:bob.threadId}),/已打开/u)
  request('restore',{threadId:bob.threadId})
  const unauthorized=follow(alice)
  jobs[4].answer('{"question":"Who decides?"}')
  await tick()
  assert.equal(result(unauthorized).reply,'{"question":"Who decides?"}')
  assert.equal(jobs.length,5)
  const spoof=follow(alice,{askPeer:bob.threadId})
  jobs[5].answer(JSON.stringify({question:'Try a different target',to:outsider.threadId}))
  await tick()
  assert.equal(result(spoof).delivery,'answered')
  assert.equal(jobs.length,6)

  const fresh=start('agy-cli',{askPeer:alice.threadId})
  const native=jobs[6].answer('{"question":"Which column?"}')
  await tick()
  jobs[7].answer('The Quantity column.')
  await tick()
  const resumed=jobs[8]
  assert.equal(resumed.task.sessionId,native)
  resumed.answer('{"question":"Can I ask another member?"}')
  await tick()
  assert.equal(result(fresh).delivery,'failed')
  assert.equal(jobs.length,9)
  assert.equal(brief().tasks.find(item=>item.messageId===fresh.messageId).status,'blocked')
})

test('revision, shared context expiry and Coordinator rebinding stop forwarding across the exchange',async t=>{
  const {members,jobs,follow,result,brief,publish,revise,coordinatorId,bind}=fixture(t)
  const {alice,bob}=await members()
  const p={askPeer:bob.threadId,context:{name:'export',version:1}}
  publish(0,'Version one.')
  const old=follow(alice,p)
  const oldTask=brief().tasks.find(task=>task.messageId===old.messageId)
  revise(oldTask.id,oldTask.version,'Use the updated requirements.')
  jobs[2].answer('{"question":"Do we keep zero?"}')
  await tick()
  assert.equal(result(old).stale,true)
  assert.equal(jobs.length,3)

  const active=follow(alice,p)
  jobs[3].answer('{"question":"Do we keep zero?"}')
  await tick()
  assert.equal(jobs.length,5)
  publish(1,'Version two.')
  jobs[4].answer('Answer for the expired context.')
  await tick()
  assert.equal(result(active).stale,true)
  assert.equal(jobs.length,5)

  const waitingPeer=follow(bob)
  const invalid=follow(alice,{askPeer:bob.threadId})
  jobs[6].answer('{"question":"Will this be sent?"}')
  await tick()
  assert.equal(result(invalid).delivery,'running')
  bind(randomUUID())
  bind(coordinatorId)
  jobs[5].answer('Peer ready again.')
  await tick()
  assert.equal(result(waitingPeer).delivery,'answered')
  assert.equal(result(invalid).delivery,'failed')
  assert.equal(jobs.length,7)
})

test('interrupted member turns recover without replaying the question or forwarding late output',async t=>{
  const {members,jobs,follow,result,request,restart,state}=fixture(t)
  const {alice,bob}=await members()
  const p={requestId:randomUUID(),askPeer:bob.threadId}
  const assignment=follow(alice,p)
  jobs[2].answer('{"question":"Which fixture?"}')
  await tick()
  assert.equal(jobs.length,4)
  const peer=jobs[3]
  assert.equal(peer.task.threadId,bob.threadId)
  restart()
  assert.ok(peer.signal.aborted)
  assert.equal(result(assignment).delivery,'unknown')
  peer.answer('Late answer after restart.')
  await tick()
  assert.equal(jobs.length,4)
  assert.deepEqual(follow(alice,p),assignment)
  assert.throws(()=>follow(alice),/先核对/u)
  assert.throws(()=>follow(bob),/先核对/u)
  assert.doesNotMatch(JSON.stringify(state().messages),/Late answer after restart/u)
  request('resolve',assignment)
  request('resolve',{threadId:bob.threadId,messageId:peer.task.messageId})
  assert.equal(result(assignment).delivery,'cancelled')
  const next=follow(alice)
  jobs[4].answer('Manually resumed the original member.')
  await tick()
  assert.equal(result(next).delivery,'answered')
})
