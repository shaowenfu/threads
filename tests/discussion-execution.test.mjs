import assert from 'node:assert/strict'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {openDiscussionFixture} from './fixtures/discussion.mjs'

const question = '怎样改进会话列表的空状态和说明？'
const autoQuestion = '改进会话列表的空状态和说明。讨论一轮后直接做'
const codexOpinion = '保留现有列表。只调整空状态提示。'
const gravityOpinion = '可以独立核对使用示例，确认说明与空状态一致。'
const confirmation = '按刚才方案做'
const plan = {
  summary:'改善会话列表的空状态和使用说明',
  codex:{task:'补充会话列表的空状态提示',files:['src/labels.mjs']},
  antigravity:{task:'检查和更新会话列表的使用示例',files:['docs/examples.md']},
}

async function open(t) {
  const fixture = await openDiscussionFixture()
  t.after(() => fixture.close())
  return fixture
}

async function action(fixture,op,fields={}) {
  const result = await fixture.discussion(op,fields)
  assert.equal(result.status,200,result.body.error)
}

function submitted(fixture,provider,count) {
  const sends = provider==='Codex' ? fixture.codexSends : fixture.gravitySends
  return fixture.until(`Expected ${count} ${provider} submissions`,() => sends.length===count)
}

function entry(project,kind,stage,text) {
  return project.discussion?.entries.some(row => row.kind===kind && row.stage===stage && row.text===text)
}

async function opinions(fixture,text=question) {
  await action(fixture,'say',{text})
  await submitted(fixture,'Codex',1)
  assert.ok(fixture.codexSends[0].text.includes(text))
  fixture.answerCodex(codexOpinion)
  await submitted(fixture,'Antigravity',1)
  assert.ok(fixture.gravitySends[0].text.includes(codexOpinion))
  await fixture.answerGravity(gravityOpinion)
}

async function decision(fixture) {
  const state = await submitted(fixture,'Codex',2)
  assert.equal(state.discussion.stage,'decision')
  const request = fixture.codexSends[1]
  assert.equal(request.sessionId,fixture.ownerId)
  assert.match(request.text,/"summary"[\s\S]*"codex"[\s\S]*"antigravity"/u)
  assert.ok(request.text.includes(gravityOpinion))
  assert.ok(!request.text.includes(codexOpinion),'The decision must not replay Codex’s own earlier opinion')
  assert.deepEqual(fixture.counts(),{codex:2,antigravity:1})
  return request
}

test('explicit execution sends independent work to both members, checks it, and summarizes once', {timeout:45000}, async t => {
  const f = await open(t)
  await opinions(f)
  await f.until('Opinion round never finished',p => p.discussion?.phase==='ready' && p.discussion.canContinue)
  await action(f,'say',{text:confirmation})
  const request = await decision(f)
  assert.ok(request.text.includes(confirmation))
  assert.ok(!request.text.includes(question),'The decision must not replay the question Codex already received')
  f.answerCodex(JSON.stringify(plan))

  await f.until('Decision did not dispatch work to both original sessions',p =>
    p.discussion?.stage==='work' && f.codexSends.length===3 && f.gravitySends.length===2)
  const codexWork = f.codexSends[2]
  const gravityWork = f.gravitySends[1]
  assert.equal(codexWork.sessionId,f.ownerId)
  assert.equal(gravityWork.sessionId,f.sessionId)
  for (const [prompt,own,peer] of [
    [codexWork.text,plan.codex,plan.antigravity],
    [gravityWork.text,plan.antigravity,plan.codex],
  ]) {
    assert.ok(prompt.includes(plan.summary))
    assert.ok(prompt.includes(own.task))
    assert.ok(prompt.includes(own.files[0]))
    assert.ok(prompt.includes(peer.files[0]))
    assert.doesNotMatch(prompt,/"assistant"/u)
  }

  const codexReport = '已更新空状态文案，边界检查通过。'
  const gravityReport = '已更新两处示例，空列表说明与界面一致。'
  await f.answerGravity(gravityReport)
  await f.until('Antigravity work report was not published',p => entry(p,'antigravity','work',gravityReport))
  assert.deepEqual(f.counts(),{codex:3,antigravity:2},'Checking must wait for both members')
  f.answerCodex(codexReport,{commentary:'PRIVATE-WORK-PROGRESS'})
  await f.until('Antigravity did not receive the check',p => p.discussion?.stage==='check' && f.gravitySends.length===3)
  const check = f.gravitySends[2]
  assert.ok(check.text.includes(codexReport))
  assert.doesNotMatch(check.text,/PRIVATE-WORK-PROGRESS/u)
  assert.equal(f.codexSends.length,3)

  const checkReport = '复核两份报告后确认说明一致，仍建议人工检查图标。'
  await f.answerGravity(checkReport)
  await f.until('Codex did not receive the summary step',p => p.discussion?.stage==='summary' && f.codexSends.length===4)
  assert.ok(f.codexSends[3].text.includes(checkReport))
  assert.ok(f.codexSends[3].text.includes(gravityReport))
  assert.doesNotMatch(f.codexSends[3].text,/PRIVATE-WORK-PROGRESS/u)
  const summary = '空状态和说明已更新。人工核对图标仍待完成。'
  f.answerCodex(summary)
  const result = await f.until('Summary did not complete execution',p =>
    p.discussion?.phase==='ready' && entry(p,'codex','summary',summary))
  assert.equal(result.discussion.canContinue,false)
  assert.deepEqual(result.discussion.entries.filter(row => row.kind==='user').map(row => row.text),[question,confirmation])
  assert.ok(entry(result,'antigravity','check',checkReport))
  await wait(3300)
  assert.deepEqual(f.counts(),{codex:4,antigravity:3})
})

