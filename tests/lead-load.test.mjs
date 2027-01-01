import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {openWorkbench} from '../apps/web/src/workbench-store.ts'
import {parseCommand} from '../packages/coordinator/src/commands.ts'

const agents=['codex-cli','agy-cli','claude-cli']
const model='test',provider='codex-subscription'
const job=(key,agent,extra={})=>({
  key,title:key,agent,mode:'review',goal:'Review '+key,scope:'Only the supplied sample.',
  deliverable:'A short note.',acceptance:'Include one observable result.',...extra,
})

// Reproduce with Node 24: node --test --test-isolation=none tests/lead-load.test.mjs
// Use the midpoint median and nearest-rank p95. Latencies include the real
// SQLite transactions and scheduler work, but never a live model or browser.
const round=n=>Number(n.toFixed(2))
function distribution(values) {
  assert.ok(values.length && values.every(n=>Number.isFinite(n) && n>=0))
  const sorted=values.toSorted((a,b)=>a-b)
  const n=sorted.length
  return {n,min:round(sorted[0]),median:round((sorted[Math.floor((n-1)/2)]+sorted[Math.floor(n/2)])/2),
    p95:round(sorted[Math.ceil(.95*n)-1]),max:round(sorted.at(-1))}
}

// Observe successful commits without changing the queue or using its wall
// clock timestamps. execute commits one batch; take claims one eligible order.
function observeOrders(t,orders) {
  const queued=new Map(),claimed=new Map()
  const {execute,take}=orders
  t.mock.method(orders,'execute',(...args)=>{
    const results=execute(...args)
    const at=performance.now()
    for(const row of results) if(row.status==='queued' && !queued.has(row.id)) queued.set(row.id,at)
    return results
  })
  t.mock.method(orders,'take',(...args)=>{
    const result=take(...args)
    if(result.job) claimed.set(result.job.id,performance.now())
    return result
  })
  return {queued,claimed,visible:new Map(),events:new Map(),reported:new Map()}
}

// The workbench, SQLite transactions, scheduler and Coordinator loop are real.
// Only model turns and CLI processes are replaced. Gates, not sleeps, determine
// when a member completes so slow and fast machines see the same workload.
async function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'threads-lead-load-'))
  const store=openWorkbench(home)
  const marks=observeOrders(t,store.lead.orders)
  const projectId=store.state().projects[0].id
  const profileId=randomUUID(),otherProfile=randomUUID()
  const launches=[],running=new Set(),peak={project:0,agent:0,model:0,session:0,lead:0}
  const batches=new Map(),gates=new Map(),users=[],reports=[],sizes=[],lookup={}
  let runtime,leadCalls=0
  const changed=()=>runtime?.kick()
  const simulate=agent=>(task,progress,signal,identify)=>{
    const startedAt=performance.now()
    if(identify) identify(task.resume?task.sessionId:randomUUID())
    progress('agent','Synthetic member ready')
    const gate=Promise.withResolvers()
    const run={agent,task,startedAt,release:reply=>{
      run.releasedAt??=performance.now()
      gate.resolve(typeof reply==='string'?reply:'Evidence for '+task.messageId)
    }}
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
      const receivedAt=performance.now()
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
          if(label==='inspect-task') {
            lookup.snapshot=turn.messages.at(-2).text
            lookup.callId=randomUUID()
          }
          jobs=batches.get(label)??[]
        } else if(last.role==='assistant') {
          const events=JSON.parse(last.text.slice(last.text.indexOf('[',1)))
          for(const event of events) marks.reported.set(event.messageId,receivedAt)
          reports.push({events,tools:turn.tools.map(tool=>tool.name)})
        } else if(last.type==='tool_result' && last.callId===lookup.callId) {
          lookup.result=JSON.parse(last.output)
        }
        const toolCalls=jobs.map(spec=>({name:'dispatch',callId:randomUUID(),arguments:JSON.stringify(spec)}))
        if(last.role==='user' && last.text==='inspect-task') {
          toolCalls.push({name:'inspect',callId:lookup.callId,arguments:JSON.stringify(lookup.args)})
        }
        yield {type:'completed',responseId:randomUUID(),actualModel:model,continuation:{},toolCalls,
          text:toolCalls.length?'':text,opaqueCharacters:JSON.stringify(toolCalls).length}
      } finally {leadCalls--}
    },
  }
  const accounts={
    state:()=>({accounts:[profileId,otherProfile].map(profileId=>({
      provider,profileId,status:'ready',canInfer:true,models:[{id:model,label:model}]
    }))}),
    provider:(id,profile)=>id===provider && [profileId,otherProfile].includes(profile)?fakeProvider:undefined,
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
    config:{provider,profileId,model,effort:'default',policy:'auto',maxParallel:24,agents,shareReports:true,shareMembers:true,shareDetails:true}})
  // Sample the review receipt and its corresponding report event separately.
  // The 5 ms polling interval and view construction are included, so these
  // are upper bounds on local visibility. No network or browser is involved.
  function view() {
    const state=runtime.view(projectId).coordination
    const at=performance.now()
    for(const row of state.orders) {
      if(row.status==='review' && !marks.visible.has(row.messageId)) marks.visible.set(row.messageId,at)
    }
    for(const turn of state.turns) for(const {messageId} of turn.events) {
      if(!marks.events.has(messageId)) marks.events.set(messageId,at)
    }
    return state
  }
  const lead=()=>store.lead.get(projectId)
  const act=(type,fields)=>runtime.action({type,projectId,version:lead().version,requestId:randomUUID(),...fields})
  const send=(text,requestId=randomUUID())=>act('send',{requestId,text})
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
  const inspect=(scope,before)=>store.lead.orders.inspect(store.lead.get(projectId),undefined,undefined,scope,before)
  async function query(args) {
    lookup.args=args
    lookup.result=undefined
    const receipt=await send('inspect-task')
    await until('inspect task',({turns})=>turns.find(t=>t.id===receipt.id)?.status==='completed')
    return lookup.result
  }
  const read=(args,identity=lead())=>store.lead.orders.inspect(identity,args.key,undefined,undefined,undefined,args.field,args.offset)
  return {runtime,projectId,send,until,view,launches,running,peak,batches,gates,users,reports,sizes,marks,lookup,inspect,
    act,lead,read,query,home,otherProfile}
}

