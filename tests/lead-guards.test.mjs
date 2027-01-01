import {memberOperation,memberButton,submitMemberOperation} from '../apps/web/src/projects.js'
import {Worker} from 'node:worker_threads'
import {once} from 'node:events'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs'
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
function fixture(t,{temporaryRepo=false,...options}={}) {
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
    workers.push({task,finish,reply:gate.resolve})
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
  if(temporaryRepo) {
    const path=join(home,'fixture')
    mkdirSync(path)
    direct('editProject',{path,name:'Fixture'})
  }
  configure()
  return {action,configure,direct,send,settle,delivered,accept,workers,calls,profileId,other,view,home,
    drain:()=>cli.drain(),get cli(){return cli},get store(){return store},get projectId(){return projectId},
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

const pin=(f,goal,fields={})=>f.action('saveGuide',{confirm:true,guideVersion:f.view().guide.version,
  goal,constraints:'Only public material.',acceptance:'Independent checks.',...fields})
function snapshotOf(call) {
  const message=call.messages.findLast(m=>m.text?.startsWith('[项目快照'))
  assert.ok(message,'project snapshot')
  const raw=message.text.slice(message.text.indexOf('{'))
  assert.ok(raw.isWellFormed() && raw.length<=18000)
  return JSON.parse(raw)
}

test('the latest project guide survives ten turns, four reports, restart and mode changes, without automatic member sharing',async t=>{
  const f=fixture(t,{shareReports:true})
  f.send('First request')
  await f.settle()
  assert.equal(snapshotOf(f.calls.at(-1)).pinned,undefined)
  pin(f,'private-guide-v1')
  f.send('Second request')
  await f.settle()
  const start=f.calls.length
  for(let turn=0;turn<10;turn++) {
    if(turn===5) {
      f.restart()
      f.direct('setMode',{mode:'work'})
    }
    if(turn%3===0) f.accept(await f.delivered('review'+turn))
    else f.send('Correction '+turn)
    await f.settle()
  }
  const calls=f.calls.slice(start).filter(c=>c.messages.at(-1)?.role!=='tool')
  assert.ok(calls.filter(c=>c.input===undefined).length>=4)
  for(const call of calls) {
    const {pinned}=snapshotOf(call)
    assert.equal(pinned.version,1)
    assert.equal(pinned.source,'user')
    assert.equal(pinned.goal,'private-guide-v1')
  }
  assert.equal(f.workers.length,4)
  for(const w of f.workers) assert.doesNotMatch(w.task.text,/private-guide|Only public material/u)
  assert.equal(f.view().turns.at(-1).guideVersion,1)
  const old=f.lead().version
  pin(f,'private-guide-v2',{constraints:'🚄"\\'.repeat(390)})
  conflict(()=>f.action('send',{text:'stale tab',version:old}))
  f.send('Use the latest edition.')
  await f.settle()
  const call=f.calls.at(-1)
  assert.equal(snapshotOf(call).pinned.constraints,'🚄"\\'.repeat(390))
  assert.doesNotMatch(JSON.stringify(call.messages),/private-guide-v1/u)
  assert.deepEqual(f.view().guideHistory.map(g=>g.version),[2,1])
  f.configure({profileId:f.other})
  f.send('What is available?')
  await f.settle()
  assert.deepEqual(f.view().guideHistory,[])
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).messages),/private-guide/u)
})

test('guide writes require fresh explicit consent, reject malformed content and clear without recycling the version',async t=>{
  const f=fixture(t)
  const requestId=randomUUID(),version=f.lead().version
  const request={requestId,guideVersion:0,version}
  pin(f,'keep me',request)
  pin(f,'keep me',request)
  conflict(()=>pin(f,'new goal',{guideVersion:0}))
  conflict(()=>pin(f,'new goal',{confirm:false}))
  for(const bad of [{goal:'a'.repeat(601)},{constraints:'x'.repeat(1601)},{acceptance:'\u0004'},{constraints:null}])
    assert.throws(()=>pin(f,'bad',bad),{status:400})
  pin(f,'keep me')
  assert.equal(f.lead().version,version+1)
  pin(f,'',{constraints:'',acceptance:''})
  f.restart()
  assert.equal(f.view().guide.version,2)
  assert.equal(f.view().guideHistory[1].goal,'keep me')
  f.send('Have requirements been removed?')
  await f.settle()
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).messages),/keep me/u)
})

