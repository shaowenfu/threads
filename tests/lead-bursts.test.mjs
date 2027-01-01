import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {parseCommand} from '../packages/coordinator/src/commands.ts'

const tool=(name,args)=>({name,callId:randomUUID(),arguments:JSON.stringify(args)})
const dispatch=(key,options)=>tool('dispatch',{key,title:key,agent:'codex-cli',mode:'review',
  goal:'Review the sample.',scope:'Synthetic input.',deliverable:'A finding.',acceptance:'Give evidence.',...options})
const conflict=fn=>assert.throws(fn,{status:409})

// Use the real SQLite inbox, scheduler, tool loop and receipts. Only the
// account, model responses and member execution are synthetic.
function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'threads-bursts-'))
  const provider='codex-subscription',profileId=randomUUID(),model='test',sessionId=randomUUID()
  const plans=new Map(),calls=[],reports=[],runs=[]
  const hold=Promise.withResolvers()
  plans.set('hold',()=>hold.promise)
  const fake={id:provider,async *streamTurn({messages,tools}) {
    const last=messages.at(-1)
    if(last.role==='user') calls.push(last.text)
    if(last.role==='assistant') {
      const events=JSON.parse(last.text.slice(last.text.indexOf('[',1)))
      reports.push({events,tools:tools.map(tool=>tool.name)})
      calls.push(events.map(e=>e.eventId))
    }
    const result=await plans.get(last.callId??last.text)?.()
    if(result===false) {
      yield {type:'failed',error:{code:'incomplete_response',message:'Synthetic interruption'}}
      return
    }
    yield {type:'completed',actualModel:model,responseId:randomUUID(),continuation:{},
      toolCalls:result?[result]:[],text:result?'':'Acknowledged.'}
  }}
  const accounts={
    state:()=>({accounts:[{provider,profileId,canInfer:true,status:'ready',models:[{id:model,label:model}]}]}),
    provider:(p,id)=>p===provider && id===profileId?fake:undefined
  }
  const run=async(task,progress,signal,identify)=>{
    identify(randomUUID())
    runs.push(task.messageId)
    return 'Synthetic delivery.'
  }
  let runtime,store,cli,notifications=0
  const changed=()=>{notifications++;runtime.kick()}
  function open() {
    store=openWorkbench(home)
    store.cli.recover()
    cli=createCliRunner(store.cli,run,changed,run,run)
    runtime=createLeadRuntime(store,cli,accounts,changed)
    runtime.start()
  }
  function close() {runtime.close();cli.close();store.close()}
  open()
  t.after(()=>{close();hold.resolve();rmSync(home,{recursive:true,force:true})})
  const projectId=store.action(readRequest({type:'createProject',requestId:randomUUID(),name:'Burst',path:home})).id
  const threadId=store.action(readRequest({type:'inviteMember',requestId:randomUUID(),projectId,
    provider:'antigravity',sessionId}),{path:home,session:{id:sessionId,name:'Synthetic resident'}}).id
  const action=(type,fields)=>runtime.action({type,projectId,version:1,requestId:randomUUID(),...fields})
  action('configure',{version:0,expectedOwner:null,consent:true,config:{provider,profileId,model,
    effort:'default',policy:'auto',maxParallel:2,agents:['codex-cli'],shareReports:true,shareMembers:false,
    residents:[{threadId,provider:'antigravity',sessionId}]}})
  const view=()=>store.lead.view(projectId)
  // No time-based threshold. An unchanged pump pass means all ungated work settled.
  async function settle() {
    for(let n=0;n<150;n++) {
      const before=notifications
      runtime.kick()
      await tick()
      if(before===notifications) return view()
    }
    assert.fail('Scheduler did not drain')
  }
  const burst=count=>Array.from({length:count},()=>store.report({
    provider:'antigravity',sessionId,requestId:randomUUID(),text:'Repeated sample notice.'
  }).id)
  return {action,view,settle,burst,calls,reports,runs,plans,threadId,sessionId,release:hold.resolve,
    send:text=>action('send',{text}),retry:(id,requestId=randomUUID())=>action('retryTurn',{id,requestId,confirm:true}),
    restart(){close();open()},get store(){return store},claim:d=>store.claim(d,runtime.readyToDispatch)}
}

function delivered(f,turns,ids) {
  assert.ok(turns.every(row=>row.status==='completed'))
  assert.deepEqual(f.calls,turns.map(t=>t.input??t.events.map(e=>e.eventId)),'model calls follow durable FIFO')
  assert.deepEqual(f.reports.flatMap(r=>r.events.map(e=>e.eventId)),ids,'exactly once in receipt order')
  assert.ok(f.reports.every(r=>r.events.length>0 && r.events.length<=6 && r.tools.join()==='inspect'))
}

