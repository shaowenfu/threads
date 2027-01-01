// node scripts/phase5-soak.mjs                 accelerated JS clock, 120 minutes
// node scripts/phase5-soak.mjs --minutes=120   elapsed time, six checkpoints per minute
// SQLite and the scheduler are real. Only the account, model and CLI are fixtures.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as tick,setTimeout as sleep} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

const args=process.argv.slice(2),fast=!args.length
const minutes=fast?120:Number(/^--minutes=(\d+)$/.exec(args[0])?.[1])
const interval=fast?300_000:60_000
const stop=new AbortController()
const realNow=Date.now,epoch=realNow(),start=performance.now()
let home,store,cli,runtime,round=0,step=0,notifications=0,virtual=0
let restarts=0,denied=0,accepted=0,users=0,requests=0
const projects=[],pending=new Map(),launched=new Set(),received=new Set()
const provider='codex-subscription',profileId=randomUUID(),model='fixture'
const log=counts=>console.log(JSON.stringify(counts))
const changed=()=>{notifications++;runtime.kick()}
const view=p=>store.lead.view(p.id)
const act=(p,type,fields)=>runtime.action({type,projectId:p.id,requestId:randomUUID(),
  version:store.lead.get(p.id)?.version??0,...fields})
const reject=fn=>{assert.throws(fn,{status:409});denied++}
const reference=row=>({id:row.id,messageId:row.messageId,taskVersion:row.version})
const key=kind=>kind+'-'+round
const current=p=>view(p).orders.slice(-2)
const sample=p=>2*round+p.index
const expected=(p,kind,n=sample(p))=>p.tag+' '+(kind==='sum'?n*(n+1)/2:n*(n+1)*(2*n+1)/6)

