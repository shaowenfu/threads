import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {readConfig} from '../apps/web/src/lead-store.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

const provider='codex-subscription'
const conflict=fn=>assert.throws(fn,{status:409})
const job=(key,member)=>({key,title:key,agent:'codex-cli',mode:'review',goal:'Review '+key,
  scope:'The supplied example.',deliverable:'A short report.',acceptance:'Cite one finding.',member})
const ids=row=>({id:row.id,messageId:row.messageId,taskVersion:row.version})

test('project settings retain explicit floating model IDs and reject malformed aliases',()=>{
  const config={provider:'openrouter',profileId:randomUUID(),model:'~example/latest',effort:'max',
    policy:'confirm',maxParallel:2,agents:[],shareReports:false,shareMembers:false,shareDetails:false}
  assert.deepEqual(readConfig(config),config)
  for(const model of ['~','bad~alias','~~example','~x y','~'+'a'.repeat(200)]) {
    assert.throws(()=>readConfig({...config,model}),{status:400})
  }
})

// Use a real scheduler and reopen the same private database on restart. Only
// the two account identities, model responses and member processes are fake.
function fixture(t,options={}) {
  const home=mkdtempSync(join(tmpdir(),'threads-lead-guards-'))
  const profileId=randomUUID(),other=randomUUID()
  const config={provider,profileId,model:'test',effort:'default',maxParallel:1,policy:'auto',
    agents:['codex-cli'],shareReports:false,shareMembers:false,...options}
  const workers=[],calls=[],plans=new Map(),gates=new Map()
  let runtime,cli,store,projectId,notifications=0,online=true
  let models=[{id:'test',label:'Test'},{id:'next',label:'Next'}]
  function changed() {
    notifications++
    runtime.kick()
  }
  function run(task,progress,signal,identify) {
    identify(task.resume?task.sessionId:randomUUID())
    progress('agent','Synthetic test session')
    const gate=Promise.withResolvers()
    const finish=()=>gate.resolve('Checked '+task.messageId)
    workers.push({task,finish})
    signal.addEventListener('abort',finish,{once:true})
    return gate.promise
  }
  const model={
    id:provider,
    async *streamTurn(turn) {
      const last=turn.messages.at(-1)
      const input=last.role==='user'?last.text:undefined
      calls.push({input,profileId:turn.profileId,model:turn.model,messages:turn.messages.slice()})
      if(gates.has(input)) await gates.get(input).promise
      if(input==='uncertain') {
        yield {type:'failed',error:{code:'delivery_unknown',message:'Synthetic provider interruption'}}
        return
      }
      const toolCalls=(plans.get(input)??[]).map(spec=>({
        name:'dispatch',callId:randomUUID(),arguments:JSON.stringify(spec)
      }))
      const reply=last.role==='assistant'?'A synthetic report summary.':'Acknowledged.'
      yield {type:'completed',responseId:randomUUID(),actualModel:turn.model,continuation:{},
        toolCalls,text:toolCalls.length?'':reply}
    }
  }
  const accounts={
    state:()=>({accounts:(online?[profileId,other]:[other]).map(id=>({
      profileId:id,provider,canInfer:true,status:'ready',models
    }))}),
    provider:(p,id)=>p===provider && (id===other || (online && id===profileId))?model:undefined
  }
  function open() {
    store=openWorkbench(home)
    projectId=store.state().projects[0].id
    cli=createCliRunner(store.cli,run,changed,run,run)
    runtime=createLeadRuntime(store,cli,accounts,changed)
    runtime.start()
  }
  function close() {
    runtime.close()
    cli.close()
    store.close()
  }
  open()
  t.after(()=>{
    close()
    for(const gate of gates.values()) gate.resolve()
    rmSync(home,{recursive:true,force:true})
  })
  const view=()=>store.lead.view(projectId)
  const action=(type,fields={})=>runtime.action({type,requestId:randomUUID(),projectId,
    version:store.lead.get(projectId)?.version??0,...fields})
  const configure=(fields={},queueStamp)=>action('configure',{expectedOwner:store.lead.get(projectId)?.owner??null,
    config:{...config,...fields},consent:true,queueStamp})
  const direct=(type,fields)=>store.action(readRequest({requestId:randomUUID(),projectId,type,...fields}))
  function send(text,jobs=[]) {
    plans.set(text,jobs)
    return action('send',{text})
  }
  // All fixture I/O completes in microtasks unless explicitly gated. Wait for
  // a whole scheduler pass with no changes instead of sleeping for a duration.
  async function settle() {
    for(let pass=0;pass<100;pass++) {
      const before=notifications
      runtime.kick()
      await tick()
      if(before===notifications) return view()
    }
    assert.fail('Coordinator continued scheduling without new input')
  }
  async function delivered(key='first',member) {
    send(key,[job(key,member)])
    const {orders}=await settle()
    assert.equal(orders.at(-1).status,'running')
    workers.at(-1).finish()
    const row=(await settle()).orders.at(-1)
    assert.equal(row.status,'review')
    return row
  }
  const accept=row=>action('review',{...ids(row),verdict:'accept',text:'Finding verified.'})
  configure()
  return {action,configure,direct,send,settle,delivered,accept,workers,calls,profileId,other,view,home,
    get store(){return store},get projectId(){return projectId},
    claim(d){return store.claim(d,runtime.readyToDispatch)},
    lead:()=>runtime.view(projectId).lead,
    restart(){close();open()},
    catalog(value){models=value;runtime.kick()},
    connect(value){online=value;runtime.kick()},
    hold(text){const gate=Promise.withResolvers();gates.set(text,gate);return gate.resolve}}
}

