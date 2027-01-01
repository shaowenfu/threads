import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {openDiscussionFixture} from './fixtures/discussion.mjs'

async function open(t) {
  const fixture = await openDiscussionFixture()
  t.after(() => fixture.close())
  return fixture
}

function entries(project,kind) {
  return (project.discussion?.entries ?? []).filter(entry => entry.kind === kind)
}

async function send(fixture,op,fields={}) {
  const result = await fixture.discussion(op,fields)
  assert.equal(result.status,200,result.body.error)
  return result.body
}

function saw(fixture,provider,count) {
  const submitted = provider === 'Codex' ? fixture.codexSends : fixture.gravitySends
  return fixture.until(`Expected ${count} submissions to ${provider}`,() => submitted.length === count)
}

async function settled(fixture,round) {
  return fixture.until(`Round ${round} never settled`,project => project.discussion?.round === round &&
    project.discussion.canContinue && entries(project,'antigravity').some(row => row.round === round))
}

test('discussion sends one question to two original sessions and continues without inventing a user turn', {timeout:40000}, async t => {
  const f = await open(t)
  const question = 'How should these two synthetic operations be ordered?'
  const firstReply = 'Check the invariant first.\n\n**Proposed order:** A, then B.'
  const secondReply = 'Agree on A.\n\nAdd a separate verification step for B.'
  f.privateCodex('PRIVATE-QUESTION', 'PRIVATE-ANSWER')
  await send(f,'say',{text:question})
  await saw(f,'Codex',1)
  const firstCodex = f.codexSends[0]
  assert.equal(firstCodex.sessionId,f.ownerId)
  assert.ok(firstCodex.text.includes(question))
  f.answerCodex(firstReply,{commentary:'PRIVATE-PROGRESS',tool:'PRIVATE-COMMAND'})
  await saw(f,'Antigravity',1)
  const firstGravity = f.gravitySends[0]
  assert.equal(firstGravity.sessionId,f.sessionId)
  assert.ok(firstGravity.text.includes(question))
  assert.ok(firstGravity.text.includes(firstReply))
  assert.doesNotMatch(firstGravity.text,/PRIVATE-/u)
  await f.answerGravity(secondReply,{tool:'PRIVATE-AG-TOOL'})
  const first = await settled(f,1)
  assert.deepEqual(entries(first,'user').map(row => row.text),[question])
  assert.deepEqual(entries(first,'codex').map(row => row.text),[firstReply])
  assert.deepEqual(entries(first,'antigravity').map(row => row.text),[secondReply])
  assert.doesNotMatch(JSON.stringify(first.discussion.entries),/PRIVATE-/u)
  assert.deepEqual([f.codexSends.length,f.gravitySends.length],[1,1])

  await send(f,'continue')
  await saw(f,'Codex',2)
  const secondCodex = f.codexSends[1]
  assert.ok(secondCodex.text.includes(secondReply))
  assert.doesNotMatch(secondCodex.text,/PRIVATE-/u)
  f.answerCodex('A verification checkpoint makes the plan complete.')
  await saw(f,'Antigravity',2)
  assert.ok(f.gravitySends[1].text.includes('A verification checkpoint makes the plan complete.'))
  await f.answerGravity('The checkpoint can be recorded as its own result.')
  const second = await settled(f,2)
  assert.deepEqual(entries(second,'user').map(row => row.text),[question])
  assert.deepEqual(entries(second,'codex').map(row => row.round),[1,2])
  assert.deepEqual(entries(second,'antigravity').map(row => row.round),[1,2])
  assert.ok(!second.messages.some(message => f.codexSends.some(request => message.text === request.text)),
    'Discussion submissions must not appear as ordinary user messages')
  assert.ok(!second.messages.some(message => message.text === firstReply && message.source === 'desktop'),
    'Discussion replies must not be mirrored as unrelated Desktop turns')
  // Let reconciliation run after the second answer. It must await a user action.
  await wait(3300)
  assert.deepEqual([f.codexSends.length,f.gravitySends.length],[2,2])
  assert.ok(!f.requests.some(({method}) => ['turn/start','turn/steer','thread/start','thread/resume'].includes(method)))
})

test('discussion compare-and-swap accepts one concurrent action and replays its receipt', {timeout:15000}, async t => {
  const f = await open(t)
  const version = (await f.project()).discussion?.version ?? 0
  const left = {version,requestId:randomUUID(),text:'first contender'}
  const right = {version,requestId:randomUUID(),text:'second contender'}
  const results = await Promise.all([f.discussion('say',left),f.discussion('say',right)])
  assert.deepEqual(results.map(result => result.status).sort(),[200,409])
  const winner = results.findIndex(result => result.status === 200)
  const fields = [left,right][winner]
  assert.deepEqual(await f.discussion('say',fields),results[winner])
  await saw(f,'Codex',1)
  assert.deepEqual(entries(await f.project(),'user').map(row => row.text),[fields.text])
  assert.equal(f.codexSends.length,1)
  assert.equal(f.gravitySends.length,0)
})

