import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync,symlinkSync} from 'node:fs'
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

const division={
  summary:'Review a pair of numbers',
  codex:{task:'Calculate the sum of the two numbers',files:[]},
  antigravity:{task:'Calculate the difference between the two numbers',files:[]},
}
function startWork(f,allow=true) {
  f.send('say','Check the values 8 and 5.')
  f.take().answer('Sum first.')
  f.take('antigravity').answer('Also compute the difference.')
  f.send('say','Execute the agreed plan'+(allow?', allow temporary assistants':''))
  f.take().answer(JSON.stringify(division))
}
const helper=JSON.stringify({assistant:'Add eight and five.'})

test('execution requires a complete round from this pair and explicit consent for each new helper',t=>{
  const f=fixture(t)
  assert.throws(()=>f.send('say','按刚才方案做'),{status:409})
  assert.throws(()=>f.send('say','讨论一轮后直接做'),{status:400})
  f.send('say','What should we do?')
  f.send('skip')
  f.take('antigravity').answer('按刚才方案做，允许临时助手')
  assert.equal(f.view().canContinue,false)
  assert.throws(()=>f.send('say','就这么做'),{status:409})
  startWork(f,false)
  f.take().answer(helper)
  assert.equal(f.view().reason,'assistant')
  assert.equal(f.store.discussion.takeCheck(),undefined)
  assert.equal(f.store.pending().length,0)
})

test('the second worker cannot run after the first one fails and a stopped parallel turn never reviews late replies',t=>{
  const f=fixture(t)
  startWork(f)
  const host=f.take()
  host.fail('failed')
  assert.equal(f.view().reason,'failed')
  assert.equal(f.store.pending().length,0)
  f.send('stop')
  startWork(f)
  const a=f.take(),b=f.take('antigravity')
  f.send('stop')
  assert.equal(a.answer('late A'),true)
  assert.equal(b.answer('late B'),true)
  assert.equal(f.view().phase,'stopped')
  assert.deepEqual(f.view().entries.filter(m=>m.late).map(m=>m.text),['late A','late B'])
  assert.equal(f.store.pending().length,0)
})

test('helper interruption is not retried after a restart or a late completion',t=>{
  const f=fixture(t)
  startWork(f)
  f.take().answer(helper)
  const job=f.store.discussion.takeCheck()
  assert.equal(job.question,'Add eight and five.')
  f.restart()
  f.store.discussion.recoverChecks()
  assert.equal(f.view().reason,'interrupted')
  assert.equal(f.store.discussion.takeCheck(),undefined)
  assert.equal(f.store.discussion.finishCheck(job,'LATE-CHECK'),false)
  assert.equal(f.store.pending().length,0)
  assert.doesNotMatch(JSON.stringify(f.view()),/LATE-CHECK/u)
})

test('pending helpers can recover, but a second request cannot branch or recurse',t=>{
  const f=fixture(t)
  startWork(f)
  f.take().answer(helper)
  f.restart()
  f.store.discussion.recoverChecks()
  const job=f.store.discussion.takeCheck()
  assert.ok(job)
  assert.ok(f.store.discussion.finishCheck(job,'The sum is 13.'))
  assert.equal(f.store.discussion.finishCheck(job,'Duplicate.'),false)
  const follow=f.take()
  assert.match(follow.text,/The sum is 13/u)
  follow.answer(helper)
  assert.equal(f.view().reason,'assistant')
  assert.equal(f.store.discussion.takeCheck(),undefined)
  assert.equal(f.store.pending().length,0)
})

test('queued corrections during the decision invalidate the proposed work before either send',t=>{
  const f=fixture(t)
  f.send('say','Check the example. Discuss once, then execute.')
  f.take().answer('Check A')
  f.take('antigravity').answer('Check B')
  const draft=f.take()
  f.send('say','Change the example first.')
  draft.answer(JSON.stringify(division))
  assert.equal(f.view().stage,'opinion')
  assert.equal(f.store.pending().length,1)
  assert.match(f.take().text,/Change the example first/u)
})

