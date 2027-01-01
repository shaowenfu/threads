import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {openWorkbench} from '../apps/web/src/workbench-store.ts'

const agents=['codex-cli','agy-cli','claude-cli']
const model='test',provider='codex-subscription'
const job=(key,agent,extra={})=>({
  key,title:key,agent,mode:'review',goal:'Review '+key,scope:'Only the supplied sample.',
  deliverable:'A short note.',acceptance:'Include one observable result.',...extra,
})

// The workbench, SQLite transactions, scheduler and Coordinator loop are real.
// Only model turns and CLI processes are replaced. Gates, not sleeps, determine
// when a member completes so slow and fast machines see the same workload.
async function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'threads-lead-load-'))
  const store=openWorkbench(home)
  const projectId=store.state().projects[0].id
  const profileId=randomUUID()
  const launches=[],running=new Set(),peak={project:0,agent:0,model:0,session:0,lead:0}
  const batches=new Map(),gates=new Map(),users=[],reports=[],sizes=[]
  let runtime,leadCalls=0
  const changed=()=>runtime?.kick()
  const simulate=agent=>(task,progress,signal,identify)=>{
    if(identify) identify(task.resume?task.sessionId:randomUUID())
    progress('agent','Synthetic member ready')
    const gate=Promise.withResolvers()
    const run={agent,task,release:()=>gate.resolve('Evidence for '+task.messageId)}
    launches.push(run)
    running.add(run)
    const active=[...running]
    peak.project=Math.max(peak.project,active.length)
    peak.agent=Math.max(peak.agent,active.filter(r=>r.agent===agent).length)
    peak.model=Math.max(peak.model,active.filter(r=>r.agent===agent && r.task.model===task.model).length)
    peak.session=Math.max(peak.session,active.filter(r=>r.task.sessionId===task.sessionId).length)
    signal.addEventListener('abort',run.release,{once:true})
    return gate.promise.finally(()=>running.delete(run))
  }
  const cli=createCliRunner(store.cli,simulate('claude-cli'),changed,simulate('agy-cli'),simulate('codex-cli'))
  const fakeProvider={
    id:provider,
    async listModels(){return [{id:model,label:model}]},
    async *streamTurn(turn) {
      peak.lead=Math.max(peak.lead,++leadCalls)
      try {
        sizes.push(JSON.stringify(turn.messages).length)
        const last=turn.messages.at(-1)
        let text='Received.',jobs=[]
        if(last.role==='user') {
          const label=last.text.split('\n',1)[0]
          users.push(label)
          if(gates.has(label)) await gates.get(label).promise
          if(label.startsWith('history-')) text='s'.repeat(40000)
          jobs=batches.get(label)??[]
        } else if(last.role==='assistant') {
          const events=JSON.parse(last.text.slice(last.text.indexOf('[',1)))
          reports.push({events,tools:turn.tools.map(tool=>tool.name)})
        }
        const toolCalls=jobs.map(spec=>({name:'dispatch',callId:randomUUID(),arguments:JSON.stringify(spec)}))
        yield {type:'completed',responseId:randomUUID(),actualModel:model,continuation:{},toolCalls,
          text:jobs.length?'':text,opaqueCharacters:JSON.stringify(toolCalls).length}
      } finally {leadCalls--}
    },
  }
  const accounts={
    state:()=>({accounts:[{provider,profileId,status:'ready',canInfer:true,models:[{id:model,label:model}]}]}),
    provider:(id,profile)=>id===provider && profile===profileId?fakeProvider:undefined,
  }
  runtime=createLeadRuntime(store,cli,accounts,changed)
  t.after(async()=>{
    for(const gate of gates.values()) gate.resolve()
    await runtime.close()
    cli.close()
    store.close()
    rmSync(home,{recursive:true,force:true})
  })
  runtime.start()
  await runtime.action({type:'configure',requestId:randomUUID(),projectId,expectedOwner:null,version:0,consent:true,
    config:{provider,profileId,model,effort:'default',policy:'auto',maxParallel:24,agents,shareReports:true,shareMembers:true}})
  const view=()=>store.lead.view(projectId)
  const send=(text,requestId=randomUUID())=>runtime.action({type:'send',projectId,version:1,requestId,text})
  async function until(label,condition) {
    const limit=performance.now()+10000
    for(;;) {
      const {orders,turns}=view()
      const bad=turns.find(row=>row.error)??orders.find(row=>['failed','unknown'].includes(row.status))
      if(bad) assert.fail(label+' failed '+JSON.stringify(bad.error??bad.reason))
      if(condition({orders,turns})) return
      if(performance.now()>limit) assert.fail(label+' timed out '+JSON.stringify({
        orders:orders.map(row=>row.status),turns:turns.map(row=>row.status),launches:launches.length,
      }))
      await wait(5)
    }
  }
  return {runtime,projectId,send,until,view,launches,running,peak,batches,gates,users,reports,sizes}
}

