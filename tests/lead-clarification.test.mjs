import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {parseClarification} from '../packages/coordinator/src/clarification.ts'

const words='in-your-own-words'
const summary={goal:'private-goal',problem:'private-problem',understanding:'private-scope',questions:['Which variant?']}
const terminology=n=>({concepts:Array.from({length:n},(_,i)=>({term:'Term '+i,meaning:'Meaning '+i,difference:'Contrast '+i}))})
const answer=(value,toolCalls=[])=>({text:JSON.stringify(value),toolCalls})
const call=(name,args={})=>({name,callId:randomUUID(),arguments:JSON.stringify(args)})
const conflict=fn=>assert.throws(fn,{status:409})
const onlyDraft=(request,text)=>{
  assert.deepEqual(request.tools,[])
  assert.deepEqual(request.messages,[{type:'text',role:'user',text}])
}

function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'threads-clarification-'))
  const calls=[],plans=[],runs=[],executed=[]
  const provider='codex-subscription',profileId=randomUUID(),other=randomUUID()
  const fake={id:provider,async *streamTurn({model,messages,tools}) {
    calls.push({model,messages:structuredClone(messages),tools:tools.map(tool=>tool.name)})
    yield {type:'text_delta',text:'unvalidated fragment'}
    const reply=await plans.shift()
    yield {type:'completed',responseId:randomUUID(),actualModel:model,continuation:{},
      text:'Ordinary response',toolCalls:[],...reply}
  }}
  const accounts={
    state:()=>({accounts:[profileId,other].map(id=>({provider,profileId:id,canInfer:true,status:'ready',
      models:['test','next'].map(id=>({id,label:id}))}))}),
    provider:()=>fake
  }
  let runtime,store
  function open() {
    store=openWorkbench(home)
    // Count calls to the actual tool boundary, including read-only lookups.
    const {execute}=store.lead.orders
    store.lead.orders.execute=(...args)=>{executed.push(args[2]);return execute(...args)}
    runtime=createLeadRuntime(store,{request:method=>runs.push(method)},accounts,()=>runtime.kick())
    runtime.start()
  }
  function close() {runtime.close();store.close()}
  open()
  t.after(()=>{close();rmSync(home,{recursive:true,force:true})})
  const projectId=store.action(readRequest({type:'createProject',requestId:randomUUID(),name:'Sample',path:home})).id
  const view=()=>runtime.view(projectId).coordination
  const lead=()=>store.lead.get(projectId)
  const action=(type,fields)=>runtime.action({type,projectId,version:lead()?.version??0,requestId:randomUUID(),...fields})
  const configure=fields=>action('configure',{expectedOwner:lead()?.owner??null,consent:true,config:{
    provider,profileId,model:'test',effort:'default',policy:'auto',maxParallel:2,agents:['codex-cli'],
    shareReports:true,shareMembers:true,shareDetails:true,...fields}})
  configure()
  async function settle() {
    for(let i=0;i<40;i++) {
      await tick()
      const current=view()
      if(current.turns.every(r=>!['queued','running'].includes(r.status))) return current
    }
    assert.fail('Coordinator did not drain')
  }
  return {home,calls,plans,runs,executed,action,view,settle,configure,other,restart(){close();open()},
    send:(text,fields)=>action('send',{text,...fields}).id,
    confirm:(id,fields)=>action('confirmClarification',{id,confirm:true,text:'Final instructions',...fields}).id,
    dismiss:id=>action('dismissClarification',{id,confirm:true}),
    retry:id=>action('retryTurn',{id,confirm:true}).id}
}