test('edits invalidate an in-flight tool response and require reapproval of authorized work waiting for a slot',async t=>{
  const f=fixture(t)
  const release=f.hold('late')
  f.send('late',[job('ghost')])
  await f.settle()
  assert.equal(f.view().turns.at(-1).status,'running')
  pin(f,'new rule')
  release()
  const state=await f.settle()
  assert.equal(state.orders.length,0)
  assert.equal(state.turns.at(-1).status,'failed')
  assert.equal(f.workers.length,0)
  f.send('two',[job('one'),job('two')])
  const [first,next]=(await f.settle()).orders
  assert.equal(next.status,'queued')
  const old=f.lead().version
  pin(f,'stop the second')
  assert.equal(f.view().orders.at(-1).status,'suggested')
  assert.equal(f.view().orders[0].id,first.id)
  conflict(()=>f.action('approve',{ids:[next.id],version:old}))
  f.workers[0].finish()
  await f.settle()
  f.restart()
  await f.settle()
  assert.equal(f.workers.length,1)
  f.action('approve',{ids:[next.id]})
  const row=(await f.settle()).orders.at(-1)
  assert.equal(row.status,'running')
  assert.equal(row.checkedGuide,2)
  assert.equal(row.guideVersion,1)
  assert.equal(f.workers.length,2)
})

test('prior acceptance cannot release even transitive dependencies after an edit without review of the exact receipt',async t=>{
  const f=fixture(t)
  const a=await f.delivered('start')
  f.accept(a)
  f.send('middle',[{...job('middle'),after:['start']}])
  await f.settle()
  f.workers.at(-1).finish()
  const b=(await f.settle()).orders.at(-1)
  f.accept(b)
  pin(f,'v1 after acceptance')
  f.send('finish',[{...job('finish'),after:['middle']}])
  await f.settle()
  assert.equal(f.workers.length,2)
  const again=(row,extra={})=>f.action('confirmBasis',{...ids(row),guideVersion:1,confirm:true,...extra})
  for(const bad of [{confirm:false},{messageId:a.messageId},{guideVersion:0},{taskVersion:13}]) conflict(()=>again(b,bad))
  conflict(()=>again(b))
  assert.equal(f.view().orders[1].basisReview.blocked,'start')
  again(a)
  conflict(()=>again(a))
  f.restart()
  const pending=(await f.settle()).orders.at(-1)
  assert.equal(pending.status,'queued')
  assert.match(pending.reason,/middle/u)
  again(b)
  assert.equal((await f.settle()).orders.at(-1).status,'running')
  assert.equal(f.workers.length,3)
})

test('editing the guide withdraws only the unclaimed desktop assignment, leaving personal messages alone',async t=>{
  const f=fixture(t),m=resident(f)
  f.configure({residents:[m.grant]})
  const row=await scheduleResident(f,m)
  const stale=m.pending()
  m.chat('native direct message')
  pin(f,'Re-evaluate everything.')
  assert.equal(f.claim(stale),undefined)
  const chat=m.pending()
  assert.notEqual(chat.messageId,row.messageId)
  assert.equal(f.store.outgoing(chat.messageId),'native direct message')
  assert.equal((await f.settle()).orders.at(-1).status,'withdrawn')
})

test('inspection distinguishes a report, tests, and a formal verdict, and rechecks scope at access time',async t=>{
  const f=fixture(t)
  for(const option of [{},{shareMembers:true},{shareDetails:true}])
    assert.throws(()=>f.configure({shareSources:true,...option}),{status:400})
  f.configure({shareDetails:true,shareSources:true,shareMembers:true})
  const row=await f.delivered()
  const lead=f.store.lead.get(f.projectId)
  const inspect=(key,field)=>f.store.lead.orders.inspect(lead,key,row.id,'tasks',undefined,field)
  const proof=inspect(row.key,'evidence')
  assert.equal(proof.messageId,row.messageId)
  assert.equal(proof.memberReport.available,true)
  assert.deepEqual(proof.independentAcceptance,{baseline:null,candidate:null})
  assert.equal(proof.recordedReview.verdict,null)
  assert.equal(inspect(row.key,'context').status,'withheld')
  f.accept(row)
  assert.deepEqual(inspect(row.key,'evidence').recordedReview,{verdict:'accepted',hasEvidence:true})
  f.configure({shareMembers:true,shareDetails:true})
  assert.equal(inspect(row.key,'evidence').status,'withheld')
  assert.equal(inspect(row.key,'context').status,'withheld')
})


