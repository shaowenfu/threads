import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

const provider='codex-subscription', model='synthetic-coordinator'
const models=[
  {model:'fixture-luna',default:false,efforts:['low']},
  {model:'fixture-sol',default:true,efforts:['medium']},
  {model:'fixture-astra',default:false,efforts:['high']},
]
const capabilities=({available=true,usedPercent=20}={})=>({
  models,catalogComplete:true,available,
  windows:[{scope:'primary',usedPercent,resetsAt:Math.floor(Date.now()/1000)+120}],
  accountLabel:'omit-synthetic-account-label',
})
const job=(key,extra={})=>({
  key,title:key,agent:'claude-cli',mode:'review',goal:'Check the supplied synthetic text.',
  scope:'Synthetic examples only.',deliverable:'A plain-language finding.',acceptance:'Cite a matching example.',...extra,
})
const route=(key,extra={})=>job(key,{agent:'auto',difficulty:'simple',preference:'speed',...extra})
const tool=assignment=>({name:'dispatch',callId:randomUUID(),arguments:JSON.stringify(assignment)})
const snapshotPrefix='[项目快照 · 仅供核对] '

function fixture(t,{initial={},facts=capabilities(),holdProbe=false}={}) {
  const home=mkdtempSync(join(tmpdir(),'threads-lead-routing-'))
  const projectPath=join(home,'synthetic-project')
  mkdirSync(projectPath)
  let store,runtime,cli
  t.after(()=>{
    runtime?.close()
    cli?.close()
    store?.close()
    rmSync(home,{recursive:true,force:true})
  })
  const profileId=randomUUID()
  const probes=[],calls=[],workers=new Map(),plans=new Map()
  store=openWorkbench(home,projectPath,async (request,signal)=>{
    const gate=holdProbe?Promise.withResolvers():undefined
    probes.push({request,signal,gate})
    return gate?gate.promise:facts
  })
  const projectId=store.state().projects[0].id
  const changed=()=>runtime.kick()
  function worker(task,progress,signal,identify) {
    identify?.(task.resume?task.sessionId:randomUUID())
    progress('agent','Synthetic worker started')
    const pending=Promise.withResolvers()
    signal.addEventListener('abort',()=>{task.onStopped?.();pending.resolve('Stopped.')},{once:true})
    workers.set(task.messageId,{
      task,reply(text,observedModel) {
        if(observedModel) task.onUsage({model:observedModel,input:3,output:7})
        pending.resolve(text)
      },
    })
    return pending.promise
  }
  cli=createCliRunner(store.cli,worker,changed,worker,worker)
  const simulated={id:provider,async *streamTurn({messages,tools}) {
    const last=messages.at(-1)
    const snapshot=messages.find(item=>item.text?.startsWith(snapshotPrefix))
    const plan=last.role==='user'?plans.get(last.text):undefined
    if(plan) calls.push({input:last.text,tools,snapshot:JSON.parse(snapshot.text.slice(snapshotPrefix.length)),messages:messages.slice()})
    const toolCalls=plan?.jobs.map(tool)??[]
    yield {type:'completed',responseId:randomUUID(),actualModel:model,continuation:{},toolCalls,
      text:toolCalls.length?'':plan?.answer??'Synthetic Coordinator answer.'}
  }}
  runtime=createLeadRuntime(store,cli,{
    state:()=>({accounts:[{provider,profileId,canInfer:true,status:'ready',models:[{id:model,label:model}]}]}),
    provider:(p,id)=>p===provider && id===profileId?simulated:undefined,
  },changed)
  runtime.start()
  const action=(type,fields={})=>runtime.action({type,projectId,requestId:randomUUID(),version:store.lead.get(projectId)?.version??0,...fields})
  const config={provider,profileId,model,effort:'default',policy:'cli',maxParallel:1,
    agents:['claude-cli','codex-cli'],shareReports:false,shareMembers:false,...initial}
  const configure=overrides=>action('configure',{expectedOwner:store.lead.get(projectId)?.owner??null,consent:true,
    config:{...config,...overrides}})
  configure()
  const view=()=>store.lead.view(projectId)
  const order=key=>view().orders.find(row=>row.key===key)
  async function until(label,condition) {
    const deadline=Date.now()+5000
    while(Date.now()<deadline) {
      if(condition()) return
      await wait(10)
    }
    assert.fail(label+': '+JSON.stringify(view().orders.map(o=>[o.key,o.status,o.error??o.reason])))
  }
  function prepare(jobs,answer) {
    const text='Synthetic route request '+plans.size
    plans.set(text,{jobs,answer})
    return {text,requestId:randomUUID()}
  }
  async function settled(id) {
    await until('Coordinator turn finished',()=>view().turns.some(turn=>turn.id===id &&
      ['completed','failed','unknown','cancelled'].includes(turn.status)))
    return view().turns.find(turn=>turn.id===id)
  }
  async function submit(jobs=[],answer) {
    const input=prepare(jobs,answer)
    const {id}=action('send',input)
    const turn=await settled(id)
    return {turn,call:calls.find(call=>call.input===input.text)}
  }
  async function launched(key) {
    await until('Member started '+key,()=>workers.has(order(key)?.messageId))
    return workers.get(order(key).messageId)
  }
  async function finish(key,text='Checked the synthetic material.',observedModel) {
    const active=await launched(key)
    active.reply(text,observedModel)
    const id=order(key).messageId
    await until('Member report processed '+key,()=>view().turns.some(turn=>
      turn.status==='completed' && turn.events?.some(event=>event.messageId===id && event.kind==='answered')))
    return order(key)
  }
  async function privateReply(key,text) {
    const {threadId,sessionId}=workers.get(order(key).messageId).task
    const request=readRequest({requestId:randomUUID(),projectId,
      type:'sendMemberChat',threadId,sessionId,text})
    const receipt=store.action(request)
    cli.drain()
    await until('Private member chat started',()=>workers.has(receipt.id))
    workers.get(receipt.id).reply('Private synthetic reply.', 'sonnet')
    await until('Private member chat finished',()=>store.state().projects[0].messages.some(row=>row.text==='Private synthetic reply.'))
  }
  return {action,configure,projectId,projectPath,probes,calls,view,order,until,prepare,settled,submit,launched,finish,
    privateReply,workers,resources:()=>runtime.view(projectId).coordination.resources}
}