function resident(f,provider='antigravity',sessionId=randomUUID(),name='Original member') {
  const path=f.store.location(f.projectId)
  const id=f.store.action(readRequest({type:'inviteMember',requestId:randomUUID(),projectId:f.projectId,provider,sessionId}),
    {path,session:{id:sessionId,name}}).id
  const grant={threadId:id,provider,sessionId}
  return {grant,sessionId,
    job:key=>({...job(key,id),agent:provider,mode:'desktop'}),
    unbind:()=>f.direct('bindThread',{threadId:id,expectedSessionId:sessionId,expectedProvider:provider,sessionId:null}),
    pending:()=>f.store.pending().find(d=>d.sessionId===sessionId),
    chat:text=>f.direct('sendThread',{...grant,text,mode:'queue'})}
}

async function scheduleResident(f,member,key='task') {
  f.send(key,[member.job(key)])
  const suggestion=(await f.settle()).orders.at(-1)
  assert.equal(suggestion.status,'suggested')
  f.action('approve',{ids:[suggestion.id]})
  const r=(await f.settle()).orders.at(-1)
  assert.equal(r.status,'scheduled')
  assert.equal(f.store.outgoing(r.messageId),suggestion.dispatchText)
  return r
}

test('desktop grants are per binding and reject implicit scope, CLI privileges and duplicate targets',async t=>{
  const f=fixture(t),m=resident(f),foreign=resident(f,'codex-desktop')
  const other={...m.grant,sessionId:foreign.sessionId}
  conflict(()=>f.configure({residents:[other]}))
  conflict(()=>f.configure({residents:[{...m.grant,provider:'codex-desktop'}]}))
  assert.throws(()=>f.configure({agents:['antigravity']}),{status:400})
  assert.throws(()=>f.configure({residents:[m.grant,m.grant]}),{status:400})
  f.configure({residents:[m.grant],shareMembers:true})
  const base=m.job('bad')
  for(const edit of [{mode:'review'},{mode:'workspace'},{agent:'codex-cli'},{member:undefined},
    {member:foreign.grant.threadId},{context:{name:'unselected',version:1}},{projectTest:'node'},
    {model:'other'},{effort:'high'},{targetSession:m.sessionId}]){
    f.send('deny '+JSON.stringify(Object.keys(edit)),[{...base,...edit}])
    const state=await f.settle()
    assert.equal(state.turns.at(-1).error.code,'invalid_tool')
    assert.equal(state.orders.length,0)
  }
  assert.equal(f.workers.length,0)
  assert.equal(m.pending(),undefined)
  const wire=JSON.stringify(f.calls)
  assert.ok(!wire.includes(m.sessionId)&&!wire.includes(foreign.sessionId)&&!wire.includes(foreign.grant.threadId))
})