test('a user-published source is versioned, separately scoped and only inspectable through its current dispatch',async t=>{
  const f=fixture(t,{shareMembers:true,shareDetails:true,shareSources:true})
  const text='private-material-'+'🐈\n'.repeat(2400)+'end'
  const doc={name:'Agent notes',sourceVersion:0,confirm:true,text}
  conflict(()=>f.action('saveSource',{...doc,confirm:false}))
  const requestId=randomUUID(),version=f.lead().version
  const saved=f.action('saveSource',{...doc,requestId,version})
  assert.equal(saved.sourceVersion,1)
  assert.deepEqual(f.action('saveSource',{...doc,requestId,version}),saved)
  conflict(()=>f.action('saveSource',doc))
  f.restart()
  assert.deepEqual(f.action('readSource',{name:doc.name,sourceVersion:1}),{name:doc.name,version:1,text})
  const subject={...job('check'),context:{name:doc.name,version:1}}
  f.send('check',[subject])
  const init=(await f.settle()).orders[0]
  assert.equal(init.status,'suggested')
  assert.doesNotMatch(JSON.stringify(f.calls),/private-material/u)
  const read=offset=>f.store.lead.orders.inspect(f.store.lead.get(f.projectId),'check',init.id,'tasks',undefined,'context',offset)
  assert.equal(read().status,'withheld')
  f.action('approve',{ids:[init.id]})
  await f.settle()
  assert.equal(JSON.parse(f.workers[0].task.text.split('\n').at(-1)).sharedContext.body,text)
  f.workers[0].finish()
  const done=(await f.settle()).orders[0]
  assert.equal(done.status,'review')
  assert.doesNotMatch(JSON.stringify(f.calls),/private-material/u)
  let page=read(),combined=page.text
  assert.equal(page.truncated,true)
  while(page.truncated) {
    assert.ok(JSON.stringify(page).length<6000)
    page=read(page.nextOffset)
    combined+=page.text
  }
  assert.equal(combined,text)
  f.accept(done)
  f.configure({shareSources:false})
  assert.equal(read().status,'withheld')
  f.configure()
  assert.equal(read().text.startsWith('private-material'),true)
  f.action('saveSource',{...doc,sourceVersion:1,text:'new material'})
  assert.equal(f.view().orders[0].status,'stale')
  assert.equal(read().status,'stale')
  f.send('test old attachment',[{...job('obsolete'),context:subject.context}])
  assert.equal((await f.settle()).orders.length,1)
  assert.equal(f.workers.length,1)
})

const holdProject=f=>f.action('holdProject')
const continueProject=(f,extra={})=>f.action('continueProject',{stamp:f.view().projectPause?.stamp,confirm:true,...extra})

test('a deliberate project pause survives reconnects, new input, member replies, approval and a restart',async t=>{
  const f=fixture(t)
  f.direct('setMode',{mode:'work'})
  f.send('approved dependencies',[job('investigate'),{...job('deliver'),after:['investigate']}])
  const open=await f.settle()
  assert.equal(open.work.waiting,1)
  assert.equal(f.workers.length,1)
  const calls=f.calls.length
  const priorVersion=f.lead().version
  holdProject(f)
  conflict(()=>f.action('send',{version:priorVersion,text:'stale'}))
  const before=f.view().projectPause
  assert.equal(before.approved,1)
  f.workers[0].finish()
  const waiting=await f.settle()
  assert.equal(waiting.work.attention,1)
  assert.equal(waiting.projectPause.reports,1)
  conflict(()=>continueProject(f,{stamp:before.stamp}))
  const receipt=waiting.orders[0]
  f.accept(receipt)
  f.action('resume')
  f.connect(false)
  f.restart()
  f.connect(true)
  const current=(await f.settle()).projectPause
  assert.equal(current.approved,1)
  assert.equal(current.users,0)
  assert.equal(current.reports,1)
  assert.equal(f.workers.length,1)
  f.send('an addition while paused')
  f.direct('setMode',{mode:'create'})
  await f.settle()
  assert.equal(f.calls.length,calls)
  conflict(()=>continueProject(f,{stamp:current.stamp}))
  conflict(()=>continueProject(f,{confirm:false}))
  assert.equal(f.view().projectPause.users,1)
  continueProject(f)
  conflict(()=>continueProject(f))
  const resumed=await f.settle()
  assert.equal(resumed.projectPause,undefined)
  assert.equal(resumed.orders[1].status,'running')
  assert.equal(f.workers.length,2)
  assert.equal(f.calls.length,calls+2)
  assert.equal(f.calls.at(-1).input,'an addition while paused')
  assert.equal(snapshotOf(f.calls.at(-1)).work.accepted,1)
})

test('switching accounts never resumes a paused project or reuses its previous confirmation',async t=>{
  const f=fixture(t)
  holdProject(f)
  const {stamp}=f.view().projectPause
  f.configure({profileId:f.other})
  assert.notEqual(f.view().projectPause.stamp,stamp)
  conflict(()=>continueProject(f,{stamp}))
  f.send('new account')
  await f.settle()
  assert.equal(f.calls.length,0)
  continueProject(f)
  await f.settle()
  assert.equal(f.calls[0].profileId,f.other)
})