test('clarification validates distinct normalized terms, field limits and the question bound',()=>{
  const parse=(kind,value)=>parseClarification(kind,JSON.stringify(value))
  const invalid=(kind,value)=>assert.throws(()=>parse(kind,value),error=>error.detail?.code==='invalid_clarification')
  for(const n of [8,12]) assert.deepEqual(parse('reframe',terminology(n)),{kind:'reframe',...terminology(n)})
  const {concepts}=terminology(8)
  concepts[0]={term:'a'.repeat(160),meaning:'b'.repeat(800),difference:'c'.repeat(800)}
  assert.deepEqual(parse('reframe',{concepts}).concepts,concepts)
  for(const n of [7,13]) invalid('reframe',terminology(n))
  for(const fields of [{term:' ＴＥＲＭ　０ '},{term:'t E r M 0'},{meaning:' '},{difference:''},
    {term:'Term\u200b0'},{term:'\u200b'},{term:'\ud800'},{meaning:'\u2060'},{difference:'\udfff'},
    {term:'a'.repeat(161)},{difference:'b'.repeat(801)},{meaning:'c'.repeat(801)},{extra:true}]) {
    const value=terminology(8)
    Object.assign(value.concepts[7],fields)
    invalid('reframe',value)
  }
  assert.equal(parse(words,{...summary,questions:Array(4).fill('Why?')}).questions.length,4)
  for(const fields of [{goal:null},{problem:' '},{understanding:undefined},{questions:Array(5).fill('?')},
    {questions:['\u0001']},{questions:['?'.repeat(601)]},{execute:true}]) invalid(words,{...summary,...fields})
})

test('neither discussion mode runs any tool, including inspect, even with auto dispatch enabled',async t=>{
  const f=fixture(t)
  const job={key:'sample',title:'Check',agent:'codex-cli',mode:'review',goal:'Review',scope:'Sample',
    deliverable:'Evidence',acceptance:'Report'}
  for(const [kind,value] of [[words,summary],['reframe',terminology(8)]]) {
    for(const tool of [call('inspect'),call('dispatch',job),call('dispatch',{...job,agent:'agy-cli'}),
      call('cancel',{key:'sample',reason:'Test'}),call('archive',{key:'sample',reason:'Test'}),call('other')]) {
      f.plans.push(answer(value,[tool]))
      const id=f.send('Execute immediately.',{clarification:kind})
      const turn=(await f.settle()).turns.at(-1)
      onlyDraft(f.calls.at(-1),'Execute immediately.')
      assert.equal(turn.error.code,'invalid_tool')
      assert.equal(turn.clarification.answer,null)
      assert.equal(turn.output,null)
      conflict(()=>f.confirm(id))
      f.dismiss(id)
    }
  }
  assert.equal(f.calls.length,12)
  assert.deepEqual([f.executed,f.runs,f.view().orders,f.view().proposals],[[],[],[],[]])
})

test('revision, replace and switching modes invalidate old tabs; only explicit confirmation posts once',async t=>{
  const f=fixture(t)
  assert.throws(()=>f.send('/reframe'),{status:400})
  f.plans.push(answer(summary),answer(terminology(12)),answer(summary))
  const first=f.send('/in-your-own-words private-start')
  conflict(()=>f.confirm(first))
  conflict(()=>f.dismiss(first))
  await f.settle()
  conflict(()=>f.send('Ordinary followup'))
  conflict(()=>f.send('New draft',{clarification:words}))
  const second=f.send('/REFRAME private-amendment',{clarifyFrom:first})
  const terms=(await f.settle()).turns.at(-1)
  assert.deepEqual(terms.clarification.answer,{kind:'reframe',...terminology(12)})
  onlyDraft(f.calls[1],'private-start\n\n补充说明\nprivate-amendment')
  conflict(()=>f.confirm(second))
  conflict(()=>f.send('Stale edit',{clarifyFrom:first,clarification:words}))
  const last=f.send('private-replacement',{clarification:words,replaceDraft:true,clarifyFrom:second})
  const {turns}=await f.settle()
  onlyDraft(f.calls[2],'private-replacement')
  assert.deepEqual(turns.map(r=>r.clarification.previousId),[null,first,second])
  assert.deepEqual(turns.map(r=>r.clarification.state),['continued','continued','open'])
  assert.deepEqual(turns[2].clarification.answer,{kind:words,...summary})
  conflict(()=>f.dismiss(second))
  conflict(()=>f.confirm(first))
  conflict(()=>f.confirm(last,{confirm:false}))
  conflict(()=>f.confirm(last,{text:' /reframe try again'}))
  assert.throws(()=>f.confirm(last,{text:' '}),{status:400})
  const requestId=randomUUID(),confirmed=f.confirm(last,{requestId})
  f.restart()
  assert.equal(f.confirm(last,{requestId}),confirmed)
  conflict(()=>f.confirm(last,{requestId,text:'Changed'}))
  conflict(()=>f.confirm(last))
  const result=await f.settle()
  assert.equal(result.clarification,undefined)
  assert.equal(result.turns[2].clarification.confirmedTurn,confirmed)
  assert.equal(result.turns[3].input,'Final instructions')
  assert.equal(result.turns[3].clarification,undefined)
  assert.equal(f.calls.length,4)
  assert.ok(f.calls[3].tools.includes('dispatch'))
  assert.doesNotMatch(JSON.stringify(f.calls[3].messages),/private-/u)
})