test('resident identity aliases and formal report redaction stay separate from local consent data',async t=>{
  const f=fixture(t), title='合成项目的原始会话标题', otherTitle='Another private desktop title'
  const m=resident(f,'codex-desktop',randomUUID(),title)
  const another=resident(f,'antigravity',randomUUID(),otherTitle)
  const unnamed=resident(f,'antigravity',randomUUID(),'一个')
  f.configure({residents:[m.grant,unnamed.grant],shareDetails:true,shareReports:true})
  const alias=`Codex Desktop · ${m.grant.threadId.slice(-8)}`
  const privateValues=[title,m.sessionId,otherTitle,another.sessionId]
  function privateFree(value) {
    const json=JSON.stringify(value)
    for(const hidden of privateValues) assert.ok(!json.includes(hidden),`model data contains ${hidden}`)
  }

  const {orders:access}=f.store.lead
  const lead=()=>f.store.lead.get(f.projectId)
  const listing=access.inspect(lead(),undefined,undefined,'members')
  assert.equal(listing.members.find(x=>x.id===m.grant.threadId).title,alias)
  assert.equal(listing.members.some(x=>x.id===another.grant.threadId),false)
  assert.equal(access.modelText(lead(),'发现一个差异'), '发现一个差异')
  privateFree(listing)

  const nativeText=`${title} (${m.sessionId}) / ${otherTitle} (${another.sessionId})`
  const proposal={...m.job('identity'),title,goal:nativeText}
  f.send('检查身份展示',[proposal])
  const row=(await f.settle()).orders.at(-1)
  assert.equal(row.targetName,title)
  assert.equal(row.targetSession,m.sessionId)
  assert.match(row.dispatchText,/合成项目的原始会话标题/u)
  f.action('approve',{ids:[row.id]})
  const sent=(await f.settle()).orders.at(-1)
  const report='x'.repeat(1485)+' '+m.sessionId.toUpperCase()+' '+nativeText+'；发现一个差异。'
  assert.equal(f.store.update(f.claim(m.pending()),{delivery:'answered',reply:report}),true)
  await f.settle()

  const privateAnswer='仅供另一成员和用户私聊的内容'
  another.chat('Private question')
  assert.equal(f.store.update(f.claim(another.pending()),{delivery:'answered',reply:privateAnswer}),true)
  const notice=`主动报告来自 ${otherTitle} (${another.sessionId})`
  f.store.report({provider:'antigravity',sessionId:another.sessionId,requestId:randomUUID(),text:notice})
  await f.settle()
  const detail=access.inspect(lead(),proposal.key)
  assert.match(detail.excerpt,/\[桌面会话\]/u)
  assert.ok(!detail.excerpt.includes(m.sessionId.slice(0,8).toUpperCase()))
  assert.match(detail.goal,/\[桌面会话\]/u)
  const full=access.inspect(lead(),proposal.key,undefined,undefined,undefined,'report')
  assert.match(full.text,/发现一个差异。/u)
  assert.match(full.text,/\[桌面会话\]/u)
  assert.ok(!full.text.includes(m.sessionId.toUpperCase()))
  privateFree([detail,full,access.snapshot(lead()),f.calls])
  assert.ok(!JSON.stringify(f.calls).includes(privateAnswer))
  assert.ok(JSON.stringify(f.calls).includes(alias))
  assert.ok(JSON.stringify(f.calls).includes(`Antigravity Desktop · ${another.grant.threadId.slice(-8)}`))
  assert.equal(f.store.state().projects[0].messages.find(x=>x.id===f.view().orders.find(x=>x.id===sent.id).replyId).text,report)

  const previouslyActive=lead()
  const copy=new DatabaseSync(join(f.home,'workbench.sqlite'))
  try {
    copy.prepare("UPDATE lead_control SET role='coordinator' WHERE project_id=?").run(f.projectId)
    assert.equal(access.inspect(previouslyActive,proposal.key,undefined,undefined,undefined,'report').status,'withheld')
  } finally {copy.close()}
})

test('revoking a queued resident order preserves user chat and never resurrects the old grant',async t=>{
  const f=fixture(t),m=resident(f)
  f.configure({residents:[m.grant]})
  const order=await scheduleResident(f,m)
  const old=m.pending()
  const direct=m.chat('user question')
  f.configure()
  assert.equal(f.view().orders.at(-1).status,'withdrawn')
  assert.equal(f.claim(old),undefined)
  assert.equal(m.pending().messageId,direct.id)
  assert.equal(f.claim(m.pending()).assigned,false)
  f.restart()
  assert.equal(f.view().orders.find(o=>o.id===order.id).status,'withdrawn')
  assert.deepEqual(f.lead().residents??[],[])
  conflict(()=>f.action('approve',{ids:[order.id]}))
  assert.equal(f.view().turns.filter(t=>t.origin==='reports').length,0)
})

