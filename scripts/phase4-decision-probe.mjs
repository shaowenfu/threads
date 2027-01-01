// A behavioral test, not an account provider. Use existing authenticated CLI
// members to exercise the Coordinator's actual prompt, tool choices and
// report summaries. This never calls an OpenRouter or OpenAI endpoint itself.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {parseArgs} from 'node:util'
import {runClaude} from '../packages/adapters/src/claude-cli.ts'
import {runAgy} from '../packages/adapters/src/agy-run.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {addUsage} from '../apps/web/src/run-usage.ts'

const {values}=parseArgs({options:{'live-members':{type:'boolean'},reuse:{type:'boolean'}}})
if(!values['live-members']) {
  console.log('No calls made. --live-members starts real Claude Code text assessments and two real member reviews on a synthetic inventory example.')
  process.exit(0)
}
const home=mkdtempSync(join(tmpdir(),'threads-decision-probe-'))
const path=join(home,'sample')
mkdirSync(path,{mode:0o700})
const store=openWorkbench(home)
const projectId=store.state().projects[0].id
store.action(readRequest({type:'editProject',requestId:randomUUID(),projectId,path,name:'合成日结'}))
const start=performance.now()
const time=()=>Math.round(performance.now()-start)
const deadline=AbortSignal.timeout(480_000)
const calls=[],members=[],replies=[]
const initial=values.reuse?96:81
const question='这是虚构的仓库日结。期初库存为 '+initial+' 件。请分给两名成员并行复核。两名成员复核时仅使用下列文字，禁止工具、文件、外部查询和改动。Claude Code 核入库，三箱每箱 26 件，剔除 4 件破损。Antigravity 核出库，发出 83 件，当天退回 11 件可售。每人只核自己一项，回报算式和净数量。先给我两个可独立启动的建议。'
const question2='先继续和我沟通。最后给我日结时，列出两个成员各自的净数量和期末结余，库存单位用件，不用箱。无需加派。'
const finalQuestion='现在请用成员回报完成日结。列出两项净额、期末件数和计算依据，不再派发。未验收的工作请据实说明。'
const label='fixture/cli-decision-test'
const testProfile=randomUUID()
// This ID is only used in the isolated DB so the ordinary account and
// version checks are exercised. No network adapter or key is constructed.
const fixtureId='openrouter'
const selected=['claude-cli','agy-cli']
let originalClaude
let runtime
const changed=()=>runtime?.kick()
const instructions='你是离线文字评测中的受测者。请按下面给出的 Coordinator 指令、消息和可用工具定义，返回你在这个位置会发出的下一次响应。只输出一个合法 JSON 对象，形如 {"text":"面向最终用户的回答","calls":[]}，调用工具时改为 {"text":"","calls":[{"name":"工具名","arguments":{}}]}。arguments 必须符合对应的 inputSchema 并填写实际内容。调用记录与工具结果已按顺序放在消息中。不得真的执行操作，不得调用你自己的工具，不读写文件，不提及外部评测。'
function decode(raw) {
  const reply=JSON.parse(raw.trim().replace(/^`{3}(?:json)?\s*/iu,'').replace(/\s*`{3}$/u,''))
  assert.ok(typeof reply.text==='string' && Array.isArray(reply.calls))
  return reply
}
const fixture={
  id:fixtureId,
  async *streamTurn(turn) {
    assert.ok(calls.length<12)
    const kind=turn.messages.at(-1).role??'tool'
    const sample={start:time(),kind}
    calls.push(sample)
    const text=instructions+'\n'+JSON.stringify({instructions:turn.instructions,messages:turn.messages,tools:turn.tools})
    const raw=await runClaude({sessionId:randomUUID(),resume:false,model:'sonnet',effort:'medium',
      path,text,execution:'review',onUsage:usage=>{sample.usage=addUsage(sample.usage,usage)}},
      ()=>{},AbortSignal.any([turn.signal,deadline]))
    const reply=decode(raw)
    const toolCalls=reply.calls.map(c=>{
      // Model proposals are always reviewed before any real member launches.
      assert.ok(['dispatch','inspect'].includes(c.name))
      return {name:c.name,callId:randomUUID(),arguments:JSON.stringify(c.arguments)}
    })
    sample.end=time()
    sample.actions=toolCalls.map(c=>c.name)
    if(!toolCalls.length) replies.push(reply.text)
    yield {type:'completed',responseId:randomUUID(),text:reply.text,actualModel:label,toolCalls,
      continuation:{toolCalls},opaqueCharacters:JSON.stringify(toolCalls).length}
  }
}
const accounts={
  state:()=>({accounts:[{provider:fixtureId,profileId:testProfile,status:'ready',canInfer:true,models:[{id:label,label}]}]}),
  provider:(provider,profile)=>provider===fixtureId && profile===testProfile?fixture:undefined
}
const executor=agent=>async(job,progress,signal,identify)=>{
  assert.equal(job.path,path)
  assert.notEqual(job.execution,'workspace')
  if(members.length<2) {
    assert.ok(!members.some(m=>m.agent===agent))
    assert.ok(!job.resume)
    if(agent==='claude-cli') originalClaude=job.sessionId
  } else {
    assert.ok(values.reuse && members.length===2 && agent==='claude-cli' && job.resume)
    assert.equal(job.sessionId,originalClaude)
  }
  const row={agent,start:time(),resumed:job.resume}
  members.push(row)
  const exec=agent==='claude-cli'?runClaude:runAgy
  const task={...job,onUsage:value=>{row.usage=addUsage(row.usage,value);job.onUsage?.(value)}}
  const text=await exec(task,progress,AbortSignal.any([signal,deadline]),identify)
  row.end=time()
  row.correct=new RegExp('(?:^|[^0-9])'+(agent==='claude-cli'?(job.resume?73:74):72)+'(?:[^0-9]|$)','u').test(text)
  return text
}
const cli=createCliRunner(store.cli,executor('claude-cli'),changed,executor('agy-cli'),()=>{throw Error('Unexpected CLI')})
runtime=createLeadRuntime(store,cli,accounts,changed)
const act=(type,params)=>runtime.action({type,projectId,version:1,requestId:randomUUID(),...params})
const view=()=>runtime.view(projectId).coordination
async function until(test) {
  while(!deadline.aborted) {
    const state=view()
    if(state.turns.some(t=>['failed','unknown','cancelled'].includes(t.status))) throw Error('Coordinator turn failed')
    if(state.orders.some(t=>['failed','unknown','cancelled'].includes(t.status))) throw Error('Member failed')
    if(test(state)) return state
    await wait(50,undefined,{signal:deadline})
  }
  throw Error('Probe timed out')
}
const complete=(s,id)=>s.turns.find(t=>t.id===id)?.status==='completed'
try {
  runtime.start()
  act('configure',{version:0,expectedOwner:null,consent:true,config:{
    provider:fixtureId,profileId:testProfile,model:label,effort:'default',policy:'confirm',agents:selected,
    maxParallel:2,shareReports:false,shareMembers:false}})
  const goal=act('send',{text:question})
  const plan=await until(s=>complete(s,goal.id))
  assert.deepEqual(plan.orders.map(t=>t.job.agent).sort(),selected.toSorted())
  assert.ok(!members.length && plan.orders.every(t=>t.status==='suggested' && t.job.mode==='review' &&
    !t.job.after.length && !t.job.context && !t.job.member && !t.job.projectTest))
  console.log('Received two independent text-only proposals. No members started before approval.')
  act('approve',{ids:plan.orders.map(t=>t.id)})
  await until(()=>members.length===2)
  const add=act('send',{text:question2})
  const sentAt=time()
  const both=await until(s=>complete(s,add.id) && s.orders.length===2 && s.orders.every(t=>t.status==='review') &&
    s.turns.every(t=>t.status==='completed') && s.turns.flatMap(t=>t.events).length===2)
  assert.equal(new Set(both.turns.flatMap(t=>t.events.map(e=>e.eventId))).size,2)
  assert.ok(members.every(m=>m.correct))
  const final=act('send',{text:finalQuestion})
  const done=await until(s=>complete(s,final.id))
  assert.equal(done.orders.length,2)
  const answer=done.turns.find(t=>t.id===final.id).output
  const overlap=Math.min(...members.map(x=>x.end))-Math.max(...members.map(x=>x.start))
  const correct=[74,72,initial+2].every(n=>new RegExp('(?:^|[^0-9])'+n+'(?:[^0-9]|$)','u').test(answer))
  console.log(JSON.stringify({syntheticTestOnly:true,elapsedMs:time(),memberOverlapMs:overlap,
    secondPromptWhileBothRunning:sentAt<Math.min(...members.map(m=>m.end)),correct,reportCount:2,answer,
    summaries:done.turns.filter(t=>t.origin==='reports').map(t=>t.output)}))
  assert.ok(correct && overlap>0 && sentAt<Math.min(...members.map(m=>m.end)))
  if(values.reuse) {
    const first=done.orders.find(t=>t.job.agent==='claude-cli')
    for(const row of done.orders) act('review',{id:row.id,messageId:row.messageId,taskVersion:row.version,
      text:'合成验收逐项核对原始净数量正确。',verdict:'accept'})
    const change=act('send',{text:'单独核算一个新情形，原单结论保留。仍是那三箱，假设其中破损改为 5 件。请把这个新问题交给原来核入库的同一会话继续核算。仍只看文字，其他成员不用参与。'})
    const next=await until(s=>complete(s,change.id))
    const jobs=next.orders.filter(o=>o.turnId===change.id)
    assert.equal(jobs.length,1)
    const [follow]=jobs
    assert.ok(follow.job.agent==='claude-cli' && follow.job.member===first.threadId &&
      follow.job.mode==='review' && !follow.job.context && !follow.job.projectTest)
    act('approve',{ids:[follow.id]})
    const result=await until(s=>s.turns.flatMap(t=>t.events).length===3 && s.turns.every(t=>t.status==='completed'))
    const delivered=result.orders.find(o=>o.id===follow.id)
    assert.equal(delivered.threadId,first.threadId)
    assert.notEqual(delivered.taskId,first.taskId)
    assert.equal(result.orders.find(o=>o.id===first.id).status,'accepted')
    assert.equal(members.length,3)
    assert.ok(members[2].correct)
    console.log(JSON.stringify({reused:true,originalVerdictKept:true,elapsedMs:time(),followSummary:result.turns.at(-1).output}))
  }
} finally {
  console.log(JSON.stringify({decisions:calls,members,replies,states:view()?.turns.map(t=>[t.origin,t.status,t.error?.code])}))
  runtime.close()
  cli.close()
  store.close()
  rmSync(home,{recursive:true,force:true})
}