test('stale model and pinned requirements require a fresh restatement even after restart',async t=>{
  const f=fixture(t)
  const gate=Promise.withResolvers()
  f.plans.push(answer(summary),gate.promise,answer(summary))
  const first=f.send('/in-your-own-words private-draft')
  await f.settle()
  conflict(()=>f.configure({profileId:f.other}))
  f.configure({model:'next'})
  f.restart()
  conflict(()=>f.confirm(first))
  const second=f.send('Repeat',{clarification:words,clarifyFrom:first})
  await tick()
  assert.equal(f.view().turns.at(-1).status,'running')
  assert.equal(f.view().turns.at(-1).partial,'')
  conflict(()=>f.confirm(second))
  f.action('saveGuide',{confirm:true,guideVersion:0,goal:'Pinned constraint',constraints:'',acceptance:''})
  gate.resolve(answer(summary))
  await f.settle()
  f.restart()
  conflict(()=>f.confirm(second))
  const fresh=f.send('Recheck',{clarification:words,clarifyFrom:second})
  await f.settle()
  onlyDraft(f.calls[2],'private-draft\n\n补充说明\nRepeat\n\n补充说明\nRecheck')
  assert.equal(f.calls[2].model,'next')
  f.confirm(fresh)
  await f.settle()
  assert.equal(f.calls.length,4)
  assert.match(JSON.stringify(f.calls[3].messages),/Pinned constraint/u)
})

test('failed clarification remains read-only on retry; dismissal never posts the draft',async t=>{
  const f=fixture(t)
  f.plans.push(answer(terminology(7)),answer(terminology(8)))
  const bad=f.send('/reframe private-draft')
  const failed=(await f.settle()).turns[0]
  assert.equal(failed.error.code,'invalid_clarification')
  assert.equal(failed.clarification.answer,null)
  f.restart()
  conflict(()=>f.confirm(bad))
  const retry=f.retry(bad)
  conflict(()=>f.retry(bad))
  const restored=(await f.settle()).turns.at(-1)
  assert.equal(restored.clarification.previousId,bad)
  assert.equal(restored.clarification.answer.concepts.length,8)
  onlyDraft(f.calls[1],'private-draft')
  f.dismiss(retry)
  f.restart()
  const result=await f.settle()
  assert.equal(result.clarification,undefined)
  assert.equal(result.turns.at(-1).clarification.state,'dismissed')
  assert.equal(f.calls.length,2)
  assert.deepEqual(f.executed,[])
})

test('a correction cancels its unclaimed predecessor and only the cumulative draft reaches the model',async t=>{
  const f=fixture(t)
  f.action('holdProject')
  const first=f.send('/reframe initial')
  const previous=f.view().projectPause.stamp
  const last=f.send('correction',{clarification:words,clarifyFrom:first})
  const {turns,projectPause}=f.view()
  assert.deepEqual(turns.map(r=>[r.id,r.status]),[[first,'cancelled'],[last,'queued']])
  assert.equal(projectPause.users,1)
  conflict(()=>f.action('continueProject',{stamp:previous,confirm:true}))
  conflict(()=>f.retry(first))
  f.restart()
  f.plans.push(answer(summary))
  f.action('continueProject',{stamp:f.view().projectPause.stamp,confirm:true})
  const result=await f.settle()
  assert.equal(f.calls.length,1)
  onlyDraft(f.calls[0],'initial\n\n补充说明\ncorrection')
  assert.equal(result.clarification.id,last)
  assert.equal(result.clarification.status,'completed')
})

test('withdrawal and dismissal leave no earlier drafts to send after restart and resume',async t=>{
  const f=fixture(t)
  f.action('holdProject')
  const first=f.send('/in-your-own-words withdrawn')
  const second=f.send('more',{clarification:words,clarifyFrom:first})
  const last=f.send('replacement',{clarification:words,clarifyFrom:second,replaceDraft:true})
  f.action('stop',{id:last})
  f.dismiss(last)
  f.restart()
  f.action('continueProject',{stamp:f.view().projectPause.stamp,confirm:true})
  const result=await f.settle()
  assert.deepEqual(f.calls,[])
  assert.equal(result.clarification,undefined)
  assert.deepEqual(result.turns.map(r=>r.status),['cancelled','cancelled','cancelled'])
  conflict(()=>f.retry(first))
  conflict(()=>f.retry(last))
})