test('a project pause stops new tool work after a request starts and does not clear account holds',async t=>{
  const f=fixture(t)
  const release=f.hold('in flight')
  f.send('in flight',[job('no-dispatch')])
  await f.settle()
  holdProject(f)
  assert.equal(f.view().projectPause.settling,true)
  conflict(()=>continueProject(f))
  release()
  const end=await f.settle()
  assert.equal(end.turns.at(-1).status,'cancelled')
  assert.equal(f.workers.length,0)
  assert.equal(end.orders.length,0)
  continueProject(f)
  f.send('uncertain')
  await f.settle()
  const calls=f.calls.length
  assert.ok(f.lead().hold)
  holdProject(f)
  f.send('after both')
  continueProject(f)
  await f.settle()
  assert.equal(f.calls.length,calls)
  assert.ok(f.lead().hold)
  f.action('resume')
  await f.settle()
  assert.equal(f.calls.at(-1).input,'after both')
})

test('project pause prevents a local desktop queue claim but allows independent private chats',async t=>{
  const f=fixture(t),m=resident(f),other=resident(f,'codex-desktop')
  f.configure({residents:[m.grant]})
  const order=await scheduleResident(f,m)
  holdProject(f)
  assert.equal(f.view().projectPause.scheduled,1)
  f.restart()
  await f.settle()
  assert.equal(f.claim(m.pending()),undefined)
  other.chat('Independent work')
  assert.equal(f.claim(other.pending()).assigned,false)
  continueProject(f)
  assert.equal(f.claim(m.pending()).messageId,order.messageId)
})

test('review feedback is a read-only member event tied to a delivery and never accepts or launches another job',async t=>{
  const f=fixture(t,{shareDetails:true})
  const row=await f.delivered('read-only')
  const check=(extra={})=>f.action('checkDelivery',{...ids(row),confirm:true,...extra})
  conflict(()=>check({messageId:randomUUID()}))
  conflict(()=>check({confirm:false}))
  const calls=f.calls.length
  const requestId=randomUUID()
  const result=check({requestId})
  assert.deepEqual(check({requestId}),result)
  conflict(()=>check())
  const after=await f.settle()
  assert.equal(after.turns.at(-1).origin,'reports')
  assert.equal(after.turns.at(-1).events[0].kind,'check')
  assert.equal(after.turns.at(-1).events[0].messageId,row.messageId)
  assert.equal(after.orders[0].status,'review')
  assert.ok(after.orders[0].reviewRequested)
  assert.equal(f.calls.length,calls+1)
  assert.match(f.calls.at(-1).messages.at(-1).text,/independentAcceptance/u)
  assert.equal(f.workers.length,1)
  f.accept(row)
  conflict(()=>check())
  assert.equal(f.view().work.accepted,1)
})

test('a changed upstream run invalidates descendants until each one is checked against the actual replacement',async t=>{
  const f=fixture(t)
  f.send('chain',[job('original'),{...job('second'),after:['original']},{...job('last'),after:['second']}])
  await f.settle()
  for(let i=0;i<3;i++) {
    f.workers[i].finish()
    f.accept((await f.settle()).orders[i])
    await f.settle()
  }
  const [original,b,c]=f.view().orders
  assert.equal(f.view().work.accepted,3)
  f.action('revise',{...ids(original),text:'Try a different baseline.'})
  assert.equal(f.view().work.accepted,0)
  f.action('retry',{...ids(original),taskVersion:2,text:'Confirm new facts.',confirm:true})
  await f.settle()
  f.workers[3].finish()
  const latest=(await f.settle()).orders.at(-1)
  f.accept(latest)
  f.send('stage four',[{...job('audit'),after:['last']}])
  f.restart()
  const pending=await f.settle()
  assert.equal(pending.work.accepted,1)
  assert.equal(pending.work.total,4)
  assert.equal(pending.orders[1].basisChanged,true)
  assert.equal(pending.orders[2].basisChanged,true)
  assert.equal(f.workers.length,4)
  const revalidate=(row,basisStamp)=>f.action('confirmBasis',{...ids(row),guideVersion:0,confirm:true,basisStamp})
  const basis=pending.orders[1].basisReview
  assert.equal(basis.records[0].messageId,latest.messageId)
  conflict(()=>revalidate(c,basis.stamp))
  conflict(()=>revalidate(b,'stale'))
  revalidate(b,basis.stamp)
  const remaining=await f.settle()
  assert.equal(remaining.work.accepted,2)
  assert.equal(f.workers.length,4)
  const transitive=remaining.orders[2].basisReview
  assert.ok(transitive.records.some(entry=>entry.messageId===latest.messageId))
  revalidate(c,transitive.stamp)
  assert.equal((await f.settle()).work.accepted,3)
  assert.equal(f.workers.length,5)
  assert.match(f.workers[4].task.text,/Review audit/u)
})