function dispatchProperties(call) {
  return call.tools.find(item=>item.name==='dispatch').inputSchema.properties
}
const selection=({task})=>({agent:task.provider,model:task.model,effort:task.effort})

test('resource sharing and App Server discovery are independent, revocable permissions',async t=>{
  const f=fixture(t)
  assert.throws(()=>f.configure({probeCodex:true}),{status:400})
  assert.throws(()=>f.configure({agents:['claude-cli'],shareResources:true,probeCodex:true}),{status:400})
  assert.throws(()=>f.action('refreshResources'),{status:409})
  const {call:closed}=await f.submit([job('ordinary')])
  assert.equal(closed.snapshot.resources,undefined)
  assert.equal(f.resources(),undefined)
  assert.equal(dispatchProperties(closed).agent.enum.includes('auto'),false)
  assert.equal(dispatchProperties(closed).difficulty,undefined)
  assert.equal(dispatchProperties(closed).preference,undefined)
  await f.finish('ordinary','Synthetic formal result.','sonnet')
  await f.privateReply('ordinary','Private synthetic question.')
  assert.deepEqual(f.probes,[])

  f.configure({shareResources:true})
  const {call:shared}=await f.submit()
  const property=dispatchProperties(shared)
  assert.ok(property.agent.enum.includes('auto'))
  assert.deepEqual(property.difficulty.enum,['simple','routine','complex'])
  assert.deepEqual(property.preference.enum,['quality','balanced','speed'])
  assert.deepEqual(f.resources().agents['codex-cli'].models,[])
  assert.equal(f.resources().agents['codex-cli'].modelSource,'unknown')
  assert.deepEqual(f.resources().agents['codex-cli'].quota,{status:'unknown'})
  assert.deepEqual(f.resources().agents['claude-cli'].observed,[{model:'sonnet',runs:1,answered:1,failed:0,verified:0}])
  assert.deepEqual(shared.snapshot.resources.agents.find(row=>row.agent==='claude-cli').observed,
    {runs:1,answered:1,failed:0,verified:0})
  assert.throws(()=>f.action('refreshResources'),{status:409})
  assert.deepEqual(f.probes,[])

  f.configure({shareResources:true,probeCodex:true})
  const result=await f.action('refreshResources')
  assert.deepEqual(result,{id:f.projectId})
  const {call:discovered}=await f.submit([], 'I saw fixture-astra in the synthetic catalog.')
  assert.equal(f.probes.length,1)
  assert.deepEqual(f.probes[0].request,{projectId:f.projectId,agent:'codex-cli'})
  assert.equal(f.probes[0].signal.aborted,false)
  const inspected=discovered.snapshot.resources.agents.find(row=>row.agent==='codex-cli')
  assert.equal(inspected.source,'app-server')
  assert.deepEqual(inspected.models.map(entry=>entry.id),models.map(entry=>entry.model))
  assert.equal(inspected.quota.windows[0].usedPercent,20)
  const outbound=JSON.stringify(discovered.messages)
  for(const privateValue of [f.projectPath,'omit-synthetic-account-label','Private synthetic question.','Private synthetic reply.']) {
    assert.ok(!outbound.includes(privateValue))
  }

  f.configure({shareResources:true,probeCodex:false})
  const {call:masked}=await f.submit()
  assert.equal(f.probes.length,1)
  assert.deepEqual(f.resources().agents['codex-cli'].models,[])
  assert.ok(!JSON.stringify(masked.messages).includes('fixture-astra'))
  assert.deepEqual(masked.snapshot.resources.agents.find(row=>row.agent==='claude-cli').observed,
    {runs:1,answered:1,failed:0,verified:0})

  f.configure({shareResources:false,probeCodex:false})
  const {call:withdrawn}=await f.submit()
  assert.equal(f.resources(),undefined)
  assert.equal(withdrawn.snapshot.resources,undefined)
  assert.equal(dispatchProperties(withdrawn).agent.enum.includes('auto'),false)
  assert.equal(f.probes.length,1)
  const rejected=await f.submit([route('ungranted')])
  assert.equal(rejected.turn.error.code,'invalid_tool')
  assert.equal(f.order('ungranted'),undefined)
})