test('disconnect, restart, a late answer and review route only the original approved dispatch',async t=>{
  const f=fixture(t),m=resident(f,'codex-desktop')
  f.configure({residents:[m.grant]})
  const o=await scheduleResident(f,m)
  f.restart()
  assert.equal(m.pending().messageId,o.messageId)
  const claimed=f.claim(m.pending())
  assert.ok(claimed.assigned)
  conflict(()=>f.action('cancel',{...ids(o),confirm:true}))
  conflict(()=>f.action('archive',{...ids(o),confirm:true}))
  conflict(()=>f.configure({profileId:f.other}))
  f.direct('setMode',{mode:'work'})
  assert.equal(f.lead().active,true)
  f.restart()
  const pending=m.pending()
  assert.equal(pending.delivery,'sending')
  assert.equal(f.claim(pending),undefined)
  const answer={delivery:'answered',reply:'verified synthetic delivery'}
  assert.equal(f.store.update(pending,answer),true)
  assert.equal(f.store.update(pending,answer),false)
  const state=await f.settle()
  const events=state.turns.flatMap(t=>t.events)
  assert.equal(events.length,1)
  assert.equal(events[0].messageId,o.messageId)
  assert.equal(events[0].taskId,o.taskId)
  assert.equal(state.orders.at(-1).status,'review')
  assert.ok(JSON.stringify(f.calls.at(-1).messages).includes(answer.reply))
  assert.ok(!JSON.stringify(f.calls).includes(m.sessionId))
  f.accept(o)
  conflict(()=>f.action('archive',{...ids(o),confirm:true}))
  assert.equal(f.view().orders.at(-1).status,'accepted')
})

test('changing an invited target invalidates the saved grant and retracts earlier proposals',async t=>{
  const f=fixture(t),m=resident(f)
  f.configure({residents:[m.grant]})
  f.send('two proposals',[m.job('a'),m.job('b')])
  const [a,b]=(await f.settle()).orders
  f.action('approve',{ids:[a.id]})
  await f.settle()
  const old=m.pending(),version=f.lead().version
  m.unbind()
  assert.ok(f.lead().version>version)
  assert.deepEqual(f.lead().residents,[])
  assert.equal(f.claim(old),undefined)
  assert.equal(f.view().orders.find(o=>o.id===b.id).status,'withdrawn')
  conflict(()=>f.action('approve',{ids:[b.id]}))
  const sessionId=randomUUID()
  const request=readRequest({type:'bindThread',requestId:randomUUID(),projectId:f.projectId,
    ...m.grant,sessionId,expectedSessionId:null})
  f.store.action(request,{path:f.store.location(f.projectId),session:{id:sessionId,name:'Original member'}})
  conflict(()=>f.configure({residents:[m.grant]}))
  f.configure({residents:[{...m.grant,sessionId}]})
  conflict(()=>f.action('retry',{id:b.id,confirm:true,text:'wrong binding'}))
  assert.deepEqual(f.store.pending(),[])
})

test('scheduled desktop work uses capacity only on delivery and checks late revocation again',async t=>{
  const f=fixture(t),a=resident(f),b=resident(f,'codex-desktop')
  f.configure({residents:[a.grant,b.grant],maxParallel:1})
  const one=await scheduleResident(f,a,'first')
  const two=await scheduleResident(f,b,'second')
  const claimed=f.claim(a.pending())
  assert.ok(claimed.assigned)
  assert.equal(f.claim(b.pending()),undefined)
  f.action('cancel',{...ids(two),confirm:true})
  assert.equal(b.pending(),undefined)
  f.configure({residents:[]})
  f.store.update(claimed,{delivery:'answered',reply:'private late reply'})
  const state=await f.settle()
  assert.ok(!JSON.stringify(f.calls).includes('private late reply'))
  assert.equal(state.orders.find(o=>o.id===one.id).status,'review')
  assert.equal(state.orders.find(o=>o.id===two.id).status,'withdrawn')
  assert.ok(f.store.state().projects[0].messages.some(m=>m.text==='private late reply'))
})

test('returning desktop work produces a separate consent card with the full revised prompt',async t=>{
  const f=fixture(t),m=resident(f)
  f.configure({residents:[m.grant]})
  const original=await scheduleResident(f,m)
  const claimed=f.claim(m.pending())
  f.store.update(claimed,{delivery:'answered',reply:'incomplete'})
  await f.settle()
  f.action('review',{...ids(original),text:'Need another check',verdict:'return'})
  f.action('revise',{...ids(original),text:'Revised full requirement'})
  const r=f.view().orders.at(-1)
  f.action('retry',{...ids(r),taskVersion:r.currentVersion,confirm:true,text:'Include totals'})
  const proposal=(await f.settle()).orders.at(-1)
  assert.equal(proposal.status,'suggested')
  assert.match(proposal.dispatchText,/Revised full requirement/u)
  assert.match(proposal.dispatchText,/Include totals/u)
  assert.equal(m.pending(),undefined)
  f.action('approve',{ids:[proposal.id]})
  const next=(await f.settle()).orders.at(-1)
  assert.equal(next.status,'scheduled')
  assert.equal(f.store.outgoing(next.messageId),proposal.dispatchText)
  assert.equal(next.taskId,original.taskId)
  assert.equal(next.attempt,2)
})