test('a member question reports the blocker once and private replies never wake the lead',async t=>{
  const f=fixture(t)
  f.send('start',[job('first')])
  await f.settle()
  const worker=f.workers[0]
  const question='【待回复】这个问题只给用户'+'📚'.repeat(51000)
  worker.reply(question)
  const state=await f.settle()
  assert.deepEqual(state.turns.flatMap(row=>row.events.map(event=>event.kind)),['waiting_user'])
  const waiting=state.orders[0]
  assert.equal(waiting.status,'waiting_user')
  assert.equal(waiting.reported,false)
  conflict(()=>f.action('configure',{config:{...f.lead(),profileId:f.other},expectedOwner:f.lead().owner,
    consent:true,allowReported:true}))
  conflict(()=>f.accept(waiting))
  assert.doesNotMatch(JSON.stringify(f.store.state().projects[0].brief),/这个问题只给用户/u)
  assert.doesNotMatch(JSON.stringify(f.calls),/这个问题只给用户/u)
  const before=f.calls.length
  const project=f.store.state().projects[0]
  const {id:threadId,sessionId}=project.threads[0]
  const reply=project.messages.find(m=>m.threadId===threadId && m.kind==='reply')
  const {part,version,pages}=reply.body
  assert.ok(pages>1)
  const chunks=Array.from({length:pages},(_,page)=>f.store.cli.output.read(new URLSearchParams({
    project:f.projectId,thread:threadId,message:reply.id,part,version,page
  })).text)
  assert.equal(chunks.join(''),question)
  for(const text of ['用户私聊一','用户私聊二']) {
    f.direct('sendMemberChat',{threadId,sessionId,text})
    f.cli.drain()
    assert.equal(f.workers.at(-1).task.sessionId,sessionId)
    f.workers.at(-1).reply('私聊内容'+text)
    await f.settle()
  }
  assert.equal(f.calls.length,before)
  assert.equal(f.workers.length,3)
  assert.equal(f.view().orders.length,1)
  assert.equal(f.view().orders[0].status,'waiting_user')
  const answer='这条内容只给成员'
  f.direct('sendMemberChat',{threadId,sessionId,questionId:reply.id,text:answer})
  f.cli.drain()
  assert.equal(f.workers.at(-1).task.sessionId,sessionId)
  assert.equal(f.workers.at(-1).task.text,answer)
  f.workers.at(-1).reply('根据用户的私下回复完成任务。')
  const complete=await f.settle()
  assert.equal(complete.orders[0].messageId,waiting.messageId)
  assert.equal(complete.orders[0].version,waiting.version)
  assert.equal(complete.orders[0].status,'review')
  assert.equal(complete.orders[0].reported,false)
  assert.deepEqual(complete.turns.flatMap(row=>row.events.map(event=>event.kind)),['waiting_user','answered'])
  assert.doesNotMatch(JSON.stringify(f.calls),/这条内容只给成员|用户的私下回复/u)
  f.accept(complete.orders[0])
  assert.equal(f.view().orders[0].status,'accepted')
})

test('CLI policy starts isolated research and workspace via the durable scheduler',async t=>{
  const f=fixture(t,{policy:'cli',temporaryRepo:true})
  const cwd=f.store.location(f.projectId)
  assert.ok(cwd.startsWith(f.home+'/'))
  const git=async(...args)=>(await promisify(execFile)('/usr/bin/git',args,{cwd,encoding:'utf8',
    env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}})).stdout.trim()
  await git('init','-q','--template=')
  writeFileSync(join(cwd,'sample.js'),'export const sample = 1\n')
  await git('add','sample.js')
  await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Fixture')
  const base=await git('rev-parse','HEAD')
  for(const mode of ['research','workspace']) {
    f.send(mode,[{...job(mode),mode}])
    await f.settle()
    for(let i=0;i<300 && f.workers.at(-1)?.task.execution!==mode;i++) await delay(10)
    const row=f.view().orders.at(-1)
    assert.equal(row.status,'running',row.reason||row.error||row.status)
    const worker=f.workers.at(-1)
    assert.equal(worker.task.execution,mode)
    assert.notEqual(worker.task.path,cwd)
    if(mode==='research') assert.ok(worker.task.text.includes(base.slice(0,12)))
    worker.finish()
    for(let i=0;i<300 && f.view().orders.at(-1).status==='running';i++) await delay(10)
    assert.equal((await f.settle()).orders.at(-1).status,'review')
  }
  assert.equal(f.workers.length,2)
})

test('CLI policy leaves legacy proposals held across upgrade, pause, restart and revocation',async t=>{
  const f=fixture(t,{policy:'confirm'})
  f.send('legacy',[job('old')])
  await f.settle()
  f.configure({policy:'cli'})
  f.send('pair',[job('one'),job('two')])
  assert.deepEqual((await f.settle()).orders.map(r=>r.status),['suggested','running','queued'])
  holdProject(f)
  f.workers[0].finish()
  await f.settle()
  f.restart()
  await f.settle()
  assert.equal(f.workers.length,1)
  continueProject(f)
  await Promise.all([f.settle(),f.settle()])
  assert.equal(f.workers.length,2)
  f.send('third',[job('three')])
  await f.settle()
  f.configure({policy:'cli',agents:[]})
  f.workers[1].finish()
  const rows=(await f.settle()).orders
  assert.equal(rows[0].status,'suggested')
  assert.equal(rows.at(-1).status,'failed')
  assert.equal(f.workers.length,2)
})