for(const count of [121,282]) {
  test(count+' pending notices leave room for users and drain in FIFO order',async t=>{
    const f=fixture(t)
    f.send('hold')
    await f.settle()
    const ids=f.burst(count)
    // 121 arrives in a single transaction window. 282 would fill 47
    // report turns plus the running input if collection were unbounded.
    if(count===282) await f.settle()
    f.send('first')
    f.send('second')
    const {turns,unbatched}=await f.settle()
    assert.equal(unbatched,count-24)
    assert.deepEqual(turns.map(r=>r.input??r.events.length),['hold',6,6,6,6,'first','second'])
    assert.equal(turns[0].status,'running')
    assert.ok(turns.slice(1).every(r=>r.status==='queued'))
    f.release()
    delivered(f,(await f.settle()).turns,ids)
  })
}

test('a user separates two pending bursts even when earlier notices are still unclaimed on disk',async t=>{
  const f=fixture(t)
  const instant=Date.now()
  t.mock.method(Date,'now',()=>instant)
  const before=f.burst(49)
  f.send('between')
  const after=f.burst(5)
  // Restart before the first scheduled pump. A millisecond timestamp cannot
  // identify the boundary between receipts committed in the same clock tick.
  f.restart()
  const {turns}=await f.settle()
  delivered(f,turns,[...before,...after])
  assert.equal(f.calls.indexOf('between'),4)
  assert.deepEqual(f.calls.slice(-2),[[before.at(-1)],after])
})

test('the 48-turn budget allows reports to make progress under sustained user input',async t=>{
  const f=fixture(t)
  f.send('hold')
  await f.settle()
  for(let i=1;i<46;i++) f.send('user '+i)
  const ids=f.burst(12)
  await f.settle()
  const {turns}=f.view()
  assert.equal(turns.length,48)
  assert.deepEqual(turns.slice(-2).map(t=>t.events.length),[6,6])
  conflict(()=>f.send('overflow'))
  f.release()
  delivered(f,(await f.settle()).turns,ids)
})

test('a late resident answer supplies its final evidence only once after an unknown receipt',async t=>{
  const f=fixture(t)
  f.plans.set('ask',()=>dispatch('ask',{agent:'antigravity',mode:'desktop',member:f.threadId}))
  f.send('ask')
  const {orders:[order]}=await f.settle()
  assert.equal(order.status,'suggested')
  f.action('approve',{ids:[order.id]})
  await f.settle()
  const claimed=f.claim(f.store.pending().find(d=>d.threadId===f.threadId))
  f.send('hold')
  await f.settle()
  assert.ok(f.store.update(claimed,{delivery:'unknown',error:'Synthetic timeout'}))
  const late=f.store.childDelivery(f.sessionId)
  assert.equal(late.messageId,claimed.messageId)
  const reply='UNIQUE_LATE_EVIDENCE'
  assert.ok(f.store.update(late,{delivery:'answered',reply}))
  assert.equal(f.store.update(late,{delivery:'answered',reply}),false)
  f.release()
  const {turns}=await f.settle()
  const events=turns.flatMap(turn=>turn.events)
  assert.deepEqual(events.map(e=>e.kind),['unknown','answered'])
  assert.equal(JSON.stringify(f.reports).split(reply).length-1,1)
  assert.equal(f.reports.flatMap(r=>r.events).find(e=>e.kind==='answered')?.excerpt,reply)
})

test('a failed user turn without committed effects has only one direct retry, including after restart',async t=>{
  const f=fixture(t)
  f.plans.set('transient',()=>false)
  const {id}=f.send('transient')
  assert.equal((await f.settle()).turns[0].status,'failed')
  f.plans.delete('transient')
  const requestId=randomUUID(),receipt=f.retry(id,requestId)
  assert.deepEqual(f.retry(id,requestId),receipt)
  conflict(()=>f.retry(id))
  f.restart()
  assert.deepEqual((await f.settle()).turns.map(t=>t.status),['failed','completed'])
  conflict(()=>f.retry(id))
  assert.deepEqual(f.calls,['transient','transient'])
})

test('a rejected tool recorded in a trace does not count as committed work',async t=>{
  const f=fixture(t)
  f.plans.set('invalid',()=>dispatch('bad',{after:['missing-dependency']}))
  const {id}=f.send('invalid')
  const {turns,orders}=await f.settle()
  assert.equal(turns[0].error.code,'invalid_tool')
  assert.equal(turns[0].traces[0].tools[0].name,'dispatch')
  assert.equal(orders.length,0)
  f.plans.delete('invalid')
  f.retry(id)
  assert.equal((await f.settle()).turns[1].status,'completed')
  assert.deepEqual(f.runs,[])
})