test('a bounded historical request survives restart without carrying old grants to another account',async t=>{
  const f=fixture(t)
  const open=f.send('Original goal '+('🚉"\\\n'.repeat(2800))+' end constraint')
  for(let i=0;i<8;i++) f.send('Correction '+i)
  await f.settle()
  const snapshot=()=>{
    const text=f.calls.at(-1).messages.at(-2).text
    const raw=text.slice(text.indexOf('{'))
    assert.ok(raw.length<=18000 && !raw.includes('�') && raw.isWellFormed())
    return JSON.parse(raw)
  }
  assert.equal(snapshot().firstCompletedUserRequest,undefined)
  f.restart()
  f.send('Apply the latest correction only.')
  await f.settle()
  const {firstCompletedUserRequest:first,lastCompletedUserRequest:last}=snapshot()
  assert.equal(first.turn,open.id)
  assert.ok(first.truncated && JSON.stringify(first.excerpt).length<=1150)
  assert.ok(first.excerpt.startsWith('Original goal ') && first.excerpt.endsWith(' end constraint'))
  assert.equal(last.excerpt,'Correction 7')
  assert.ok(!f.calls.at(-1).messages.some(m=>m.role==='user' && m.text.includes('Original goal')))
  f.configure({profileId:f.other})
  f.send('New conversation.')
  await f.settle()
  assert.equal(snapshot().firstCompletedUserRequest,undefined)
  assert.equal(snapshot().lastCompletedUserRequest,undefined)
  assert.ok(!JSON.stringify(f.calls.at(-1).messages).includes('Original goal'))
})

test('a mode change and account change cannot make an old tab valid for a different account',async t=>{
  const f=fixture(t)
  const {version}=f.lead()
  f.direct('setMode',{mode:'work'})
  conflict(()=>f.direct('bindCoordinator',{sessionId:null}))
  f.restart()
  const updated=f.configure({profileId:f.other})
  conflict(()=>f.action('send',{version,text:'Only for the first account.'}))
  assert.ok(updated.version>version)
  f.send('For the new account.')
  await f.settle()
  assert.deepEqual(f.calls.map(c=>[c.input,c.profileId]),[['For the new account.',f.other]])
})

test('queued and running input cannot silently acquire a new model or broader authority',async t=>{
  const f=fixture(t,{policy:'confirm'})
  const release=f.hold('held')
  f.send('held',[job('one')])
  function check() {
    conflict(()=>f.configure({model:'next'}))
    conflict(()=>f.configure({policy:'auto'}))
    conflict(()=>f.configure({shareMembers:true}))
    conflict(()=>f.configure({shareReports:true}))
    conflict(()=>f.configure({shareDetails:true}))
    conflict(()=>f.configure({agents:['codex-cli','agy-cli']}))
  }
  check()
  assert.equal((await f.settle()).turns[0].status,'running')
  check()
  release()
  assert.equal((await f.settle()).orders[0].status,'suggested')
  assert.equal(f.workers.length,0)
  assert.ok(f.calls.every(c=>c.model==='test'))
})

test('revoking automatic dispatch returns a waiting order to manual approval',async t=>{
  const f=fixture(t)
  f.send('pair',[job('one'),job('two')])
  const {orders}=await f.settle()
  assert.deepEqual(orders.map(o=>o.status),['running','queued'])
  f.configure({policy:'confirm'})
  f.workers[0].finish()
  assert.deepEqual((await f.settle()).orders.map(o=>o.status),['review','suggested'])
  assert.equal(f.workers.length,1)
  f.action('approve',{ids:[orders[1].id]})
  await f.settle()
  assert.equal(f.workers.length,2)
})

test('a provider hold survives restart until resume and does not replay uncertain input',async t=>{
  const f=fixture(t)
  f.send('uncertain')
  f.send('queued')
  const statuses=async()=>(await f.settle()).turns.map(r=>r.status)
  assert.deepEqual(await statuses(),['unknown','queued'])
  assert.ok(f.lead().hold)
  f.restart()
  assert.deepEqual(await statuses(),['unknown','queued'])
  assert.ok(f.lead().hold)
  f.action('resume')
  assert.deepEqual(await statuses(),['unknown','completed'])
  f.restart()
  await f.settle()
  assert.ok(!f.lead().hold)
  assert.deepEqual(f.calls.map(c=>c.input),['uncertain','queued'])
})