test('CLI policy concurrent SQLite claim has one winner and restart preserves the uncertain receipt',async t=>{
  const f=fixture(t,{policy:'cli'})
  f.send('pair',[job('working'),job('next')])
  const queued=(await f.settle()).orders[1]
  assert.equal(queued.status,'queued')
  f.connect(false)
  f.workers[0].finish()
  await f.settle()
  const moduleURL=new URL('../apps/web/src/workbench-store.ts',import.meta.url)
  const source=`
    import {parentPort,workerData} from 'node:worker_threads'
    import {openWorkbench} from '${moduleURL}'
    const store=openWorkbench(workerData.home)
    const lead=store.lead.get(workerData.projectId)
    parentPort.once('message',()=>{
      const result=store.lead.orders.take([lead])
      store.close()
      parentPort.postMessage(result.job?.id)
    })
    parentPort.postMessage('ready')
  `
  const contenders=[]
  for(let i=0;i<2;i++) {
    const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(source)),
      {workerData:{home:f.home,projectId:f.projectId},
        // As in coordinator-binding, keep both writers inside the real
        // workspace runner's 4 GiB virtual-memory budget.
        resourceLimits:{codeRangeSizeMb:32,maxOldGenerationSizeMb:128,maxYoungGenerationSizeMb:8}})
    t.after(()=>worker.terminate())
    assert.deepEqual(await once(worker,'message'),['ready'])
    contenders.push(worker)
  }
  const claims=contenders.map(w=>once(w,'message'))
  for(const worker of contenders) worker.postMessage('claim')
  assert.deepEqual((await Promise.all(claims)).flat().filter(Boolean),[queued.id])
  assert.equal(f.view().orders[1].status,'starting')
  f.restart()
  f.connect(true)
  assert.equal((await f.settle()).orders[1].status,'unknown')
  assert.equal(f.workers.length,1)
})

test('CLI policy protects a later private chat but allows explicit archive once it finishes',async t=>{
  const f=fixture(t,{policy:'cli'})
  f.send('task',[{...job('task'),oneShot:true}])
  await f.settle()
  f.workers[0].finish()
  const row=(await f.settle()).orders[0]
  const {threadId,sessionId}=f.workers[0].task
  f.direct('sendMemberChat',{threadId,sessionId,text:'Follow up privately'})
  const archive=()=>f.action('archive',{...ids(row),confirm:true})
  conflict(archive)
  f.drain()
  assert.equal(f.workers.length,2)
  conflict(archive)
  f.workers[1].finish()
  await f.settle()
  f.accept(row)
  assert.equal(f.view().orders[0].archived,0)
  archive()
  assert.equal(f.view().orders[0].archived,1)
})

test('member list uses the exact managed receipt and restores history across restart without automatic cleanup',async t=>{
  const f=fixture(t,{policy:'auto'})
  const first=await f.delivered('first')
  const second=await f.delivered('second')
  const snapshot=()=>({...f.store.state().projects.find(p=>p.id===f.projectId),lead:f.lead(),coordination:f.view()})
  const operation=(p=snapshot())=>memberOperation(p,p.threads.find(t=>t.id===first.threadId),true)
  const ordinary=operation()
  assert.equal(ordinary.type,'archive',ordinary.reason)
  assert.deepEqual(ordinary.fields,{id:first.id,messageId:first.messageId,confirm:true,allowReported:true})
  const before=snapshot()
  for(const patch of [{reported:false},{stale:true},{basisChanged:true},{delivery:'unknown'},{conversation:'previous'}]) {
    const orders=before.coordination.orders.map(o=>o.id===first.id?{...o,...patch}:o)
    assert.ok(operation({...before,coordination:{...before.coordination,orders}}).reason)
  }
  const old=before.brief.tasks.map(t=>t.threadId===first.threadId?{...t,messageId:'previous'}:t)
  assert.ok(operation({...before,brief:{...before.brief,tasks:old}}).reason)
  f.accept(first)
  const p=snapshot()
  assert.match(operation({...p,lead:{...p.lead,active:false}}).reason,/权限/)
  const op=operation()
  assert.equal(op.type,'archive',op.reason)
  assert.equal(op.fields.id,first.id)
  assert.equal(op.fields.messageId,first.messageId)
  conflict(()=>f.action(op.type,{...op.fields,messageId:second.messageId}))
  assert.equal(operation().type,'archive')
  const requestId=randomUUID()
  f.action(op.type,{...op.fields,requestId})
  f.restart()
  const saved=snapshot()
  assert.equal(saved.threads.find(t=>t.id===second.threadId).status,'open')
  const restore=operation(saved)
  assert.equal(restore.type,'restore')
  f.action(restore.type,restore.fields)
  const after=snapshot()
  assert.equal(operation(after).type,'archive')
  assert.ok(after.messages.some(m=>m.id===first.messageId))
  assert.equal(after.messages.filter(m=>m.threadId===first.threadId && m.kind==='done').length,1)
  assert.equal(f.workers.length,2)
})

