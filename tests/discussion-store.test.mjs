import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'threads-discussion-store-'))
  const path=join(home,'sample')
  mkdirSync(path)
  let store=openWorkbench(home,path)
  t.after(()=>{store.close();rmSync(home,{recursive:true,force:true})})
  const projectId=store.state().projects[0].id
  const ownerId=randomUUID(),sessionId=randomUUID()
  const act=(fields,check)=>store.action(readRequest({projectId,requestId:randomUUID(),...fields}),check)
  const bind=id=>act({type:'bindCoordinator',sessionId:id},{path,session:{id,name:'Coordinator'}})
  bind(ownerId)
  const session={id:sessionId,name:'Member'}
  const {id:threadId}=act({type:'inviteMember',provider:'antigravity',sessionId},
    {path,session,antigravity:{...session,status:'idle',projectId:randomUUID(),cwd:path}})
  const view=()=>store.discussion.view(projectId)
  const send=(op,text,fields={})=>act({type:'discussion',version:view().version,op,ownerId,threadId,sessionId,text,...fields})
  function take(speaker='codex') {
    const next=store.pending().find(d=>d.sessionId===(speaker==='codex'?ownerId:sessionId) && d.delivery==='scheduled')
    assert.ok(next,'missing '+speaker)
    const claimed=store.claim(next)
    assert.ok(claimed,'unable to claim '+speaker)
    return {text:store.outgoing(next.messageId),id:claimed.messageId,
      answer:reply=>store.update(claimed,{delivery:'answered',reply}),
      fail:(delivery='unknown')=>store.update(claimed,{delivery})}
  }
  const restart=()=>{store.close();store=openWorkbench(home,path)}
  return {projectId,path,ownerId,threadId,sessionId,act,send,bind,view,take,restart,get store(){return store}}
}

test('public notes keep their exact text and their order while a round is in flight',t=>{
  const f=fixture(t)
  f.send('say','  original line  \n')
  const host=f.take()
  assert.ok(host.text.endsWith('  original line  \n'))
  f.send('say','addendum A')
  f.send('say','addendum B')
  assert.equal(f.view().queued,2)
  assert.ok(host.answer('Answer 1'))
  assert.equal(host.answer('duplicate'),false)
  const member=f.take('antigravity')
  assert.doesNotMatch(member.text,/addendum|duplicate/u)
  assert.ok(member.answer('Counterpoint 1'))
  assert.equal(f.view().round,2)
  assert.equal(f.view().queued,0)
  const next=f.take()
  assert.match(next.text,/Counterpoint 1[\s\S]*addendum A[\s\S]*addendum B/u)
  assert.doesNotMatch(next.text,/original line|Answer 1/u)
  next.answer('Answer 2')
  f.take('antigravity').answer('Counterpoint 2')
  assert.deepEqual(f.view().entries.map(row=>row.kind),['user','codex','antigravity','user','user','codex','antigravity'])
  assert.equal(f.store.pending().length,0)
  assert.equal(f.store.state().projects[0].messages.some(m=>m.text.includes('original line')),false)
})

test('stop cancels unsent steps, withholds the abandoned round and resumes only retained notes',t=>{
  const f=fixture(t)
  f.send('say','not for recipient')
  f.take().answer('private after stop')
  const scheduled=f.store.pending()[0]
  assert.throws(()=>f.act({type:'cancelCoordinator',messageId:scheduled.messageId}),{status:409})
  f.send('say','kept on explicit resume')
  f.send('stop')
  assert.equal(f.store.pending().length,0)
  assert.equal(f.store.claim(scheduled),undefined)
  f.restart()
  assert.equal(f.view().phase,'stopped')
  f.send('resume')
  const host=f.take()
  assert.match(host.text,/kept on explicit resume/u)
  host.answer('New response')
  const member=f.take('antigravity')
  assert.doesNotMatch(member.text,/not for recipient|private after stop/u)
  assert.match(member.text,/kept on explicit resume/u)
  member.answer('retained')
  assert.equal(f.view().canContinue,true)
})

test('abandoned supplements remain visible but cannot be silently combined with a fresh question',t=>{
  const f=fixture(t)
  f.send('say','discarded original')
  f.send('say','discarded supplement')
  f.send('stop')
  f.send('say','new thread of discussion')
  assert.equal(f.view().entries.find(row=>row.text==='discarded supplement').unsent,true)
  assert.doesNotMatch(f.take().text,/discarded/u)
})

test('a skipped or unconfirmed turn only advances by an explicit action',t=>{
  const f=fixture(t)
  f.send('say','ticket A')
  const host=f.take()
  f.send('skip')
  assert.ok(host.answer('delayed response'))
  const member=f.take('antigravity')
  assert.doesNotMatch(member.text,/delayed response/u)
  assert.equal(f.view().entries.at(-1).late,true)
  member.fail()
  f.restart()
  assert.equal(f.view().reason,'unknown')
  assert.equal(f.view().canSkip,true)
  assert.equal(f.store.pending().length,0)
  f.send('skip')
  assert.equal(f.view().canContinue,false)
  assert.throws(()=>f.send('continue'),{status:409})
})

test('the original desktop identity is rechecked across removal, stale controls and new sessions',t=>{
  const f=fixture(t)
  assert.throws(()=>f.send('say','forged',{sessionId:randomUUID()}),{status:409})
  f.send('say','previous identity')
  f.take().answer('previous answer')
  const old=f.store.pending()[0]
  const version=f.view().version
  const newOwner=randomUUID()
  f.bind(newOwner)
  assert.equal(f.view().reason,'changed')
  assert.throws(()=>f.send('skip',undefined,{version}),{status:409})
  assert.equal(f.store.claim(old),undefined)
  f.send('say','new owner',{ownerId:newOwner})
  const active=f.store.pending()[0]
  assert.equal(active.sessionId,newOwner)
  assert.doesNotMatch(f.store.outgoing(active.messageId),/previous/u)
  f.act({type:'bindThread',provider:'antigravity',threadId:f.threadId,sessionId:null})
  assert.equal(f.view().phase,'stopped')
  assert.equal(f.store.pending().length,0)
  assert.throws(()=>f.send('say','stale',{ownerId:newOwner}),{status:409})
})

test('a prompt exceeding the public context budget pauses in full and can be stopped',t=>{
  const f=fixture(t)
  const text='x'.repeat(31999)
  f.send('say',text)
  assert.equal(f.view().reason,'limit')
  assert.equal(f.view().entries[0].text,text)
  assert.equal(f.store.pending().length,0)
  f.send('stop')
  f.send('say','short')
  assert.ok(f.take().text.length<1000)
  assert.throws(()=>f.send('say','x'.repeat(32001)),{status:400})
  assert.throws(()=>f.send('say','   '),{status:400})
  assert.throws(()=>f.send('say','extra',{pictures:[]}),{status:400})
  assert.throws(()=>f.send('continue','fabricated user'),{status:400})
})