test('a missing model can move only the exact pending queue with separate consent and explicit resume',async t=>{
  const f=fixture(t)
  f.send('previous',[job('one')])
  await f.settle()
  f.catalog([{id:'next',label:'Next'}])
  f.send('new question')
  await f.settle()
  assert.ok(f.lead().modelMissing)
  const before=f.lead().queueChange
  assert.equal(before.users,1)
  assert.equal(before.reports,0)
  f.workers[0].finish()
  await f.settle()
  const {users,reports,stamp}=f.lead().queueChange
  assert.deepEqual([users,reports],[1,1])
  assert.notEqual(stamp,before.stamp)
  const next={model:'next'}
  for(const stale of [undefined,'modified',before.stamp]) conflict(()=>f.configure(next,stale))
  for(const change of [{profileId:f.other},{policy:'confirm'},{shareReports:true},{shareDetails:true},
    {shareMembers:true},{agents:[]},{maxParallel:2}]) conflict(()=>f.configure({...next,...change},stamp))
  const start=f.calls.length
  f.configure(next,stamp)
  assert.ok(f.lead().hold && f.lead().connected && !f.lead().modelMissing)
  f.restart()
  assert.ok(f.lead().hold)
  assert.deepEqual((await f.settle()).turns.map(t=>t.status),['completed','queued','queued'])
  assert.equal(f.calls.length,start)
  f.action('resume')
  const finished=await f.settle()
  assert.deepEqual(finished.turns.map(t=>t.status),['completed','completed','completed'])
  assert.deepEqual(f.calls.slice(start).map(c=>[c.input,c.model,c.profileId]),[
    ['new question','next',f.profileId],[undefined,'next',f.profileId]])
  assert.equal(f.workers.length,1)
  assert.equal(f.lead().queueChange,undefined)
})

test('new receipts and replacement messages invalidate queue approval even when counts match',async t=>{
  const f=fixture(t)
  f.send('uncertain')
  const {id}=f.send('older')
  await f.settle()
  const old=f.lead().queueChange
  f.action('stop',{id})
  f.send('newer')
  const current=f.lead().queueChange
  assert.equal(current.users,old.users)
  assert.notEqual(current.stamp,old.stamp)
  conflict(()=>f.configure({model:'next'},old.stamp))
  f.configure({model:'next'},current.stamp)
  assert.ok(f.lead().hold)
  assert.equal(f.calls.length,1)
  f.action('resume')
  await f.settle()
  assert.deepEqual(f.calls.map(c=>c.input),['uncertain','newer'])
})

test('a pause blocks new member claims even when a slot clears before explicit resume',async t=>{
  const f=fixture(t)
  f.send('pair',[job('one'),job('two')])
  await f.settle()
  f.send('uncertain')
  f.send('hold this question')
  await f.settle()
  const version=f.lead().version
  assert.ok(f.lead().hold)
  f.workers[0].finish()
  const {orders}=await f.settle()
  assert.deepEqual(orders.map(o=>o.status),['review','queued'])
  f.configure({model:'next'},f.lead().queueChange.stamp)
  conflict(()=>f.action('resume',{version}))
  assert.equal((await f.settle()).orders[1].status,'queued')
  assert.equal(f.workers.length,1)
  f.action('resume')
  assert.equal((await f.settle()).orders[1].status,'running')
  assert.equal(f.workers.length,2)
})

test('earlier summaries and replies stay local when permission is revoked, even after re-enabling it',async t=>{
  const f=fixture(t,{shareDetails:true})
  await f.delivered('check-figures')
  const summary='A synthetic report summary.'
  assert.ok(f.view().turns.some(t=>t.output===summary))
  f.send('Before revocation.')
  await f.settle()
  assert.ok(f.calls.at(-1).messages.some(m=>m.text===summary))
  f.configure({shareDetails:false})
  f.restart()
  f.send('After revocation.')
  await f.settle()
  const messages=f.calls.at(-1).messages
  assert.ok(messages.some(m=>m.role==='user' && m.text==='Before revocation.'))
  assert.ok(!messages.some(m=>[summary,'Acknowledged.'].includes(m.text)))
  assert.ok(f.view().turns.some(t=>t.output===summary))
  f.configure({shareDetails:true})
  f.send('Current policy.')
  await f.settle()
  assert.ok(!f.calls.at(-1).messages.some(m=>m.text===summary))
  assert.equal(f.calls.at(-1).messages.filter(m=>m.text==='Acknowledged.').length,1)
})

test('an interrupted local turn does not create a provider hold for unsent input',async t=>{
  const f=fixture(t)
  const release=f.hold('interrupted')
  f.send('interrupted')
  f.send('queued')
  assert.deepEqual((await f.settle()).turns.map(r=>r.status),['running','queued'])
  f.restart()
  release()
  assert.deepEqual((await f.settle()).turns.map(r=>r.status),['unknown','completed'])
  assert.deepEqual(f.calls.map(c=>c.input),['interrupted','queued'])
})