test('member list disables busy sessions and binds the native button to the local thread only',()=>{
  const thread={id:'one',title:'Example',status:'open'}
  const op=memberOperation({},thread,false)
  assert.deepEqual(op.fields,{threadId:'one',status:'done',expectedSessionId:null,expectedProvider:undefined})
  assert.match(memberButton(thread,op,String),/^<button type="button"[^>]*data-id="one"[^>]*>归档<\/button>$/)
  assert.equal(memberOperation({},{...thread,status:'done'},false).fields.status,'open')
  for(const reason of [memberOperation({},thread,false,true),memberOperation({},thread,true),
    memberOperation({},{...thread,sessionStatus:'active'},false),
    memberOperation({},{...thread,lifecycle:'waiting_peer'},false)]) {
    assert.ok(reason.reason)
    assert.match(memberButton(thread,reason,String),/disabled.*归档.*<small/s)
  }
})

test('member list stale archive after automatic cleanup cannot duplicate the archive event',async t=>{
  const f=fixture(t,{policy:'cli'})
  f.send('once',[{...job('once'),oneShot:true}])
  await f.settle()
  f.workers[0].finish()
  const row=(await f.settle()).orders[0]
  f.accept(row)
  assert.equal(f.view().orders[0].archived,1)
  conflict(()=>f.action('archive',{...ids(row),confirm:true}))
  assert.equal(f.store.state().projects[0].messages.filter(m=>m.threadId===row.threadId && m.kind==='done').length,1)
})

test('member list rejects duplicate or stale submissions and permits retry after failure',async()=>{
  const t={id:'target',status:'open'}
  const op=memberOperation({},t,false)
  const gate=Promise.withResolvers()
  const calls=[]
  const send=(type,fields)=>{calls.push([type,fields]);return gate.promise}
  const first=submitMemberOperation(t.id,op,op,send)
  await assert.rejects(submitMemberOperation(t.id,op,op,send),/正在处理/)
  gate.reject(Error('request failed'))
  await assert.rejects(first,/request failed/)
  assert.equal(t.status,'open')
  await assert.rejects(submitMemberOperation(t.id,op,memberOperation({},{...t,status:'done'},false),send),/变化/)
  assert.deepEqual(calls,[['setStatus',{threadId:t.id,status:'done',expectedSessionId:null,expectedProvider:undefined}]])
  await submitMemberOperation(t.id,op,op,async()=>{t.status='done'})
  assert.equal(t.status,'done')
})

test('member list stale confirmation cannot close a rebound session or withdraw a new private message',t=>{
  const f=fixture(t)
  const member=resident(f)
  const current=()=>f.store.state().projects[0].threads.find(row=>row.id===member.grant.threadId)
  const op=memberOperation({},current(),false)
  member.chat('Keep queued')
  const pending=member.pending().messageId
  conflict(()=>f.direct(op.type,op.fields))
  assert.equal(member.pending().messageId,pending)
  assert.equal(current().status,'open')
  member.unbind()
  conflict(()=>f.direct(op.type,op.fields))
  assert.equal(current().status,'open')
})

test('member list guarded local archive and restore preserve the target and its history',t=>{
  const f=fixture(t)
  const {id}=f.direct('createThread',{title:'Local',text:'Original note'})
  const current=()=>f.store.state().projects[0].threads.find(thread=>thread.id===id)
  for(const status of ['done','open']) {
    const op=memberOperation({},current(),false)
    f.direct(op.type,op.fields)
    f.restart()
    assert.equal(current().status,status)
    assert.ok(f.store.state().projects[0].messages.some(m=>m.threadId===id && m.text==='Original note'))
  }
})