test('auto routing uses supported model and effort for each requested difficulty',async t=>{
  const f=fixture(t,{initial:{shareResources:true,probeCodex:true,maxParallel:3}})
  const choices=[
    ['simple','speed','fixture-luna','low'],
    ['routine','balanced','fixture-sol','medium'],
    ['complex','quality','fixture-astra','high'],
  ]
  await f.submit(choices.map(([difficulty,preference])=>route(difficulty,{difficulty,preference})))
  for(const [difficulty,preference,model,effort] of choices) {
    assert.deepEqual(selection(await f.launched(difficulty)),{agent:'codex-cli',model,effort})
    const {selection:receipt}=f.order(difficulty).job
    assert.equal(receipt.automatic,true)
    assert.equal(receipt.difficulty,difficulty)
    assert.equal(receipt.preference,preference)
  }
  assert.equal(f.probes.length,1)
})

for(const [label,facts] of [
  ['a reported account refusal',capabilities({available:false,usedPercent:20})],
  ['an exhausted quota window without an availability flag',capabilities({available:null,usedPercent:100})],
  ['an exhausted quota window with a permissive account flag',capabilities({available:true,usedPercent:100})],
]) {
  test('auto routing does not choose Codex after '+label,async t=>{
    const f=fixture(t,{initial:{shareResources:true,probeCodex:true,maxParallel:2},facts})
    await f.submit([route('budget'),job('fixed',{agent:'codex-cli',model:'fixture-sol',effort:'medium'})])
    assert.deepEqual(selection(await f.launched('budget')),{agent:'claude-cli',model:'default',effort:'default'})
    assert.deepEqual(selection(await f.launched('fixed')),{agent:'codex-cli',model:'fixture-sol',effort:'medium'})
  })
}

test('a reset quota window does not disqualify an eligible automatic route',async t=>{
  const facts=capabilities({usedPercent:100})
  facts.windows[0].resetsAt=Math.floor(Date.now()/1000)-120
  const f=fixture(t,{initial:{shareResources:true,probeCodex:true},facts})
  await f.submit([route('reset')])
  assert.deepEqual(selection(await f.launched('reset')),{agent:'codex-cli',model:'fixture-luna',effort:'low'})
  assert.deepEqual(f.resources().agents['codex-cli'].quota,{status:'unknown'})
})

test('fixed agents, explicit settings and an existing member keep their original choices',async t=>{
  const f=fixture(t,{initial:{shareResources:true,probeCodex:true,maxParallel:3}})
  await f.submit([
    job('ordinary'),job('hinted',{difficulty:'complex',preference:'quality'}),
    job('explicit',{model:'MiniMax-M4',effort:'medium'}),
  ])
  for(const key of ['ordinary','hinted']) {
    assert.deepEqual(selection(await f.launched(key)),{agent:'claude-cli',model:'default',effort:'default'})
  }
  const original=await f.launched('explicit')
  assert.deepEqual(selection(original),{agent:'claude-cli',model:'MiniMax-M4',effort:'medium'})
  const delivered=await f.finish('explicit')
  await f.submit([job('continue',{member:delivered.threadId})])
  const continuation=await f.launched('continue')
  assert.equal(f.order('continue').threadId,delivered.threadId)
  assert.equal(continuation.task.sessionId,original.task.sessionId)
  assert.equal(continuation.task.resume,true)
  assert.deepEqual(selection(continuation),selection(original))
  assert.equal(f.probes.length,1)
})