test('changing next-turn settings cannot free a running model slot',async t=>{
  const f=fixture(t,{maxParallel:24})
  f.send('first twelve',Array.from({length:12},(_,i)=>job('task-'+i)))
  f.send('thirteenth',[job('waiting')])
  assert.equal((await f.settle()).orders.at(-1).status,'queued')
  assert.equal(f.workers.length,12)
  const first=f.workers[0]
  f.direct('cliSettings',{threadId:first.task.threadId,model:'alternate',effort:'default'})
  assert.equal((await f.settle()).orders.at(-1).status,'queued')
  assert.equal(f.workers.length,12)
  first.finish()
  await f.settle()
  assert.equal(f.workers.length,13)
  assert.ok(f.workers.every(w=>w.task.model==='default'))
})

test('a revised task can be retried on the same member with the latest requirement',async t=>{
  const f=fixture(t)
  const first=await f.delivered()
  f.action('revise',{...ids(first),text:'Check the revised requirement.'})
  const stale=f.view().orders[0]
  assert.equal(stale.status,'stale')
  assert.equal(stale.currentVersion,first.version+1)
  const request={...ids(stale),taskVersion:stale.currentVersion,confirm:true,text:'Try this revision.'}
  conflict(()=>f.action('retry',{...request,taskVersion:first.version}))
  conflict(()=>f.action('retry',{...request,messageId:randomUUID()}))
  const requestId=randomUUID()
  const receipt=f.action('retry',{...request,requestId})
  assert.deepEqual(f.action('retry',{...request,requestId}),receipt)
  conflict(()=>f.action('retry',request))
  const retry=(await f.settle()).orders.at(-1)
  assert.equal(f.workers.length,2)
  assert.equal(retry.status,'running')
  assert.equal(retry.taskId,first.taskId)
  assert.equal(retry.threadId,first.threadId)
  assert.equal(retry.version,stale.currentVersion)
  assert.equal(retry.attempt,first.attempt+1)
  assert.match(f.workers[1].task.text,/Check the revised requirement/u)
})

test('an older receipt cannot archive a member with a newer delivery',async t=>{
  const f=fixture(t)
  const first=await f.delivered()
  f.accept(first)
  const next=await f.delivered('next',first.threadId)
  const archive=row=>f.action('archive',{...ids(row),confirm:true})
  conflict(()=>archive(first))
  assert.ok(!f.view().orders.at(-1).archived)
  f.accept(next)
  conflict(()=>archive(first))
  archive(next)
  assert.ok(f.view().orders.at(-1).archived)
})

test('even the latest receipt cannot hide an earlier unreviewed delivery',async t=>{
  const f=fixture(t)
  const first=await f.delivered()
  const next=await f.delivered('next',first.threadId)
  f.accept(next)
  conflict(()=>f.action('archive',{...ids(next),confirm:true}))
  assert.ok(!f.view().orders[0].archived)
})

test('a revoked agent fails a waiting order with exactly one report',async t=>{
  const f=fixture(t)
  f.send('pair',[job('one'),job('two')])
  const {orders}=await f.settle()
  assert.deepEqual(orders.map(o=>o.status),['running','queued'])
  f.configure({agents:[]})
  assert.equal((await f.settle()).orders[1].status,'failed')
  f.workers[0].finish()
  const events=(await f.settle()).turns.flatMap(r=>r.events)
  assert.deepEqual(events.map(e=>[e.orderId,e.kind]),[[orders[1].id,'failed'],[orders[0].id,'answered']])
  assert.equal(f.workers.length,1)
})

test('an account cannot be replaced while its delivery awaits review',async t=>{
  const f=fixture(t)
  const first=await f.delivered()
  conflict(()=>f.configure({profileId:f.other}))
  f.accept(first)
  f.configure({profileId:f.other})
  assert.equal(f.lead().profileId,f.other)
})

test('queued workers wait for the original identity after a disconnected restart',async t=>{
  const f=fixture(t)
  f.send('pair',[job('one'),job('two')])
  assert.deepEqual((await f.settle()).orders.map(o=>o.status),['running','queued'])
  f.connect(false)
  f.restart()
  assert.deepEqual((await f.settle()).orders.map(o=>o.status),['unknown','queued'])
  assert.equal(f.workers.length,1)
  f.connect(true)
  assert.deepEqual((await f.settle()).orders.map(o=>o.status),['unknown','running'])
  assert.equal(f.workers.length,2)
  assert.match(f.workers[1].task.text,/Review two/u)
  assert.ok(f.calls.every(c=>c.profileId===f.profileId))
})