test('CLI project test grants are exact, independent of background consent, and do not certify a patch',async t=>{
  const f=fixture(t,{temporaryRepo:true,policy:'cli',shareDetails:true,autoReview:true,autoTest:'node'})
  const cwd=f.store.location(f.projectId)
  const git=async(...args)=>promisify(execFile)('/usr/bin/git',args,{cwd,
    env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}})
  await git('init','-q','--template=')
  writeFileSync(join(cwd,'sample.mjs'),'export const sample = 1\n')
  writeFileSync(join(cwd,'sample.test.mjs'),"import {sample} from './sample.mjs'\nimport assert from 'node:assert'\nassert.ok(sample>0)\n")
  await git('add','sample.mjs','sample.test.mjs')
  await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Fixture')
  const background={name:'',note:'Synthetic task guide.',reference:'',sources:[],allowAuto:true}
  await f.action('saveBackground',{confirm:true,background})
  f.send('text-only',[{...job('old'),mode:'workspace',projectTest:'node'}])
  for(let i=0;i<80 && !f.view().orders.length;i++) await delay(10)
  assert.equal((await f.settle()).orders[0].status,'suggested')
  assert.equal(f.workers.length,0)
  await f.action('saveBackground',{confirm:true,background:{...background,allowCli:true}})
  f.send('release',[{...job('not-granted'),mode:'workspace',projectTest:'npm'},
    {...job('permitted'),mode:'workspace',projectTest:'node'}])
  for(let i=0;i<300 && !f.workers.length;i++) await delay(10)
  const orders=(await f.settle()).orders
  assert.deepEqual(orders.map(r=>r.status),['suggested','suggested','running'])
  const worker=f.workers[0]
  assert.equal(worker.task.execution,'workspace')
  writeFileSync(join(worker.task.path,'sample.mjs'),'export const sample = 2\n')
  worker.finish()
  for(let i=0;i<500 && f.view().orders.at(-1).status==='running';i++) await delay(10)
  const row=(await f.settle()).orders.at(-1)
  assert.equal(row.status,'review',row.error || row.reason)
  assert.equal(row.reported,false)
  conflict(()=>f.action('archive',{...ids(row),confirm:true,allowReported:true}))
  const proof=f.store.lead.orders.inspect(f.store.lead.get(f.projectId),row.key,row.id,'tasks',undefined,'evidence')
  if(proof.projectTest.baseline==='unavailable' && !process.env.THREADS_REQUIRE_ISOLATION) {
    assert.equal(proof.verification,'unverified')
  } else assert.deepEqual(proof.projectTest,{baseline:'pass',candidate:'pass'})
  assert.equal(proof.verification,'unverified')
  assert.equal(row.assessment,undefined)
  assert.equal(f.workers.length,1)
})

test('ordinary reports stay unaccepted across reuse, restart, manual archive and account change',async t=>{
  const f=fixture(t,{policy:'cli'})
  const first=await f.delivered()
  assert.equal(first.reported,true)
  const next=await f.delivered('next',first.threadId)
  assert.equal(next.reported,true)
  assert.equal(f.workers[1].task.resume,true)
  f.restart()
  const {work,orders}=await f.settle()
  assert.deepEqual([work.reported,work.accepted,work.attention,work.next],[2,0,0,undefined])
  assert.ok(orders.every(r=>r.reported && r.verdict===null && !r.archived))
  const archive={...ids(next),confirm:true,allowReported:true}
  conflict(()=>f.action('archive',{...archive,allowReported:false}))
  conflict(()=>f.action('archive',{...archive,confirm:false}))
  conflict(()=>f.action('archive',{...archive,...ids(first)}))
  const switchAccount=()=>f.action('configure',{config:{...f.lead(),profileId:f.other},expectedOwner:f.lead().owner,
    consent:true,allowReported:true})
  f.action('state',{...ids(next),state:'waiting_user',reason:'Waiting for the user.'})
  conflict(()=>switchAccount())
  conflict(()=>f.action('archive',archive))
  f.action('state',{...ids(next),state:'idle'})
  f.action('archive',archive)
  assert.ok(f.view().orders.every(r=>r.archived && r.verdict===null))
  conflict(()=>f.configure({profileId:f.other}))
  switchAccount()
  assert.equal(f.lead().profileId,f.other)
  assert.equal(f.view().work.total,0)
  assert.deepEqual(f.view().orders.map(r=>[r.messageId,r.verdict]),[[first.messageId,null],[next.messageId,null]])
  assert.equal(f.workers.length,2)
})

test('an explicit archive or account switch cannot waive a new prerequisite or changed instructions',async t=>{
  const f=fixture(t)
  const first=await f.delivered()
  const archive=()=>f.action('archive',{...ids(first),confirm:true,allowReported:true})
  const switchAccount=()=>f.action('configure',{config:{...f.lead(),profileId:f.other},expectedOwner:f.lead().owner,
    consent:true,allowReported:true})
  f.send('later dependency',[{...job('next'),after:[first.key]}])
  const dependent=await f.settle()
  assert.equal(dependent.orders[0].reported,false)
  assert.equal(dependent.orders[1].status,'queued')
  conflict(archive)
  conflict(switchAccount)
  assert.equal(f.workers.length,1)
  f.action('cancel',{id:dependent.orders[1].id})
  f.action('saveGuide',{guideVersion:0,goal:'Changed',constraints:'',acceptance:'',confirm:true})
  conflict(archive)
  conflict(switchAccount)
  assert.equal(f.view().orders[0].verdict,null)
  assert.equal(f.workers.length,1)
})
