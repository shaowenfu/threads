import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {AgyFailure, executeAgy} from '../packages/adapters/src/agy-run.ts'

const nativeId = '1e6b7884-25a2-4211-87ae-31bed306e28a'
const foreignId = 'cd39977b-e6e8-43c2-93cd-37eb04216fac'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'threads-agy-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const executable = join(dir, 'agy')
  writeFileSync(executable, `#!${process.execPath}
const args = process.argv.slice(2)
const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null
const conversation = value('--conversation')
const id = ${JSON.stringify(nativeId)}
const foreign = ${JSON.stringify(foreignId)}
const init = (conversation_id = id, mode = 'strict') => emit({event:'init', conversation_id,init:{permission_mode:mode}})
const step = (step_type, fields = {}, conversation_id = id) => emit({event:'step_update',step_update:{conversation_id,step_index:1,state:'DONE',step_type,...fields}})
const result = (fields = {}) => emit({event:'result',result:{conversation_id:id,status:'SUCCESS',response:'Verified answer',...fields}})
const emit = (row) => console.log(JSON.stringify(row))
let input = ''
process.stdin.setEncoding('utf8').on('data', part => input += part).on('end', () => {
  const message = JSON.parse(input)
  const prompt = message.message.content
  if (message.event !== 'user' || input.split('\\n').length !== 2 || args.includes(prompt)) process.exit(51)
  if (['-p','--print','--continue','-c','--dangerously-skip-permissions'].some(flag => args.includes(flag))) process.exit(52)
  if (value('--input-format') !== 'stream-json' || value('--output-format') !== 'stream-json') process.exit(53)
  if (value('--mode') !== 'plan' || !['--sandbox','--disable-slash-commands','--no-server'].every(flag => args.includes(flag))) process.exit(54)
  const settings = JSON.parse(value('--settings'))
  if (settings.toolPermission !== 'strict' || !['command(*)','write_file(*)','mcp(*)'].every(rule => settings.permissions.deny.includes(rule))) process.exit(55)
  if (['CODEX_THREAD_ID','CLAUDE_CODE_SESSION_ID','THREADS_HOME','ANTIGRAVITY_CONVERSATION_ID','GEMINI_API_KEY','AMBIENT_API_KEY'].some(key => process.env[key])) process.exit(56)
  if (prompt === 'auth') {
    console.error('Error: not signed in; run agy login. INTERNAL_DIAGNOSTIC')
    process.exitCode = 1
    return
  }
  if (prompt === 'auth-before-init') {
    result({conversation_id:'',status:'ERROR',response:'',error:'authentication failed or timed out'})
    process.exitCode = 1
    return
  }
  if (prompt === 'raw') {
    console.error('INTERNAL_DIAGNOSTIC')
    process.exitCode = 1
    return
  }
  if (prompt === 'resume' && (conversation !== id || value('--model') !== 'gemini-4-neon' || value('--effort') !== 'high')) process.exit(57)
  if (prompt !== 'resume' && (value('--model') || value('--effort'))) process.exit(58)
  if (prompt.startsWith(' fresh') && conversation) process.exit(59)
  if (prompt === 'no-init') { result(); return }
  if (prompt === 'init-without-id') { emit({event:'init',init:{permission_mode:'strict'}}); result(); return }
  if (prompt === 'wrong-resume') { init(foreign); step('agent_response',{text_delta:'FOREIGN_TEXT'},foreign); return }
  init(id, prompt === 'unsafe' ? 'always-proceed' : 'strict')
  if (prompt === 'unsafe') { result(); return }
  if (prompt === 'abort') { setInterval(() => {}, 1000); return }
  if (prompt === 'reject') {
    result({status:'ERROR',response:'INTERNAL_RESPONSE',error:'INTERNAL_DIAGNOSTIC'})
    process.exitCode = 1
    return
  }
  if (prompt === 'configuration') {
    result({status:'ERROR',response:'',error:'invalid model INTERNAL_DIAGNOSTIC'})
    return
  }
  step('thinking',{text_delta:'INTERNAL_THINKING'})
  step('tool',{step_index:2,tool_info:{name:'run_command',parameters:{CommandLine:'INTERNAL_COMMAND'},output:'INTERNAL_OUTPUT'}})
  step('tool',{step_index:2,tool_info:{name:'run_command'}})
  step('tool',{step_index:3,subagent_info:{subagents:[{conversation_id:foreign,log_uri:'INTERNAL_LOG'}]}})
  step('agent_response',{step_index:4,text_delta:'<think'})
  step('agent_response',{step_index:4,text_delta:'ing>INTERNAL_THINKING'})
  step('agent_response',{step_index:4,text_delta:'INTERNAL_THINKING'})
  step('agent_response',{step_index:5,text_delta:'Public progress 📋'})
  if (prompt === 'cut') return
  if (prompt === 'foreign-result') { result({conversation_id:foreign,response:'FOREIGN_TEXT'}); return }
  if (prompt === 'long') { result({response:'x' + '📋'.repeat(55000)}); return }
  if (prompt === 'failed-exit') process.exitCode = 1
  result()
  if (prompt === 'duplicate-result') result()
})
`, {mode: 0o700})
  const job = {path: dir, sessionId: randomUUID(), resume: false, model: 'default', effort: 'default', text: ' fresh\n内容 '}
  return {
    job,
    run: (overrides = {}, progress = () => {}, identify = () => {}, signal = new AbortController().signal, binary = executable) =>
      executeAgy(binary, {...job, ...overrides}, progress, signal, identify),
  }
}