// Use identical task keys in both projects, with different private markers
// and inputs. Compare the members' iterative results with closed-form sums.
function dispatch(p,kind) {
  const id=key(kind)
  return {callId:randomUUID(),name:'dispatch',arguments:JSON.stringify({
    key:id,title:id,mode:'review',agent:'codex-cli',goal:p.tag+' '+kind+' '+sample(p),
    scope:'Use integers from one through the specified number.',deliverable:'One total.',
    acceptance:'Match the independent formula.',after:kind==='sum'?[]:[key('sum')]
  })}
}
async function member(task,progress,signal,identify) {
  const p=projects.find(project=>project.id===task.projectId)
  assert.ok(p && task.text.includes(p.tag) && !task.text.includes('pinned-only'))
  const [,kind,n]=task.text.match(/(sum|squares) (\d+)/)
  assert.equal(Number(n),sample(p))
  assert.ok(!launched.has(task.messageId))
  launched.add(task.messageId)
  identify(randomUUID())
  let total=0
  for(let i=1;i<=Number(n);i++) total+=kind==='sum'?i:i*i
  const gate=Promise.withResolvers()
  pending.set(task.messageId,gate.resolve)
  signal.addEventListener('abort',gate.resolve,{once:true})
  try {await gate.promise;return p.tag+' '+total}
  finally {pending.delete(task.messageId)}
}
const fake={id:provider,async *streamTurn({messages,tools,conversationId,instructions}) {
  const p=projects.find(project=>project.conversation===conversationId)
  const wire=JSON.stringify(messages)
  assert.ok(p && !projects.some(other=>other!==p && wire.includes(other.tag)))
  assert.equal(instructions.includes('持续工作模式'),p.mode==='work')
  const raw=messages.findLast(m=>m.text?.startsWith('[项目快照')).text
  const snapshot=JSON.parse(raw.slice(raw.indexOf('{')))
  assert.equal(snapshot.pinned.goal,p.goal)
  assert.equal(snapshot.pinned.version,p.guide)
  const last=messages.at(-1)
  p.requests++
  requests++
  let toolCalls=[]
  if(last.role==='user') {
    assert.equal(last.text,p.inputs.shift())
    users++
    if(last.text.endsWith('/plan')) toolCalls=[dispatch(p,'sum'),dispatch(p,'squares')]
  } else if(last.role==='assistant') {
    assert.deepEqual(tools.map(t=>t.name),['inspect'])
    for(const event of JSON.parse(last.text.slice(last.text.indexOf('[',1)))) {
      assert.equal(event.kind,'answered')
      assert.equal(event.excerpt,expected(p,event.taskKey.split('-')[0]))
      assert.ok(launched.has(event.messageId) && !received.has(event.messageId))
      received.add(event.messageId)
    }
  }
  yield {type:'completed',actualModel:model,responseId:randomUUID(),continuation:{},toolCalls,
    text:toolCalls.length?'':'Checked.'}
}}
const accounts={
  state:()=>({accounts:[{provider,profileId,canInfer:true,status:'ready',models:[{id:model,label:model}]}]}),
  provider:(id,profile)=>id===provider && profile===profileId?fake:undefined
}
function open() {
  store=openWorkbench(home)
  store.cli.recover()
  cli=createCliRunner(store.cli,member,changed,member,member)
  runtime=createLeadRuntime(store,cli,accounts,changed)
  runtime.start()
}
function close() {runtime?.close();cli?.close();store?.close()}
function pin(p) {
  p.goal=p.tag+' pinned-only '+(p.guide+1)
  const receipt=act(p,'saveGuide',{guideVersion:p.guide,confirm:true,goal:p.goal,
    constraints:'Keep each project separate.',acceptance:'Independent totals.'})
  assert.equal(receipt.guideVersion,++p.guide)
}
function mode(p,value) {
  store.action(readRequest({type:'setMode',projectId:p.id,mode:value,requestId:randomUUID()}))
  assert.equal(store.brief.plans.mode(p.id),value)
  p.mode=value
}
function send(p,label) {
  const input={requestId:randomUUID(),text:p.tag+'/'+round+'/'+label}
  p.inputs.push(input.text)
  const receipt=act(p,'send',input)
  assert.equal(act(p,'send',input).id,receipt.id)
}
function review(p,row) {
  assert.equal(row.status,'review')
  assert.equal(store.result(view(p).lead.owner,row.messageId).reply,expected(p,row.key.split('-')[0]))
  act(p,'review',{...reference(row),verdict:'accept',text:'Independent check passed.'})
  accepted++
}
async function settle() {
  for(let i=0;i<40;i++) {
    stop.signal.throwIfAborted()
    const before=notifications
    runtime.kick()
    await tick()
    if(before===notifications) return
  }
  assert.fail()
}
async function checkpoint(index) {
  step=index
  const target=interval*(round-1+index/6)
  if(fast) virtual=Math.round(target)
  else await sleep(Math.max(0,Math.ceil(target-(performance.now()-start))),undefined,{signal:stop.signal})
  stop.signal.throwIfAborted()
}
async function cycle(a,b) {
  step=0
  for(const p of projects) {mode(p,'work');send(p,'plan')}
  await settle()
  assert.equal(pending.size,2)
  for(const p of projects) assert.deepEqual(current(p).map(o=>o.status),['running','queued'])
  await checkpoint(1)
  const calls=a.requests
  act(a,'holdProject')
  const stale=view(a).projectPause.stamp
  for(const release of pending.values()) release()
  await settle()
  assert.equal(view(a).projectPause.reports,1)
  assert.equal(a.requests,calls)
  reject(()=>act(a,'continueProject',{confirm:true,stamp:stale}))
  for(const p of projects) review(p,current(p)[0])
  await settle()
  assert.equal(current(a)[1].status,'queued')
  assert.equal(current(b)[1].status,'running')

  await checkpoint(2)
  mode(a,'create')
  send(a,'return')
  act(a,'resume')
  pending.get(current(b)[1].messageId)()
  await settle()
  review(b,current(b)[1])
  assert.equal(view(a).projectPause.users,1)
  assert.equal(a.requests,calls)
  assert.equal(pending.size,0)
  if(round===1 || round%12===0) {close();open();restarts++}
  await settle()
  assert.equal(view(a).projectPause.reports,1)
  assert.equal(store.brief.plans.mode(a.id),'create')
  assert.equal(a.requests,calls)

  await checkpoint(3)
  const old=view(a).lead.version
  pin(a)
  const [base,child]=current(a)
  assert.equal(child.status,'suggested')
  reject(()=>act(a,'approve',{ids:[child.id],version:old}))
  act(a,'approve',{ids:[child.id]})
  await settle()
  const pause=view(a).projectPause
  assert.deepEqual([pause.users,pause.reports,pause.approved],[1,1,1])
  act(a,'continueProject',{confirm:true,stamp:pause.stamp})
  await settle()
  assert.equal(a.inputs.length,0)
  assert.equal(view(a).turns.at(-1).guideVersion,a.guide)
  assert.equal(current(a)[1].status,'queued')

  await checkpoint(4)
  const basis={...reference(base),confirm:true}
  reject(()=>act(a,'confirmBasis',{...basis,guideVersion:a.guide-1}))
  reject(()=>act(a,'confirmBasis',{...basis,guideVersion:a.guide,messageId:current(b)[0].messageId}))
  assert.equal(pending.size,0)
  act(a,'confirmBasis',{...basis,guideVersion:a.guide})
  await settle()
  const ready=current(a)[1]
  assert.equal(ready.checkedGuide,a.guide)
  assert.equal(ready.status,'running')

  await checkpoint(5)
  pending.get(ready.messageId)()
  await settle()
  review(a,current(a)[1])
  mode(a,'work')
  await settle()
  assert.equal(accepted,4*round)
  assert.deepEqual(received,launched)
  assert.equal(received.size,accepted)

  await checkpoint(6)
  for(const p of projects) send(p,'status')
  await settle()
  for(const p of projects) {
    const s=view(p)
    assert.equal(s.work.total,round*2)
    assert.ok(s.work.steps.slice(-2).every(row=>row.stage==='accepted'))
    assert.ok(!s.projectPause && !s.unbatched && !p.inputs.length && s.turns.every(row=>row.status==='completed'))
  }
  log({round,simulatedMinutes:virtual/60_000,elapsedMs:Math.floor(performance.now()-start),
    projects:projects.length,users,requests,accepted,reports:received.size,denied,restarts})
}

process.once('SIGINT',()=>stop.abort())
process.once('SIGTERM',()=>stop.abort())
try {
  assert.ok(args.length<=1 && Number.isSafeInteger(minutes) && minutes>0)
  if(fast) Date.now=()=>epoch+virtual
  home=mkdtempSync(join(tmpdir(),'threads-phase5-soak-'))
  open()
  for(const tag of ['scope-alpha','scope-beta']) {
    const id=store.action(readRequest({type:'createProject',requestId:randomUUID(),name:tag})).id
    const p={id,tag,index:projects.length,guide:0,requests:0,inputs:[]}
    projects.push(p)
    p.conversation=act(p,'configure',{expectedOwner:null,consent:true,config:{provider,profileId,model,
      policy:'auto',effort:'default',maxParallel:2,agents:['codex-cli'],shareReports:false,shareMembers:false}}).id
    pin(p)
  }
  for(round=1;round<=minutes*60_000/interval;round++) await cycle(...projects)
} catch {
  log({round,step,interrupted:Number(stop.signal.aborted),failed:Number(!stop.signal.aborted)})
  process.exitCode=stop.signal.aborted?130:1
} finally {
  Date.now=realNow
  try {close()} finally {if(home) rmSync(home,{recursive:true,force:true})}
}