test('routing hints and auto cannot be combined with explicit model, effort or member',async t=>{
  const f=fixture(t,{initial:{shareResources:true}})
  await f.submit([job('existing')])
  const existing=await f.finish('existing')
  const member=existing.threadId
  const invalid=[
    route('explicit-auto',{model:'sonnet'}),route('effort-auto',{effort:'high'}),
    route('member-auto',{member}),job('difficulty-with-model',{difficulty:'simple',model:'sonnet'}),
    job('preference-with-effort',{preference:'speed',effort:'low'}),
    job('preference-with-member',{preference:'quality',member}),
  ]
  for(const spec of invalid) {
    const {turn}=await f.submit([spec])
    assert.equal(turn.error.code,'invalid_tool')
    assert.equal(f.order(spec.key),undefined)
  }
  assert.equal(f.workers.size,1)
  assert.deepEqual(f.probes,[])
})

test('replayed user and dispatch receipts never repeat the selection or revive a withdrawn order',async t=>{
  const f=fixture(t,{initial:{shareResources:true,probeCodex:true}})
  await f.submit([job('running')])
  await f.launched('running')
  const spec=route('repeat')
  const input=f.prepare([spec])
  const first=f.action('send',input)
  assert.deepEqual(f.action('send',input),first)
  await f.settled(first.id)
  const original=f.order('repeat')
  assert.equal(original.status,'queued')
  assert.equal(f.calls.filter(call=>call.input===input.text).length,1)
  await f.submit([spec])
  assert.deepEqual(f.order('repeat').job,original.job)
  assert.equal(f.order('repeat').id,original.id)
  const changed=await f.submit([{...spec,preference:'quality'}])
  assert.equal(changed.turn.error.code,'request_conflict')
  f.action('cancel',{id:original.id,confirm:true})
  await f.submit([spec])
  await f.finish('running')
  assert.equal(f.order('repeat').status,'withdrawn')
  assert.equal(f.order('repeat').id,original.id)
  assert.equal(f.workers.size,1)
})

test('revoking resource permissions leaves queued routing decisions for explicit confirmation',async t=>{
  const f=fixture(t,{initial:{shareResources:true,probeCodex:true}})
  await f.submit([job('running'),route('queued')])
  await f.launched('running')
  assert.equal(f.order('queued').status,'queued')
  f.configure({shareResources:false,probeCodex:false})
  assert.equal(f.order('queued').status,'suggested')
  await f.finish('running')
  assert.equal(f.order('queued').status,'suggested')
  assert.equal(f.resources(),undefined)
  assert.equal(f.workers.size,1)
  assert.equal(f.probes.length,1)
})

test('an already-running discovery cannot publish a catalog after its permission is withdrawn',async t=>{
  const f=fixture(t,{initial:{shareResources:true,probeCodex:true},holdProbe:true})
  const refresh=f.action('refreshResources')
  const rejected=assert.rejects(refresh,{status:409})
  await f.until('Discovery received by synthetic probe',()=>f.probes.length===1)
  f.configure({shareResources:true,probeCodex:false})
  assert.equal(f.probes[0].signal.aborted,true)
  await rejected
  const {call}=await f.submit()
  assert.equal(f.probes.length,1)
  assert.deepEqual(f.resources().agents['codex-cli'].models,[])
  assert.ok(!JSON.stringify(call.messages).includes('fixture-astra'))

  f.configure({shareResources:true,probeCodex:true})
  assert.deepEqual(f.resources().agents['codex-cli'].models,[])
  const next=f.action('refreshResources')
  await f.until('Second grant starts a fresh probe',()=>f.probes.length===2)
  f.probes[0].gate.resolve(capabilities())
  f.probes[1].gate.resolve({...capabilities(),models:[{model:'new-fixture-luna',default:true,efforts:['low']}]})
  await next
  assert.deepEqual(f.resources().agents['codex-cli'].models.map(entry=>entry.id),['new-fixture-luna'])
})