function metrics(f,orders,waiting) {
  const {queued,claimed,visible,events,reported}=f.marks
  const runs=new Map(f.launches.map(r=>[r.task.messageId,r]))
  for(const entries of [queued,claimed,runs,visible,events,reported]) assert.equal(entries.size,orders.length)
  const rows=orders.map(({id,messageId})=>{
    const {startedAt,releasedAt}=runs.get(messageId)
    const queuedAt=queued.get(id),claimedAt=claimed.get(id)
    const visibleAt=visible.get(messageId),eventAt=events.get(messageId),reportedAt=reported.get(messageId)
    // The explicit hold keeps the Coordinator busy until all 36 deliveries
    // are visible. Only the subsequent model calls consume these events.
    assert.ok(queuedAt<=claimedAt && claimedAt<=startedAt && startedAt<=releasedAt &&
      releasedAt<=visibleAt && visibleAt<=eventAt && eventAt<=reportedAt)
    return {queuedAt,startedAt,delayed:waiting.has(id),wait:claimedAt-queuedAt,
      launch:startedAt-claimedAt,view:visibleAt-releasedAt,event:eventAt-releasedAt,model:reportedAt-releasedAt}
  })
  const initial=rows.filter(r=>!r.delayed),delayed=rows.filter(r=>r.delayed)
  assert.equal(initial.length,24)
  assert.equal(delayed.length,12)
  const firstQueued=Math.min(...rows.map(r=>r.queuedAt))
  // Dispatch rate runs from first batch commit to final runner entry. The
  // full 36 include the intentional hold of the first 24 capacity slots.
  const rate=group=>round(group.length*1000/(Math.max(...group.map(r=>r.startedAt))-firstQueued))
  return {queueWaitMs:distribution(rows.map(r=>r.wait)),initial24WaitMs:distribution(initial.map(r=>r.wait)),
    delayed12WaitMs:distribution(delayed.map(r=>r.wait)),claimToRunnerMs:distribution(rows.map(r=>r.launch)),
    finishToProjectViewMs:distribution(rows.map(r=>r.view)),finishToEventViewMs:distribution(rows.map(r=>r.event)),
    finishToModelMs:distribution(rows.map(r=>r.model)),
    dispatchPerSecond:{initial24:rate(initial),all36:rate(rows)}}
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
  assert.deepEqual(pending.map(row=>row.input??row.events.length),['hold',6,6,6,6,'between','after'])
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
  const timing=metrics(f,orders,new Set(queued.map(o=>o.id)))
  t.diagnostic(JSON.stringify({historyCharacters:stored,maxMessageJsonCharacters:Math.max(...f.sizes),
    maxAfterHistoryCharacters:Math.max(...f.sizes.slice(before)),
    peak:f.peak,reviews:orders.length,reports:events.length,reportTurns:f.reports.length,
    first24Ms:Math.round(admitted-started),betweenSubmitMs:round(enqueueMs),dispatchThroughDrainMs:Math.round(elapsed),
    ...timing}))

  // The bounded snapshot no longer lists the earliest key. Exercise the
  // actual model tool loop after timing to check retrieval by its stable key.
  await f.query({key:'review-0'})
  assert.ok(!f.lookup.snapshot.includes('review-0'))
  assert.equal(f.lookup.result.key,'review-0')
  assert.equal(f.lookup.result.excerpt,'Evidence for '+orders.find(o=>o.key==='review-0').messageId)
  const snapshot=JSON.parse(f.lookup.snapshot.slice(f.lookup.snapshot.indexOf('{')))
  assert.ok(snapshot.firstCompletedUserRequest.excerpt.startsWith('history-0'))
  assert.ok(snapshot.firstCompletedUserRequest.truncated)
  assert.equal(snapshot.firstCompletedUserRequest.turn,turns[0].id)
  assert.ok(JSON.stringify(snapshot).length<=18000)
  assert.equal(snapshot.lastCompletedUserRequest.excerpt,'after')
  assert.equal(snapshot.counts.reported,36)
  for(const scope of ['tasks','members']) {
    const seen=new Set()
    let cursor
    do {
      const page=f.inspect(scope,cursor)
      assert.equal(page.total,36)
      assert.ok(page[scope].length>0 && page[scope].length<=12)
      assert.ok(JSON.stringify(page).length<=6000)
      for(const item of page[scope]) {
        assert.ok(!seen.has(item.id))
        seen.add(item.id)
      }
      cursor=page.nextBefore
    } while(cursor)
    assert.equal(seen.size,36)
    assert.deepEqual(f.inspect(scope,randomUUID()),{status:'missing'})
  }
  assert.equal(f.launches.length,36)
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
  const result=await f.query({key:'third'})
  assert.equal(result.member,member)
  const snapshot=JSON.parse(f.lookup.snapshot.slice(f.lookup.snapshot.indexOf('{')))
  assert.ok(snapshot.members.some(m=>m.id===member && m.busy))
  for(const key of ['first','second','third']) {
    const task=snapshot.tasks.find(row=>row.key===key)
    assert.equal(task.member,member)
    assert.equal(task.agent,'codex-cli')
    assert.equal(task.mode,'review')
  }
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

test('inspect pages reconstruct only the current assignment and its reply through the model loop',async t=>{
  const f=await fixture(t)
  const key='long'
  const fields={goal:'\u0001🧪'.repeat(1300),scope:'样本'.repeat(900),
    deliverable:'清单'.repeat(550),acceptance:'核验'.repeat(720)}
  const report='界🧪"\n\\\u0002'.repeat(2400)
  f.batches.set('start',[job(key,'codex-cli',fields)])
  await f.send('start')
  await f.until('first launch',()=>f.launches.length===1)
  assert.ok(!(await f.query({key,field:'report'})).text)
  f.launches[0].release(report)
  const received=()=>f.until('answer',({orders,turns})=>orders.at(-1).status==='review' && turns.every(r=>r.status==='completed'))
  await received()
  const summary=await f.query({key})
  assert.deepEqual(summary.truncatedFields,['goal','acceptance','report'])
  assert.ok(fields.goal.startsWith(summary.goal) && report.startsWith(summary.excerpt))
  assert.ok(JSON.stringify(summary).length<6000)
  assert.ok(!Object.hasOwn(summary,'text'))
  async function readAll(field,source,version=1) {
    let offset=0,joined='',pages=0
    for(;;) {
      const page=await f.query({key,field,offset})
      assert.equal(page.offset,offset)
      assert.equal(page.field,field)
      assert.equal(page.version,version)
      assert.equal(page.runId,f.view().orders.at(-1).messageId)
      assert.ok(page.text.length>0 && page.text.isWellFormed())
      assert.ok(JSON.stringify(page).length<6000)
      joined+=page.text
      pages++
      if(!page.truncated) {
        assert.equal(page.nextOffset,undefined)
        break
      }
      offset+=Array.from(page.text).length
      assert.equal(page.nextOffset,offset)
      assert.ok(offset<Array.from(source).length)
    }
    assert.equal(joined,source)
    return pages
  }
  for(const [field,value] of Object.entries(fields)) await readAll(field,value)
  assert.ok(await readAll('report',report)>2)
  const first=f.view().orders[0]
  const revised='Revised only. '+'新要求🧪'.repeat(1900)
  const ids={id:first.id,messageId:first.messageId}
  f.act('revise',{...ids,taskVersion:1,text:revised})
  assert.equal((await f.query({key,field:'report'})).status,'stale')
  assert.equal((await f.query({key,field:'goal'})).status,'stale')
  f.act('retry',{...ids,confirm:true,taskVersion:2,text:'Follow the revision.'})
  await f.until('second launch',()=>f.launches.length===2)
  f.launches[1].release('Fresh evidence')
  await received()
  assert.ok(await readAll('goal',revised,2)>1)
  await readAll('report','Fresh evidence',2)
  const updated=await f.query({key})
  assert.equal(updated.revised,true)
  assert.equal(updated.acceptance,undefined)
  assert.equal((await f.query({key,field:'acceptance'})).status,'unavailable')
  assert.equal(f.launches.length,2)
})

test('field reads reject ambiguous selectors, invalid cursors and expired grants',async t=>{
  const f=await fixture(t)
  const key='isolated',args={key,field:'report'}
  const parse=params=>parseCommand({name:'inspect',callId:'inspect',arguments:JSON.stringify(params)},true)
  const invalid=err=>err.detail?.code==='invalid_tool'
  assert.deepEqual(parse({...args,offset:0}),{type:'inspect',...args,offset:0})
  for(const params of [{field:'goal'},{key,offset:1},{key,field:'title'},{...args,before:'x'},
    {...args,scope:'members'},...[-1,1.5,'1',null,2**53].map(offset=>({...args,offset}))]) {
    assert.throws(()=>parse(params),invalid)
  }
  f.batches.set('start',[job(key,'codex-cli')])
  await f.send('start')
  await f.until('launch',()=>f.launches.length===1)
  f.launches[0].release('Private test evidence')
  await f.until('answer',({orders,turns})=>orders[0].status==='review' && turns.every(r=>r.status==='completed'))
  const lead=f.lead(),row=f.view().orders[0]
  assert.equal(f.read(args).text,'Private test evidence')
  assert.throws(()=>f.read({...args,offset:999}),invalid)
  for(const change of [{owner:randomUUID()},{projectId:randomUUID()},{profileId:f.otherProfile},{active:false}]) {
    assert.ok(!f.read(args,{...lead,...change}).text)
  }
  const configure=change=>f.act('configure',{expectedOwner:lead.owner,consent:true,config:{...lead,...change}})
  configure({shareDetails:false})
  assert.equal((await f.query(args)).status,'withheld')
  assert.ok(!f.read(args,{...f.lead(),shareDetails:true}).text)
  assert.equal((await f.query({key})).excerpt,'Private test evidence')
  configure({agents:[]})
  assert.equal((await f.query(args)).status,'withheld')
  assert.ok(!f.read(args,lead).text)
  configure({agents})
  // Simulate a changed native binding in this temporary database only.
  const copy=new DatabaseSync(join(f.home,'workbench.sqlite'))
  try {
    const bind=copy.prepare('UPDATE child_bindings SET session_id=? WHERE thread_id=?')
    bind.run(randomUUID(),row.threadId)
    assert.equal((await f.query(args)).status,'stale')
    bind.run(f.launches[0].task.sessionId,row.threadId)
  } finally {copy.close()}
  f.act('review',{id:row.id,messageId:row.messageId,taskVersion:1,text:'Verified',verdict:'accept'})
  const previous=f.lead()
  configure({profileId:f.otherProfile})
  assert.equal((await f.query(args)).status,'missing')
  assert.ok(!f.read(args,previous).text)
})