test('an explicit discuss-once instruction starts a decision after the two opinions', {timeout:20000}, async t => {
  const f = await open(t)
  await opinions(f,autoQuestion)
  await decision(f)
  const state = await f.project()
  assert.deepEqual(state.discussion.entries.filter(row => row.kind==='user').map(row => row.text),[autoQuestion])
  assert.equal(state.discussion.canContinue,false)
})

test('a supplemental message cancels automatic execution and starts another discussion round', {timeout:40000}, async t => {
  const f = await open(t)
  await action(f,'say',{text:autoQuestion})
  await submitted(f,'Codex',1)
  f.answerCodex(codexOpinion)
  await submitted(f,'Antigravity',1)
  const supplement = '也把当前目录提示纳入讨论。'
  await action(f,'say',{text:supplement})
  await f.answerGravity(gravityOpinion)

  const next = await submitted(f,'Codex',2)
  assert.equal(next.discussion.stage,'opinion')
  assert.ok(f.codexSends[1].text.includes(supplement))
  f.answerCodex('目录提示适合与当前名称并列显示。')
  await submitted(f,'Antigravity',2)
  const lastOpinion = '同意，仅在目录确认后显示。'
  await f.answerGravity(lastOpinion)
  await f.until('Supplemental discussion did not settle',p => p.discussion?.phase==='ready' &&
    entry(p,'antigravity','opinion',lastOpinion))
  await wait(3300)
  assert.deepEqual(f.counts(),{codex:2,antigravity:2})
})

test('skipping a participant cancels automatic execution', {timeout:20000}, async t => {
  const f = await open(t)
  await action(f,'say',{text:autoQuestion})
  await submitted(f,'Codex',1)
  await action(f,'skip')
  await submitted(f,'Antigravity',1)
  const retained = '已收到跳过 Codex 后的讨论问题。'
  await f.answerGravity(retained)
  f.answerCodex('被跳过后到达的意见。')
  await f.until('Skipped opinion round did not settle',p => p.discussion?.phase==='ready' &&
    entry(p,'antigravity','opinion',retained))
  await wait(3300)
  assert.deepEqual(f.counts(),{codex:1,antigravity:1})
})

test('a decision that assigns the same work twice pauses before any work is sent', {timeout:24000}, async t => {
  const f = await open(t)
  await opinions(f)
  await f.until('Opinion round never finished',p => p.discussion?.canContinue)
  await action(f,'say',{text:confirmation})
  await decision(f)
  f.answerCodex(JSON.stringify({...plan,antigravity:{...plan.codex}}))
  const result = await f.until('Invalid decision did not pause execution',p => p.discussion?.phase==='paused')
  assert.equal(result.discussion.reason,'decision')
  assert.equal(result.discussion.canContinue,false)
  assert.deepEqual(f.counts(),{codex:2,antigravity:1})
})