test('reopened desktop approval waits for the original model account and lets direct chat continue',async t=>{
  const f=fixture(t),m=resident(f),n=resident(f,'codex-desktop')
  f.configure({residents:[m.grant]})
  const row=await scheduleResident(f,m)
  f.connect(false)
  f.restart()
  await f.settle()
  assert.equal(f.lead().connected,false)
  assert.equal(f.claim(m.pending()),undefined)
  n.chat('This direct question is independent')
  assert.equal(f.claim(n.pending()).assigned,false)
  f.connect(true)
  assert.equal(f.store.claim(m.pending()),undefined)
  assert.equal(f.claim(m.pending()).messageId,row.messageId)
})

test('an uncertain private chat cannot freeze the team or create a model report',async t=>{
  const f=fixture(t),m=resident(f)
  f.configure({residents:[m.grant]})
  m.chat('Private question with missing receipt')
  f.store.update(f.claim(m.pending()),{delivery:'unknown',error:'Private receipt'})
  const r=await scheduleResident(f,m)
  const sent=f.claim(m.pending())
  assert.equal(sent.messageId,r.messageId)
  f.store.update(sent,{delivery:'unknown',error:'Uncertain assignment'})
  await f.settle()
  assert.equal(f.view().turns.filter(t=>t.origin==='reports').length,1)
  assert.ok(!JSON.stringify(f.calls).includes('Private'))
  const next=m.job('next')
  f.send('new job',[next])
  const proposal=(await f.settle()).orders.at(-1)
  f.action('approve',{ids:[proposal.id]})
  assert.equal((await f.settle()).orders.at(-1).status,'queued')
  f.action('resolve',{...ids(r),confirm:true})
  const state=await f.settle()
  assert.equal(state.turns.filter(t=>t.origin==='reports').length,1)
  assert.equal(state.orders.at(-1).status,'scheduled')
})

test('revision retracts an offline approval before retry, without hiding or resending the first order',async t=>{
  const f=fixture(t),m=resident(f)
  f.configure({residents:[m.grant]})
  const row=await scheduleResident(f,m)
  const old=m.pending()
  m.chat('Keep this direct question')
  f.action('revise',{...ids(row),text:'Replacement requirement'})
  assert.equal(f.claim(old),undefined)
  const r=f.view().orders.at(-1)
  assert.equal(r.delivery,'withdrawn')
  assert.equal(r.status,'stale')
  const chat=f.claim(m.pending())
  assert.equal(chat.assigned,false)
  f.store.update(chat,{delivery:'answered',reply:'direct answer'})
  f.action('retry',{...ids(r),taskVersion:r.currentVersion,text:'With evidence',confirm:true})
  const suggestion=(await f.settle()).orders.at(-1)
  assert.match(suggestion.dispatchText,/Replacement requirement/u)
  assert.equal(m.pending(),undefined)
  f.action('approve',{ids:[suggestion.id]})
  const retried=(await f.settle()).orders.at(-1)
  assert.equal(retried.status,'scheduled')
  assert.equal(retried.attempt,2)
  assert.notEqual(retried.messageId,row.messageId)
})

test('approved downstream desktop work is retracted when an accepted upstream task changes',async t=>{
  const f=fixture(t),m=resident(f)
  f.configure({residents:[m.grant]})
  const parent=await f.delivered('base')
  f.accept(parent)
  f.send('dependent',[{...m.job('downstream'),after:['base']}])
  const proposal=(await f.settle()).orders.at(-1)
  f.action('approve',{ids:[proposal.id]})
  assert.equal((await f.settle()).orders.at(-1).status,'scheduled')
  const old=m.pending()
  f.action('revise',{...ids(parent),text:'New upstream requirement'})
  assert.equal(f.claim(old),undefined)
  assert.equal(m.pending(),undefined)
  assert.equal(f.view().orders.at(-1).status,'withdrawn')
  f.restart()
  assert.equal((await f.settle()).orders.at(-1).status,'withdrawn')
})

test('the full retry text must fit before a new approval card is created',async t=>{
  const f=fixture(t),m=resident(f)
  f.configure({residents:[m.grant]})
  const r=await scheduleResident(f,m)
  f.action('revise',{...ids(r),text:'a'.repeat(30000)})
  assert.throws(()=>f.action('retry',{...ids(r),taskVersion:2,text:'b'.repeat(4000),confirm:true}),{status:400})
  assert.equal(f.view().orders.length,1)
  assert.equal(m.pending(),undefined)
})
