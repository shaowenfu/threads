import assert from 'node:assert/strict'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {openDiscussionFixture} from './fixtures/discussion.mjs'

const publicQuestion = '怎样独立检查两条示例的数字？'
const publicCodex = '第一条示例用一次加法核对。'
const publicGravity = '第二条示例单独验证乘法。'
const firstQuestion = 'What is 17 plus 26?'
const secondQuestion = 'What is 9 times 7?'
const decision = {
  summary:'分别核对两条示例',
  codex:{task:'核对第一条示例中的加法',files:[]},
  antigravity:{task:'核对第二条示例中的乘法',files:[]},
}

async function send(f,text) {
  const result = await f.discussion('say',{text})
  assert.equal(result.status,200,result.body.error)
}

async function openWork(t) {
  const f = await openDiscussionFixture({assistants:true})
  t.after(() => f.close())
  await send(f,publicQuestion)
  await f.until('Codex never received the original question',() => f.codexSends.length===1)
  f.answerCodex(publicCodex)
  await f.until('Antigravity never received the original question',() => f.gravitySends.length===1)
  await f.answerGravity(publicGravity)
  await f.until('The discussion did not finish',p => p.discussion?.canContinue)
  await send(f,'按刚才方案做，允许临时助手')
  await f.until('Codex did not receive the decision request',p => p.discussion?.stage==='decision' && f.codexSends.length===2)
  f.answerCodex(JSON.stringify(decision))
  await f.until('Both work requests were not sent',p =>
    p.discussion?.stage==='work' && f.codexSends.length===3 && f.gravitySends.length===2)
  assert.match(f.codexSends[2].text,/"assistant"/u)
  assert.match(f.gravitySends[1].text,/"assistant"/u)
  assert.equal(f.assistantSends.length,0)
  return f
}

function request(question) {
  return JSON.stringify({assistant:question})
}

function profile(f,run,question) {
  assert.equal(run.question,question)
  assert.deepEqual(run.input,[{type:'text',text:question,text_elements:[]}])
  const start = f.assistantStarts.find(item => item.threadId===run.threadId)
  assert.ok(start)
  const {cwd,params} = start
  assert.equal(run.cwd,cwd)
  assert.notEqual(cwd,f.cwd)
  assert.notEqual(run.threadId,f.ownerId)
  assert.equal(params.ephemeral,true)
  assert.equal(params.approvalPolicy,'never')
  assert.equal(params.disableImplicitProjectTrust,true)
  assert.equal(params.dynamicTools,undefined)
  assert.deepEqual(params.config.permissions[params.permissions],{filesystem:{[cwd]:'read'},network:{enabled:false}})
  for (const key of ['hooks','plugins','multi_agent','multi_agent_v2','apps','shell_tool','unified_exec','js_repl','code_mode']) {
    assert.equal(params.config.features[key],false,key)
  }
  assert.equal(params.config.web_search,'disabled')
  assert.ok(f.requests.some(({method,params}) => method==='mcpServerStatus/list' && params.threadId===run.threadId))
}

async function continueMembers(f) {
  const state = await f.until('Both original members did not receive an assist follow-up',() =>
    f.codexSends.length===4 && f.gravitySends.length===3)
  return {state,codex:f.codexSends[3],antigravity:f.gravitySends[2]}
}

