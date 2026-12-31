import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {installLifecycle,memberLifecycle} from '../apps/web/src/member-lifecycle.ts'
import {openWorkbench,readRequest,WorkbenchError} from '../apps/web/src/workbench-store.ts'

function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'threads-member-lifecycle-'))
  const store=openWorkbench(home)
  const file=join(home,'workbench.sqlite')
  const db=new DatabaseSync(file)
  installLifecycle(db)
  const life=memberLifecycle(db)
  t.after(()=>{db.close();store.close();rmSync(home,{recursive:true,force:true})})
  const first=store.state().projects[0].id
  const coordinator=randomUUID()
  function action(type,params,check) {
    return store.action(readRequest({type,requestId:randomUUID(),...params}),check)
  }
  function bind(projectId,sessionId) {
    return action('bindCoordinator',{projectId,sessionId},{path:home,session:{id:sessionId,name:'Fixture Coordinator'}})
  }
  action('editProject',{projectId:first,name:'First project',path:home})
  bind(first,coordinator)
  const dispatch=(op,params)=>store.cli.request(op,{coordinatorId:coordinator,requestId:randomUUID(),...params})
  const start=()=>dispatch('start',{title:'Fixture member',text:'Inspect the example.',model:'sonnet',effort:'medium'})
  function ready() {
    const {task,receipt}=start()
    store.cli.progress(task,[],true)
    store.cli.finish(receipt.messageId,'answered','Fixture reply.')
    return receipt.threadId
  }
  return {action,bind,coordinator,db,file,first,home,life,store,start,dispatch,ready}
}

const status=code=>error=>error instanceof WorkbenchError && error.status===code

test('the lifecycle table installs idempotently and deletes state with its thread',()=>{
  const db=new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY) STRICT')
    installLifecycle(db)
    installLifecycle(db)
    db.exec("INSERT INTO threads VALUES ('member')")
    db.exec("INSERT INTO member_lifecycle VALUES ('member','owner','session','codex-cli','idle',NULL)")
    db.exec("DELETE FROM threads WHERE id='member'")
    assert.equal(db.prepare('SELECT count(*) AS count FROM member_lifecycle').get().count,0)
  } finally { db.close() }
})

test('manual lifecycle persists and only the original, uniquely bound Coordinator can change it',t=>{
  const {action,bind,coordinator,db,file,first,home,life,ready}=fixture(t)
  const id=ready()
  const note={lifecycle:'waiting_user',lifecycleReason:'Confirm the fixture.'}
  assert.deepEqual(life.read(id),{lifecycle:'idle'})
  assert.throws(()=>life.set(coordinator,id,'working','not allowed'),status(400))
  assert.throws(()=>life.set(coordinator,id,'blocked',' '),status(400))
  assert.throws(()=>life.set(coordinator,id,'blocked','a'.repeat(241)),status(400))
  life.set(coordinator,id,'waiting_user','  Confirm the fixture.  ')
  assert.throws(()=>life.checkArchive(coordinator,id),status(409))
  const reopened=new DatabaseSync(file)
  try { assert.deepEqual(memberLifecycle(reopened).read(id),note) }
  finally { reopened.close() }

  const second=action('createProject',{name:'Second project',path:home}).id
  const another=randomUUID()
  bind(second,another)
  assert.throws(()=>life.set(another,id,'idle'),status(403))
  assert.throws(()=>life.checkArchive(another,id),status(403))
  db.prepare('UPDATE coordinators SET session_id=? WHERE project_id=?').run(coordinator,second)
  assert.throws(()=>life.set(coordinator,id,'idle'),status(409))
  db.prepare('UPDATE coordinators SET session_id=? WHERE project_id=?').run(another,second)

  const replacement=randomUUID()
  bind(first,replacement)
  assert.deepEqual(life.read(id),{lifecycle:'idle'})
  assert.throws(()=>life.set(coordinator,id,'idle'),status(403))
  assert.throws(()=>life.set(replacement,id,'idle'),status(403))
  bind(first,coordinator)
  assert.deepEqual(life.read(id),note)
  life.clear(id)
  assert.deepEqual(life.read(id),{lifecycle:'idle'})
  assert.doesNotThrow(()=>life.checkArchive(coordinator,id))
})

test('delivery state protects in-flight and uncertain members while answered or resolved members can archive',t=>{
  const {coordinator,db,life,store,start,dispatch}=fixture(t)
  const {receipt,task}=start()
  const {messageId,threadId}=receipt
  const setDelivery=value=>db.prepare('UPDATE deliveries SET delivery=? WHERE message_id=?').run(value,messageId)
  const read=()=>life.read(threadId).lifecycle
  const archive=()=>life.checkArchive(coordinator,threadId)
  assert.equal(read(),'working')
  assert.throws(archive,status(409))
  assert.throws(()=>life.set(coordinator,threadId,'blocked','Fixture block.'),status(409))
  store.cli.progress(task,[],true)
  setDelivery('held')
  assert.equal(read(),'waiting_user')
  assert.throws(archive,status(409))
  setDelivery('unknown')
  assert.equal(read(),'blocked')
  assert.throws(archive,status(409))
  dispatch('resolve',{threadId,messageId})
  assert.equal(read(),'idle')
  assert.doesNotThrow(archive)

  const next=dispatch('follow',{threadId,text:'Retry with a synthetic failure.'})
  store.cli.finish(next.receipt.messageId,'failed')
  assert.equal(read(),'blocked')
  assert.doesNotThrow(archive)
  life.set(coordinator,threadId,'waiting_peer','Waiting for a review.')
  assert.throws(archive,status(409))
  life.clear(threadId)
  dispatch('archive',{threadId})
  assert.equal(read(),'archived')
  assert.doesNotThrow(archive)
  assert.throws(()=>life.set(coordinator,threadId,'idle'),status(409))
})