test('an unrelated native message mixed into the Codex turn pauses the discussion', {timeout:18000}, async t => {
  const f = await open(t)
  await send(f,'say',{text:'Keep this discussion scoped'})
  await saw(f,'Codex',1)
  f.answerCodex('This answer may depend on the unrelated message',{steer:'PRIVATE-NATIVE-STEER'})
  const state = await f.until('a mixed Codex turn never paused',project => project.discussion?.phase === 'paused')
  assert.equal(entries(state,'codex').length,0)
  assert.doesNotMatch(JSON.stringify(state.discussion.entries),/PRIVATE-NATIVE-STEER|This answer may depend/u)
  assert.equal(f.gravitySends.length,0)
})

test('discussion resumes the second delivery after a sidecar disconnect and workbench restart without resending the first', {timeout:35000}, async t => {
  const f = await open(t)
  await send(f,'say',{text:'Retain the turn across restart'})
  await saw(f,'Codex',1)
  await f.disconnectGravity()
  f.answerCodex('The first answer must be durable.')
  const disconnected = await f.until('first answer did not persist while sidecar was offline',project => entries(project,'codex').length === 1)
  assert.equal(disconnected.discussion.phase,'waiting')
  assert.deepEqual([f.codexSends.length,f.gravitySends.length],[1,0])
  await f.restart()
  assert.equal(entries(await f.project(),'codex')[0].text,'The first answer must be durable.')
  await f.connectGravity()
  await saw(f,'Antigravity',1)
  assert.ok(f.gravitySends[0].text.includes('The first answer must be durable.'))
  await f.answerGravity('The second answer was delivered after reconnect.')
  const state = await settled(f,1)
  assert.equal(entries(state,'codex').length,1)
  assert.equal(entries(state,'antigravity').length,1)
  assert.deepEqual([f.codexSends.length,f.gravitySends.length],[1,1])
})

test('Antigravity Stop rejects independent and merged native private inputs', {timeout:22000}, async t => {
  const f = await open(t)
  await send(f,'say',{text:'Keep the Antigravity turn scoped'})
  await saw(f,'Codex',1)
  f.answerCodex('Send this public answer to the member.')
  await saw(f,'Antigravity',1)
  await f.answerGravity('PRIVATE-INDEPENDENT-REPLY',{steer:'PRIVATE-INDEPENDENT-INPUT'})
  assert.equal(entries(await f.project(),'antigravity').length,0)
  await f.answerGravity('PRIVATE-MERGED-REPLY',{merged:'PRIVATE-MERGED-INPUT'})
  await wait(3300)
  const state = await f.project()
  assert.equal(state.discussion.phase,'paused')
  assert.equal(state.discussion.reason,'mixed')
  assert.equal(entries(state,'antigravity').length,0)
  assert.doesNotMatch(JSON.stringify(state.discussion.entries),/PRIVATE-(?:MERGED|INDEPENDENT)-/u)
  assert.deepEqual([f.codexSends.length,f.gravitySends.length],[1,1])
})

test('a late reply after stop is retained without advancing the discussion', {timeout:22000}, async t => {
  const f = await open(t)
  await send(f,'say',{text:'Stop before the second reply'})
  await saw(f,'Codex',1)
  f.answerCodex('First public response.')
  await saw(f,'Antigravity',1)
  await send(f,'stop')
  const lateText = 'Second response returned after the stop.'
  await f.answerGravity(lateText)
  const state = await f.until('a late Antigravity response was not recorded',project =>
    entries(project,'antigravity').some(row => row.late === true && row.text === lateText))
  assert.equal(state.discussion.phase,'stopped')
  assert.equal(state.discussion.canContinue,false)
  assert.deepEqual([f.codexSends.length,f.gravitySends.length],[1,1])
})

test('a queued question wakes the original unloaded host once and remains separate from private history', {timeout:22000},async t=>{
  const f=await openDiscussionFixture({unloaded:true})
  t.after(()=>f.close())
  f.privateCodex('PRIVATE-PREVIOUS-QUESTION','PRIVATE-PREVIOUS-ANSWER')
  await send(f,'say',{text:'New public question'})
  await saw(f,'Codex',1)
  await f.until('The approved original thread was not loaded',()=>f.requests.some(r=>r.method==='thread/resume'))
  f.answerCodex('New public reply')
  await saw(f,'Antigravity',1)
  assert.doesNotMatch(f.gravitySends[0].text,/PRIVATE-PREVIOUS/u)
  await f.answerGravity('Only one public follow-up')
  await settled(f,1)
  assert.deepEqual(f.counts(),{codex:1,antigravity:1})
  assert.deepEqual(f.requests.filter(r=>r.method==='thread/resume').map(r=>r.params),[
    {threadId:f.ownerId,excludeTurns:true},
  ])
})