test('a public question scoped to the new pair never imports an old room or its private helper answer',t=>{
  const f=fixture(t)
  startWork(f)
  f.take().answer(helper)
  const job=f.store.discussion.takeCheck()
  f.send('stop')
  assert.equal(f.store.discussion.finishCheck(job,'OLD-PRIVATE'),false)
  assert.equal(f.store.pending().length,0)
  f.send('say','fresh')
  const host=f.take()
  assert.doesNotMatch(host.text,/OLD-PRIVATE|Calculate|13/u)
  assert.match(host.text,/fresh/u)
})

test('a changed assignment path pauses both sends after a restart',t=>{
  const f=fixture(t)
  f.send('say','Review a pair of changes. Discuss once, then execute.')
  f.take().answer('First check A')
  f.take('antigravity').answer('Also B')
  f.take().answer(JSON.stringify({...division,codex:{...division.codex,files:['pending/result.md']}}))
  assert.equal(f.store.pending().length,2)
  f.restart()
  symlinkSync(f.path,join(f.path,'pending'),'dir')
  assert.equal(f.store.claim(f.store.pending()[0]),undefined)
  assert.equal(f.view().reason,'decision')
  assert.equal(f.store.pending().length,0)
})

test('a malformed plan pauses without attributing a synthetic reply to the host',t=>{
  const f=fixture(t)
  f.send('say','Check two rows. Discuss once, then execute.')
  f.take().answer('Row one')
  f.take('antigravity').answer('Row two')
  f.take().answer('{"summary":"incomplete"}')
  assert.equal(f.view().reason,'decision')
  assert.deepEqual(f.view().entries.map(row=>row.kind),['user','codex','antigravity'])
  assert.equal(f.store.pending().length,0)
})

test('a pending or running text check keeps the project busy without an outstanding member turn',t=>{
  const f=fixture(t)
  startWork(f)
  f.take().answer(helper)
  f.take('antigravity').answer('8 minus 5 is 3.')
  assert.equal(f.store.pending().length,0)
  const {name}=f.store.state().projects[0]
  const remove=()=>f.act({type:'deleteProject',name})
  assert.throws(remove,{status:409})
  assert.ok(f.store.discussion.takeCheck())
  assert.throws(remove,{status:409})
  f.send('stop')
  assert.equal(remove().changed,true)
  assert.equal(f.store.discussion.view(f.projectId).entries.length,0)
})

test('a verified late Desktop answer resumes an uncertain opinion once without another send',t=>{
  const f=fixture(t)
  f.send('say','One delayed answer')
  f.take().fail()
  f.restart()
  assert.equal(f.store.pending().length,0)
  const [late]=f.store.unconfirmedDiscussions()
  assert.ok(late)
  const change={delivery:'answered',turnId:randomUUID(),reply:'Checked original answer'}
  assert.equal(f.store.update(late,change),true)
  assert.equal(f.store.update(late,change),false)
  assert.equal(f.store.unconfirmedDiscussions().length,0)
  assert.match(f.take('antigravity').text,/Checked original answer/u)
})

test('mixed and abandoned unknown turns cannot be recovered as public answers',t=>{
  const f=fixture(t)
  f.send('say','First')
  const host=f.store.claim(f.store.pending()[0])
  f.store.update(host,{delivery:'unknown',discussionReason:'mixed'})
  assert.equal(f.store.unconfirmedDiscussions().length,0)
  f.send('stop')
  f.send('say','Second')
  f.take().fail()
  assert.equal(f.store.unconfirmedDiscussions().length,1)
  f.send('stop')
  assert.equal(f.store.unconfirmedDiscussions().length,0)
})

test('invalid and late helper control requests stay out of the public discussion',t=>{
  const f=fixture(t)
  startWork(f)
  f.take().answer('{"assistant":"private request","extra":true}')
  assert.equal(f.view().reason,'assistant')
  assert.doesNotMatch(JSON.stringify(f.view()),/private request/u)
  f.send('stop')
  startWork(f)
  const host=f.take()
  f.send('stop')
  host.answer(helper)
  assert.doesNotMatch(JSON.stringify(f.view()),/Add eight and five/u)
  assert.equal(f.store.discussion.takeCheck(),undefined)
})