test('a pending peer question protects both participants and ends when the continuation begins',t=>{
  const {coordinator,life,store,dispatch,ready}=fixture(t)
  const source=ready(),peer=ready()
  const {task:origin}=dispatch('follow',{threadId:source,askPeer:peer,text:'Check the edge case.'})
  assert.equal(life.read(source).lifecycle,'working')
  assert.equal(life.read(peer).lifecycle,'idle')
  const exchange={origin,text:'Is zero allowed?'}
  assert.equal(store.cli.queueQuestion(exchange),true)
  for (const id of [source,peer]) {
    assert.equal(life.read(id).lifecycle,'waiting_peer')
    assert.throws(()=>life.set(coordinator,id,'idle'),status(409))
    assert.throws(()=>life.checkArchive(coordinator,id),status(409))
  }
  const question=store.cli.launchQuestion(exchange)
  assert.equal(life.read(peer).lifecycle,'working')
  const continuation=store.cli.relayAnswer(exchange,question,'Yes.')
  assert.equal(continuation.messageId,origin.messageId)
  assert.equal(life.read(source).lifecycle,'working')
  assert.equal(life.read(peer).lifecycle,'idle')
  assert.doesNotThrow(()=>life.checkArchive(coordinator,peer))
  store.cli.finishContinuation(continuation,'The edge case is verified.')
  assert.equal(life.read(source).lifecycle,'idle')
  assert.doesNotThrow(()=>life.checkArchive(coordinator,source))
})

test('Coordinator sees the same status in the roster and web page and can continue a waiting member',t=>{
  const {store,dispatch,coordinator,first,ready}=fixture(t)
  const threadId=ready()
  const member=()=>store.state().projects.find(p=>p.id===first).threads.find(t=>t.id===threadId)
  const original=member().sessionId
  dispatch('state',{threadId,state:'waiting_user',reason:'Confirm this choice.'})
  const listing=store.children(coordinator,true)[0]
  assert.equal(listing.threadId,threadId)
  assert.equal(listing.lifecycle,'waiting_user')
  assert.equal(member().lifecycleReason,'Confirm this choice.')
  assert.equal(listing.execution,'review')
  assert.throws(()=>dispatch('archive',{threadId}),status(409))
  const {task,receipt}=dispatch('follow',{threadId,text:'Proceed with the approved choice.'})
  assert.equal(task.resume,true)
  assert.equal(task.sessionId,original)
  assert.equal(member().lifecycle,'working')
  assert.equal(member().lifecycleReason,undefined)
  store.cli.progress(task,[],true)
  store.cli.finish(receipt.messageId,'answered','Done.')
  assert.equal(member().lifecycle,'idle')
  dispatch('archive',{threadId})
  assert.equal(member().lifecycle,'archived')
  dispatch('restore',{threadId})
  assert.equal(member().lifecycle,'idle')
  assert.equal(member().sessionId,original)
})

test('an answered message with failed workspace checks still needs attention',t=>{
  const {db,store,life,start,dispatch}=fixture(t)
  const {task,receipt:{messageId,threadId}}=start()
  store.cli.progress(task,[],true)
  db.prepare('INSERT INTO run_evidence(message_id,verification) VALUES (?,?)').run(messageId,JSON.stringify({status:'failed'}))
  store.cli.finish(messageId,'answered','Attempted.')
  assert.equal(life.read(threadId).lifecycle,'blocked')
  dispatch('state',{threadId,state:'idle'})
  assert.equal(life.read(threadId).lifecycle,'idle')
})

test('a missing native completion cannot keep a member working after activity pauses or mask a later answer',t=>{
  const {db,store,life,start,dispatch}=fixture(t)
  const {task,receipt:{messageId,threadId}}=start()
  store.cli.progress(task,[],true)
  db.prepare("UPDATE deliveries SET delivery='native' WHERE message_id=?").run(messageId)
  assert.equal(life.read(threadId).lifecycle,'working')
  assert.ok(store.pauseActivity(messageId))
  assert.equal(life.read(threadId).lifecycle,'blocked')
  const next=dispatch('follow',{threadId,text:'Check again.'})
  store.cli.finish(next.receipt.messageId,'answered','Complete.')
  assert.equal(life.read(threadId).lifecycle,'idle')
})