test('restart cannot reclaim orders interrupted on either side of the durable member receipt',async t=>{
  const f=fixture(t)
  const {id}=f.send('interrupted')
  // Stop at the real transaction boundaries, before the scheduled pump runs.
  const data=f.store.lead,lead=f.view().lead
  assert.equal(data.claim(lead).id,id)
  assert.equal(data.claim(lead),undefined)
  data.orders.execute(lead,id,['before','after'].map(key=>{
    const call=dispatch(key)
    return {id:call.callId,command:parseCommand(call,false)}
  }))
  const first=data.orders.take([lead]).job,second=data.orders.take([lead]).job
  assert.equal(data.orders.take([lead]).job,undefined)
  const {receipt}=f.store.cli.request(second.method,second.params)
  f.restart()
  const {orders,turns}=await f.settle()
  assert.equal(turns.find(t=>t.id===id).status,'unknown')
  assert.equal(orders.find(o=>o.id===first.id).state,'unknown')
  const sent=orders.find(o=>o.id===second.id)
  assert.equal(sent.state,'sent')
  assert.equal(sent.messageId,receipt.messageId)
  assert.equal(sent.delivery,'unknown')
  assert.equal(f.calls.includes('interrupted'),false)
  assert.deepEqual(f.runs,[])
})

for(const effect of ['dispatch','proposal']) {
  test('a committed '+effect+' survives interruption without replaying the parent request',async t=>{
    const f=fixture(t)
    if(effect==='proposal') {
      f.plans.set('prepare',()=>dispatch('original',{requireApproval:true}))
      f.send('prepare')
      await f.settle()
    }
    const first=effect==='dispatch'?dispatch('original'):tool('cancel',{key:'original',reason:'Check scope.'})
    f.plans.set('interrupt',()=>first)
    f.plans.set(first.callId,f.plans.get('hold'))
    const {id}=f.send('interrupt')
    const previous=await f.settle()
    assert.equal(previous.turns.find(t=>t.id===id).status,'running')
    assert.equal(previous.orders.length,1)
    if(effect==='proposal') assert.equal(previous.proposals[0].turnId,id)
    else assert.deepEqual(f.runs,[previous.orders[0].messageId])
    f.restart()
    f.release()
    const current=await f.settle()
    assert.equal(current.turns.find(t=>t.id===id).status,'unknown')
    f.plans.set('interrupt',()=>dispatch('different-key'))
    conflict(()=>f.retry(id))
    const after=await f.settle()
    assert.deepEqual(after.orders.map(o=>o.id),previous.orders.map(o=>o.id))
    assert.deepEqual(after.proposals,previous.proposals)
    assert.equal(f.runs.length,effect==='dispatch'?1:0)
    assert.equal(f.calls.filter(value=>value==='interrupt').length,1)
    assert.equal(after.turns.find(t=>t.id===id).hasEffects,1)
    const recap=(extra={})=>f.action('reconcileTurn',{id,confirm:true,...extra})
    conflict(()=>recap({confirm:false}))
    const requestId=randomUUID()
    const requested=recap({requestId})
    assert.deepEqual(recap({requestId}),requested)
    conflict(()=>recap())
    const reread=await f.settle()
    assert.equal(reread.turns.find(t=>t.id===id).retriedBy,requested.id)
    const turn=reread.turns.find(t=>t.id===requested.id)
    assert.equal(turn.origin,'reports')
    assert.equal(turn.input,null)
    const review=f.reports.at(-1)
    assert.deepEqual(review.tools,['inspect'])
    assert.equal(review.events[0].kind,'recovery')
    assert.equal(review.events[0].effects[0].action,effect==='dispatch'?'dispatch':'cancel')
    assert.equal(review.events[0].effects[0].orderId,previous.orders[0].id)
    if(effect==='proposal') assert.equal(review.events[0].effects[0].proposalStatus,'suggested')
    assert.equal(f.runs.length,effect==='dispatch'?1:0)
    assert.equal(f.calls.filter(value=>value==='interrupt').length,1)
  })
}

test('a repeated acknowledgement of an existing order still prevents replay of the user request',async t=>{
  const f=fixture(t)
  const original=dispatch('one',{requireApproval:true})
  f.plans.set('request',()=>original)
  f.send('request')
  const row=(await f.settle()).orders[0]
  const replay=dispatch('one',{requireApproval:true})
  f.plans.set('again',()=>replay)
  f.plans.set(replay.callId,()=>false)
  const {id}=f.send('again')
  const after=await f.settle()
  assert.equal(after.turns.at(-1).status,'failed')
  assert.equal(after.orders.length,1)
  conflict(()=>f.retry(id))
  f.action('reconcileTurn',{id,confirm:true})
  await f.settle()
  assert.equal(f.reports.at(-1).events[0].effects[0].orderId,row.id)
  assert.equal(f.runs.length,0)
})