test('opted-in temporary helpers run simultaneously and supply private answers only to their requesters', {timeout:50000}, async t => {
  const f = await openWork(t)
  f.answerCodex(request(firstQuestion))
  await f.answerGravity(request(secondQuestion))
  await f.until('Two independent helpers were not started',() => f.assistantSends.length===2)
  const first = f.assistantSends.findIndex(row => row.question===firstQuestion)
  const second = f.assistantSends.findIndex(row => row.question===secondQuestion)
  assert.ok(first>=0 && second>=0)
  profile(f,f.assistantSends[first],firstQuestion)
  profile(f,f.assistantSends[second],secondQuestion)
  assert.notEqual(f.assistantSends[first].threadId,f.assistantSends[second].threadId)
  assert.notEqual(f.assistantSends[first].cwd,f.assistantSends[second].cwd)
  assert.ok(f.assistantSends.every(row => row.status==='inProgress'))

  const firstRaw = 'PRIVATE-HELPER-ALPHA: 43'
  const secondRaw = 'PRIVATE-HELPER-BETA: 63'
  f.answerAssistant(secondRaw,{index:second})
  f.answerAssistant(firstRaw,{index:first})
  const resumed = await continueMembers(f)
  assert.equal(resumed.codex.sessionId,f.ownerId)
  assert.equal(resumed.antigravity.sessionId,f.sessionId)
  assert.ok(resumed.codex.text.includes(firstRaw))
  assert.ok(!resumed.codex.text.includes(secondRaw))
  assert.ok(resumed.antigravity.text.includes(secondRaw))
  assert.ok(!resumed.antigravity.text.includes(firstRaw))
  assert.doesNotMatch(JSON.stringify(resumed.state.discussion.entries),/PRIVATE-HELPER-/u)

  f.answerCodex('已在原会话独立核对加法。')
  await f.answerGravity('已在原会话独立核对乘法。')
  await f.until('Antigravity did not receive the check',p =>
    p.discussion?.stage==='check' && f.gravitySends.length===4)
  assert.doesNotMatch(f.gravitySends[3].text,/PRIVATE-HELPER-/u)
  await f.answerGravity('两项核对已完成，结果可复算。')
  await f.until('Codex did not receive the summary',p => p.discussion?.stage==='summary' && f.codexSends.length===5)
  assert.doesNotMatch(f.codexSends[4].text,/PRIVATE-HELPER-/u)
  const summary = '两条示例分别完成了独立核对。'
  f.answerCodex(summary)
  const result = await f.until('The assisted workflow did not finish after the summary',p =>
    p.discussion?.phase==='ready' && p.discussion.entries.some(row => row.stage==='summary' && row.text===summary))
  assert.equal(result.discussion.canContinue,false)
  assert.doesNotMatch(JSON.stringify(result.discussion.entries),/PRIVATE-HELPER-/u)
  assert.doesNotMatch(JSON.stringify(result.messages),/PRIVATE-HELPER-/u)
  await wait(3300)
  assert.deepEqual(f.counts(),{codex:5,antigravity:4})
  assert.equal(f.assistantSends.length,2)
})

test('the same question from both members uses one temporary helper result', {timeout:33000}, async t => {
  const f = await openWork(t)
  f.answerCodex(request(firstQuestion))
  await f.until('The first helper never started',() => f.assistantSends.length===1)
  await f.answerGravity(request(firstQuestion))
  await wait(300)
  assert.equal(f.assistantStarts.length,1)
  assert.equal(f.assistantSends.length,1)
  const raw = 'PRIVATE-HELPER-SHARED: 43'
  f.answerAssistant(raw)
  const resumed = await continueMembers(f)
  assert.ok(resumed.codex.text.includes(raw))
  assert.ok(resumed.antigravity.text.includes(raw))
  assert.doesNotMatch(JSON.stringify(resumed.state.discussion.entries),/PRIVATE-HELPER-/u)
  assert.equal(f.assistantStarts.length,1)
  assert.equal(f.assistantSends.length,1)
})

test('a rejected helper returns a private failure notice and does not retry', {timeout:33000}, async t => {
  const f = await openWork(t)
  f.answerCodex(request(firstQuestion))
  await f.until('The helper never started',() => f.assistantSends.length===1)
  f.rejectAssistant()
  await f.until('The requesting original session did not receive the notice',() => f.codexSends.length===4)
  const privateNotice = f.codexSends[3]
  assert.equal(privateNotice.sessionId,f.ownerId)
  assert.match(privateNotice.text,/失败|不可用|自行核对/u)
  assert.equal(f.gravitySends.length,2)
  await wait(3300)
  assert.equal(f.assistantStarts.length,1)
  assert.equal(f.assistantSends.length,1)
  assert.equal(f.gravitySends.length,2)
})