test('Antigravity CLI streams one stdin prompt with safe settings and publishes only matched public progress', async t => {
  for (const key of ['CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'THREADS_HOME', 'ANTIGRAVITY_CONVERSATION_ID', 'GEMINI_API_KEY', 'AMBIENT_API_KEY']) {
    const original = process.env[key]
    process.env[key] = 'SYNTHETIC_AMBIENT_VALUE'
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  const {run} = fixture(t)
  const events = []
  const reply = await run({}, (...event) => events.push(event), id => events.push(['identify', id]))
  assert.equal(reply, 'Verified answer')
  assert.deepEqual(events, [
    ['identify', nativeId],
    ['agent', 'Antigravity CLI 已接收任务'],
    ['tool', '运行命令'],
    ['tool', '调用子会话'],
    ['commentary', 'Public progress 📋'],
  ])
})

test('Antigravity CLI resumes an exact returned UUID and never exposes foreign activity or incomplete results', async t => {
  const {run} = fixture(t)
  const ids = []
  const resume = {resume: true, sessionId: nativeId.toUpperCase()}
  assert.equal(await run({...resume, text: 'resume', model: 'gemini-4-neon', effort: 'high'}, undefined, id => ids.push(id)), 'Verified answer')
  assert.deepEqual(ids, [nativeId])
  const events = []
  for (const text of ['no-init', 'init-without-id', 'wrong-resume', 'cut', 'duplicate-result', 'foreign-result', 'failed-exit', 'raw']) {
    await assert.rejects(run({...resume, text}, (...event) => events.push(event)), error =>
      error instanceof Error && !(error instanceof AgyFailure) && !error.message.includes('INTERNAL'))
  }
  assert.doesNotMatch(JSON.stringify(events), /FOREIGN|INTERNAL/u)
})

test('Antigravity CLI returns sanitized confirmed failure categories', async t => {
  const {job, run} = fixture(t)
  function failure(reason) {
    return error => error instanceof AgyFailure && error.reason === reason && !JSON.stringify(error).includes('INTERNAL') && !error.message.includes('INTERNAL')
  }
  await assert.rejects(run({text: 'auth'}), failure('authentication'))
  await assert.rejects(run({text: 'auth-before-init'}), failure('authentication'))
  await assert.rejects(run({text: 'reject'}), failure('rejected'))
  await assert.rejects(run({text: 'configuration'}), failure('configuration'))
  await assert.rejects(run({text: 'unsafe'}), failure('configuration'))
  await assert.rejects(run({resume: true, sessionId: 'short'}), failure('configuration'))
  await assert.rejects(run({model: '--dangerously-skip-permissions'}), failure('configuration'))
  await assert.rejects(run({}, undefined, undefined, undefined, join(job.path, 'absent')), failure('installation'))
})

test('Antigravity CLI cancels without returning partial output and retains a well-formed excerpt from a large confirmed result', {timeout: 3000}, async t => {
  const {run} = fixture(t)
  const controller = new AbortController()
  await assert.rejects(run({text: 'abort'}, undefined, () => controller.abort('INTERNAL_REASON'), controller.signal),
    error => error instanceof Error && !(error instanceof AgyFailure) && !error.message.includes('INTERNAL'))
  await assert.rejects(run({}, undefined, undefined, controller.signal), Error)
  const reply = await run({text: 'long'})
  assert.match(reply, /仅为节选/u)
  assert.ok(reply.length <= 100_000 && reply.isWellFormed())
})