test('36 auto reviews enforce project, agent and model limits and group ordered reports exactly once',
  {timeout:45000},async t=>{
  const f=await fixture(t)
  // Seed real history via the user API. Its combined input/output exceeds one
  // million characters, while individual provider inputs stay bounded.
  const history=Array.from({length:16},(_,i)=>'history-'+i)
  for(const label of history) await f.send(label+'\n'+'u'.repeat(31000))
  await f.until('history',({turns})=>turns.length===history.length && turns.every(r=>r.status==='completed'))
  const stored=f.view().turns.reduce((sum,r)=>sum+r.input.length+r.output.length,0)
  assert.ok(stored>1_000_000)

  // The first 12 saturate one model. The thirteenth and the fifth alternate
  // wait, while other agents can still fill the remaining project capacity.
  const jobs=Array.from({length:36},(_,i)=>job('review-'+i,i<18?'codex-cli':i<24?'agy-cli':'claude-cli',
    i>=13 && i<18?{model:'alternate'}:{}))
  const started=performance.now(),before=f.sizes.length
  const waves=['wave-a','wave-b','wave-c']
  for(const [i,label] of waves.entries()) {
    f.batches.set(label,jobs.slice(12*i,12*(i+1)))
    const id=randomUUID()
    const receipt=await f.send(label,id)
    assert.equal((await f.send(label,id)).id,receipt.id) // Lost acknowledgement.
    await assert.rejects(async()=>f.send(label+' changed',id),{status:409})
  }
  await f.until('parallel admission',({orders})=>orders.length===36 && f.running.size>=24)
  const admitted=performance.now()
  assert.equal(f.launches.length,24)
  const queued=f.view().orders.filter(o=>o.status==='queued')
  assert.equal(queued.length,12)
  assert.ok(queued.some(o=>o.key==='review-12'))
  assert.ok(queued.some(o=>o.key==='review-17'))

  // Suspend one Coordinator turn so the reports form two deterministic bursts.
  // A user message between them must keep its place, even if no model is free.
  const barrier=Promise.withResolvers()
  f.gates.set('hold',barrier)
  await f.send('hold')
  await f.until('user turn while workers are busy',()=>f.users.includes('hold'))
  const first=[...f.running].reverse()
  for(const run of first) run.release()
  await f.until('first burst',({orders})=>orders.filter(o=>o.delivery==='answered').length===24)
  const intervening=performance.now()
  await f.send('between')
  const enqueueMs=performance.now()-intervening
  await f.until('remaining members',()=>f.launches.length===36 && f.running.size===12)
  const second=[...f.running].reverse()
  for(const run of second) run.release()
  await f.until('second burst',({orders})=>orders.every(o=>o.delivery==='answered'))
  await f.send('after')
  for(let i=0;i<20;i++) f.runtime.kick()
  const pending=f.view().turns.slice(history.length+waves.length)
  assert.deepEqual(pending.map(row=>row.input??row.events.length),['hold',6,6,6,6,'between',6,6,'after'])
  assert.equal(pending[0].status,'running')
  assert.ok(pending.slice(1).every(row=>row.status==='queued'))
  barrier.resolve()
  await f.until('queued messages',({turns})=>turns.every(r=>r.status==='completed'))
  const elapsed=performance.now()-started

  assert.deepEqual(f.peak,{project:24,agent:16,model:12,session:1,lead:1})
  assert.deepEqual(f.users,[...history,...waves,'hold','between','after'])
  const {orders,turns}=f.view()
  assert.equal(orders.length,36)
  assert.ok(orders.every(o=>o.status==='review' && o.job.mode==='review' && o.projectId===f.projectId))
  assert.equal(new Set(f.launches.map(r=>r.task.threadId)).size,36)
  const expected=[...first,...second].map(r=>r.task.messageId)
  const events=turns.flatMap(r=>r.events)
  assert.equal(new Set(events.map(e=>e.eventId)).size,36)
  assert.deepEqual(events.map(e=>e.messageId),expected)
  const sent=f.reports.flatMap(r=>r.events)
  assert.deepEqual(sent.map(e=>e.messageId),expected)
  assert.ok(sent.every(e=>e.kind==='answered' && e.excerpt==='Evidence for '+e.messageId))
  assert.ok(f.reports.every(r=>r.events.length===6 && r.tools.join()==='inspect'))
  assert.ok(Math.max(...f.sizes)<108000)
  t.diagnostic(JSON.stringify({historyCharacters:stored,maxMessageJsonCharacters:Math.max(...f.sizes),
    maxAfterHistoryCharacters:Math.max(...f.sizes.slice(before)),
    peak:f.peak,reviews:orders.length,reports:events.length,reportTurns:f.reports.length,
    first24Ms:Math.round(admitted-started),betweenSubmitMs:+enqueueMs.toFixed(2),dispatchThroughDrainMs:Math.round(elapsed)}))
})

test('two queued assignments for a busy member resume the same session in order', {timeout:30000},async t=>{
  const f=await fixture(t)
  f.batches.set('first',[job('first','codex-cli')])
  await f.send('first')
  await f.until('member confirmation',({orders})=>orders[0]?.confirmed===1)
  const member=f.launches[0].task.threadId
  f.batches.set('follow',['second','third'].map(key=>job(key,'codex-cli',{member})))
  await f.send('follow')
  await f.until('same session queue',({orders})=>orders.length===3 && orders.slice(1).every(o=>o.reason))
  assert.equal(f.launches.length,1)
  for(const [i,key] of ['first','second','third'].entries()) {
    await f.until('start '+key,()=>f.launches.length===i+1)
    const {task,release}=f.launches[i]
    assert.equal(task.threadId,member)
    assert.equal(task.resume,i>0)
    assert.ok(task.text.includes('Review '+key))
    release()
  }
  await f.until('three answers',({orders,turns})=>orders.every(o=>o.delivery==='answered') &&
    turns.flatMap(r=>r.events).length===3 && turns.every(r=>r.status==='completed'))
  assert.equal(new Set(f.launches.map(r=>r.task.sessionId)).size,1)
  assert.equal(f.peak.session,1)
})