test('recovery cancels only queued drafts already superseded or dismissed',async t=>{
  const f=fixture(t)
  f.plans.push(answer(summary))
  const history=f.send('/in-your-own-words historical')
  await f.settle()
  f.dismiss(history)
  f.action('holdProject')
  const ordinary=f.send('ordinary')
  const old=f.send('/reframe superseded')
  const removed=f.send('withdrawn',{clarification:words,clarifyFrom:old,replaceDraft:true})
  f.action('stop',{id:removed})
  f.dismiss(removed)
  const latest=f.send('/in-your-own-words latest')
  // Simulate inconsistent queue flags without changing the discussion history.
  const db=new DatabaseSync(join(f.home,'workbench.sqlite'))
  try {
    const update=db.prepare("UPDATE lead_turns SET status='queued' WHERE id IN (?,?) AND status='cancelled'")
    assert.equal(update.run(old,removed).changes,2)
  } finally {db.close()}
  f.restart()
  const {turns,projectPause}=f.view()
  assert.deepEqual(turns.map(r=>[r.id,r.status,r.clarification?.state]),[
    [history,'completed','dismissed'],[ordinary,'queued',undefined],[old,'cancelled','continued'],
    [removed,'cancelled','dismissed'],[latest,'queued','open']])
  f.plans.push({},answer(summary))
  f.action('continueProject',{stamp:projectPause.stamp,confirm:true})
  await f.settle()
  f.restart()
  assert.equal((await f.settle()).clarification.id,latest)
  assert.deepEqual(f.calls.map(c=>c.messages.at(-1).text),['historical','ordinary','latest'])
  onlyDraft(f.calls.at(-1),'latest')
})

test('an oversized correction leaves the draft intact; restart and retry cannot promote it to ordinary work',async t=>{
  const f=fixture(t)
  const gate=Promise.withResolvers()
  f.plans.push(answer(summary),gate.promise,answer(summary))
  const original='a'.repeat(32000)
  const first=f.send(original,{clarification:words})
  await f.settle()
  conflict(()=>f.send('extra',{clarification:words,clarifyFrom:first}))
  assert.equal(f.view().clarification.draft,original)
  const editing=f.send('shorter',{clarification:words,clarifyFrom:first,replaceDraft:true})
  await tick()
  assert.equal(f.view().turns.at(-1).status,'running')
  f.restart()
  gate.resolve(answer(summary,[call('inspect')]))
  const {turns}=await f.settle()
  assert.equal(turns.at(-1).status,'unknown')
  assert.equal(f.calls.length,2)
  conflict(()=>f.confirm(editing))
  conflict(()=>f.send('Start anyway'))
  const retry=f.retry(editing)
  const restored=(await f.settle()).turns.at(-1)
  assert.equal(restored.id,retry)
  assert.equal(restored.clarification.kind,words)
  onlyDraft(f.calls[2],'shorter')
  assert.deepEqual(f.executed,[])
})

test('ordinary history and opening request excerpts skip discussion inputs and answers',async t=>{
  const f=fixture(t)
  f.plans.push(answer(summary))
  const hidden=f.send('/in-your-own-words private-opening')
  await f.settle()
  f.dismiss(hidden)
  const first=f.send('Public opening')
  await f.settle()
  f.plans.push(answer(summary))
  const later=f.send('/in-your-own-words private-later')
  await f.settle()
  onlyDraft(f.calls.at(-1),'private-later')
  f.dismiss(later)
  for(let i=1;i<=10;i++) f.send('Ordinary '+i)
  await f.settle()
  const ordinary=f.calls.filter(request=>request.tools.length)
  assert.equal(ordinary.length,11)
  assert.doesNotMatch(JSON.stringify(ordinary),/private-|Which variant/u)
  const snapshot=ordinary.at(-1).messages.at(-2).text
  const data=JSON.parse(snapshot.slice(snapshot.indexOf('{')))
  assert.deepEqual(data.firstCompletedUserRequest,{turn:first,excerpt:'Public opening'})
  assert.equal(data.lastCompletedUserRequest.excerpt,'Ordinary 9')
})
