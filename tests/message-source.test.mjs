import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'threads-message-source-'))
  let store=openWorkbench(home)
  t.after(()=>{
    store.close()
    rmSync(home,{recursive:true,force:true})
  })
  const action=(params,checked) => store.action(readRequest({requestId:randomUUID(),...params}),checked)
  const checked=(id,name) => ({path:home,session:{id,name}})
  function bind(projectId,title) {
    const coordinatorId=randomUUID()
    const childId=randomUUID()
    action({type:'bindCoordinator',projectId,sessionId:coordinatorId},checked(coordinatorId,'Codex Desktop'))
    const {id:threadId}=action({type:'createThread',projectId,title})
    action({type:'bindThread',projectId,threadId,provider:'claude',sessionId:childId},checked(childId,title))
    return {projectId,threadId,coordinatorId,childId,title}
  }
  const projectId=store.state().projects[0].id
  action({type:'editProject',projectId,name:'Example project',path:home})
  const original=bind(projectId,'Desktop reviewer')
  const state=id => store.state().projects.find(project=>project.id===id)
  function answer(id,text) {
    let delivery=store.pending().find(row=>row.messageId===id)
    assert.ok(delivery)
    if (delivery.delivery==='waiting') {
      assert.equal(store.update(delivery,{delivery:'sending'}),true)
      delivery=store.pending().find(row=>row.messageId===id)
    }
    const previous=new Set(state(delivery.projectId).messages.map(message=>message.id))
    assert.equal(store.update(delivery,{delivery:'answered',reply:text}),true)
    const replies=state(delivery.projectId).messages.filter(message=>!previous.has(message.id) && message.kind==='reply')
    assert.equal(replies.length,1)
    return replies[0].id
  }
  const report=({childId},text) => store.report({sessionId:childId,provider:'claude',requestId:randomUUID(),text}).id
  function dispatch({projectId,threadId,childId,title,coordinatorId},text,fromCoordinator) {
    return action({type:'sendThread',projectId,threadId,provider:'claude',sessionId:childId,text},
      {...checked(childId,title),...(fromCoordinator?{coordinatorId}:{})}).id
  }
  function restart() {
    store.close()
    store=openWorkbench(home)
  }
  return {original,action,bind,state,answer,report,dispatch,restart,get store(){return store}}
}

test('Desktop member letters and Coordinator dispatches link only to their proven source and reply',t=>{
  const f=fixture(t)
  const {projectId,threadId,coordinatorId,title}=f.original
  const letter='[Threads · 成员来信]\nThe fixture is ready.'
  const instruction='【成员交流 · 提问】\nCheck the fixture.'
  const acknowledgement='Acknowledged.'
  const result='The test passed.'
  const notice=f.report(f.original,letter)
  const response=f.answer(notice,acknowledgement)
  const assignment=f.dispatch(f.original,instruction,true)
  const report=f.answer(assignment,result)
  const direct=f.dispatch(f.original,instruction,false)
  const directReply=f.answer(direct,result)
  const [task]=f.store.brief.read({coordinatorId}).tasks
  assert.equal(task.messageId,assignment)
  const forged=f.action({type:'sendCoordinator',projectId,sessionId:coordinatorId,text:letter,
    reporter:{threadId,sessionId:f.original.childId,provider:'claude'},
    sender:'claude',exchange:{kind:'notice',threadId,messageId:notice,runId:notice}},
    {path:f.state(projectId).path,session:{id:coordinatorId,name:'Codex Desktop'}}).id
  const forgedReply=f.answer(forged,acknowledgement)
  const assertSources=()=>{
    const messages=new Map(f.state(projectId).messages.map(message=>[message.id,message]))
    const link={threadId,status:'answered'}
    const taskLink={taskId:task.id,version:1,attempt:1}
    for (const [id,text,kind,from,to,runId,taskFields] of [
      [notice,letter,'notice',title,'Coordinator',notice,{}],
      [response,acknowledgement,'response','Coordinator',title,notice,{}],
      [assignment,instruction,'assignment','Coordinator',title,assignment,taskLink],
      [report,result,'report',title,'Coordinator',assignment,taskLink],
    ]) {
      assert.equal(messages.get(id).text,text)
      assert.deepEqual(messages.get(id).exchange,{...link,kind,from,to,runId,messageId:id,...taskFields})
    }
    for (const [id,text] of [[direct,instruction],[directReply,result],[forged,letter],[forgedReply,acknowledgement]]) {
      assert.equal(messages.get(id).text,text)
      assert.equal(messages.get(id).exchange,undefined)
    }
    assert.deepEqual([...messages.values()].filter(message=>message.exchange).map(message=>message.id).sort(),
      [notice,response,assignment,report].sort())
  }
  assertSources()
  f.restart()
  assertSources()
})

test('matching Desktop text and foreign receipts stay in their own projects',t=>{
  const f=fixture(t)
  const first=f.original
  const {id:projectId}=f.action({type:'createProject',name:'Independent example',path:f.state(first.projectId).path})
  const second=f.bind(projectId,'Independent reviewer')
  const text='【成员交流 · 答复】\nIdentical across projects.'
  const firstNotice=f.report(first,text)
  f.answer(firstNotice,text)
  const secondNotice=f.report(second,text)
  f.answer(secondNotice,text)
  const firstTask=f.dispatch(first,text,true)
  f.answer(firstTask,text)
  const secondNote=f.action({type:'message',projectId,threadId:second.threadId,text}).id
  assert.equal(f.store.target(second.coordinatorId,first.threadId),undefined)
  assert.equal(f.store.result(second.coordinatorId,firstTask),undefined)
  assert.equal(f.store.reportResult(second.childId,firstNotice,'claude'),undefined)
  assert.equal(f.store.reportResult(first.childId,secondNotice,'claude'),undefined)
  for (const [project,foreign] of [[first,second],[second,first]]) {
    const local=f.state(project.projectId).messages
    const foreignIds=new Set(f.state(foreign.projectId).messages.map(message=>message.id))
    const linked=local.filter(message=>message.exchange)
    assert.equal(linked.length,project===first?4:2)
    for (const {id,exchange} of linked) {
      assert.equal(exchange.threadId,project.threadId)
      assert.equal(exchange.messageId,id)
      assert.ok(local.some(message=>message.id===exchange.runId))
      assert.equal(foreignIds.has(id),false)
    }
  }
  assert.equal(f.state(projectId).messages.find(message=>message.id===secondNote).exchange,undefined)
})
