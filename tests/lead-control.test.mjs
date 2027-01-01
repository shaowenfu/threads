import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {inspectDelivery,sessions} from '../apps/web/src/codex-desktop.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'

const conflict=fn=>assert.throws(fn,{status:409})
const turn=id=>({latest:id,turns:[{id,clients:[],entries:[
  {kind:'prompt',id:randomUUID(),text:id,createdAt:Date.now(),attachments:[]}
]}]})
function fixture(t,managed=false) {
  const home=mkdtempSync(join(tmpdir(),'threads-control-'))
  const owner=randomUUID(),profileId=randomUUID()
  const config={profileId,provider:'openrouter',model:'fixture',effort:'default',policy:'confirm',
    agents:[],shareReports:false,shareMembers:false,maxParallel:2}
  let store,runtime,online=true
  const open=()=>{
    store=openWorkbench(home)
    const cli={request:(op,params)=>store.cli.request(op,params).receipt}
    runtime=createLeadRuntime(store,cli,{
      state:()=>({accounts:online?[{profileId,provider:config.provider,status:'ready',canInfer:true,models:[{id:'fixture'}]}]:[]}),
      provider:()=>online?{id:config.provider}:undefined
    },()=>{})
    runtime.start()
  }
  const close=()=>{runtime.close();store.close()}
  open()
  t.after(()=>{close();rmSync(home,{recursive:true,force:true})})
  const project=()=>store.state().projects[0]
  const {id:projectId,path}=project()
  const session={id:owner,name:'Historical original title'}
  const direct=(p,checked)=>store.action(readRequest({projectId,requestId:randomUUID(),...p}),checked)
  direct({type:managed?'createCoordinator':'bindCoordinator',sessionId:owner},{path,session})
  const lead=()=>store.lead.get(projectId)
  const args=p=>({projectId,version:lead()?.version??0,requestId:randomUUID(),...p})
  const call=(p,proof)=>runtime.action(args(p),proof)
  const settings={type:'configure',expectedOwner:owner,adopt:true,consent:true,config}
  const confirm=role=>({type:'handoff',role,confirm:true})
  const boundary=(lastTurn='turn')=>({owner,project:projectId,path,version:lead()?.version??0,lastTurn})
  const configure=(overrides={},proof=boundary())=>call({...settings,...overrides},proof)
  const restart=fn=>{
    close()
    if(fn) {
      const db=new DatabaseSync(join(home,'workbench.sqlite'))
      try {fn(db)} finally {db.close()}
    }
    open()
  }
  return {get store(){return store},lead,owner,project,projectId,path,direct,session,configure,settings,confirm,
    args,call,boundary,restart,offline(){online=false}}
}

test('the original Desktop has exactly one role and no replacement owner or private timeline import',t=>{
  const f=fixture(t)
  const before=f.store.bindings()[0]
  assert.equal(f.store.sync(before,turn('public-before')),true)
  const proof=f.boundary('public-before')
  conflict(()=>f.configure({adopt:false}))
  conflict(()=>f.call({...f.settings,proof}))
  for(const patch of [{path:'/different'},{owner:randomUUID()},{project:randomUUID()},{lastTurn:null},{version:1}]) {
    conflict(()=>f.configure({},{...proof,...patch}))
  }
  assert.equal(f.project().threads.length,0)
  const request=f.args(f.settings)
  const result=f.call(request,proof)
  assert.deepEqual(f.call(request),result)
  const {handoff,conversation,version}=f.lead()
  assert.equal(version,1)
  assert.equal(handoff.role,'member')
  assert.equal(f.project().threads.length,1)
  const {threadId}=handoff
  assert.equal(f.project().threads[0].sessionId,f.owner)
  assert.equal(f.lead().residents,undefined)
  assert.throws(()=>f.store.requireBridgeOwner(f.owner),{status:403})
  assert.deepEqual(f.store.bindings(),[])
  const after=turn('private-never-copy')
  assert.equal(f.store.sync(before,after),false)
  const chat={type:'sendThread',threadId,provider:'codex-desktop',mode:'queue',text:'private',sessionId:f.owner}
  conflict(()=>f.direct(chat))
  conflict(()=>f.direct({type:'bindThread',threadId,sessionId:null}))
  conflict(()=>f.direct({type:'setStatus',threadId,status:'done'}))
  conflict(()=>f.direct({type:'bindCoordinator',sessionId:null}))
  conflict(()=>f.direct({type:'editProject',name:'old',path:''}))
  f.direct({...chat,roleVersion:version})
  const restore=()=>f.call(f.confirm('coordinator'),f.boundary('private-never-copy'))
  conflict(restore)
  f.restart()
  assert.equal(f.project().threads[0].sessionId,f.owner)
  assert.throws(()=>f.store.requireBridgeOwner(f.owner),{status:403})
  const pending=f.store.pending()[0]
  assert.equal(pending.threadId,threadId)
  assert.ok(f.store.update(pending,{delivery:'answered',reply:'personal answer'}))
  const grant={threadId,provider:'codex-desktop',sessionId:f.owner}
  f.configure({config:{...f.settings.config,residents:[grant]}})
  assert.deepEqual(f.lead().residents,[grant])
  const args=f.args(f.confirm('coordinator'))
  conflict(()=>f.call({...args,confirm:false},f.boundary()))
  conflict(()=>f.call(args,f.boundary(null)))
  f.offline()
  const exact=f.call(args,f.boundary('private-never-copy'))
  assert.deepEqual(f.call(args),exact)
  assert.equal(exact.version,3)
  f.restart()
  assert.equal(f.lead().active,false)
  assert.equal(f.lead().handoff.role,'coordinator')
  assert.equal(f.lead().conversation,conversation)
  assert.deepEqual(f.lead().residents,[])
  assert.equal(f.project().threads[0].sessionId,undefined)
  assert.equal(f.store.requireBridgeOwner(f.owner),undefined)
  conflict(()=>f.direct({...chat,roleVersion:3}))
  conflict(()=>f.direct({type:'sendCoordinator',sessionId:f.owner,text:'wrong',roleVersion:1},{path:f.path,session:f.session}))
  conflict(()=>f.call({type:'send',text:'private'}))
  const exposed=f.store.bindings()[0]
  assert.equal(exposed.resumeAfter,'private-never-copy')
  assert.equal(f.store.sync(before,after),false)
  const late=turn('delayed-member-turn')
  late.turns[0].clients=[pending.messageId]
  const visible=turn('public-after')
  visible.turns.unshift(...late.turns)
  assert.equal(f.store.sync(exposed,visible),true)
  assert.equal(f.store.sync(exposed,turn('late-old-position')),false)
  f.direct({type:'setMode',mode:'work'})
  f.direct({type:'setMode',mode:'create'})
  assert.equal(f.lead().active,false)
  f.call(f.confirm('member'),f.boundary('public-after'))
  assert.equal(f.lead().active,true)
  assert.equal(f.lead().handoff.threadId,threadId)
  assert.equal(f.lead().conversation,conversation)
  conflict(()=>f.direct({...chat,roleVersion:version}))
  assert.equal(f.store.sync(exposed,turn('another-late')),false)
  const texts=f.project().messages.filter(m=>!m.threadId).map(m=>m.text)
  assert.deepEqual(texts.sort(),['public-after','public-before'])
  assert.equal(f.project().messages.find(m=>m.text==='personal answer')?.threadId,threadId)
})

test('unknown deliveries require a separate, exact handoff decision but are never resent or counted as success',t=>{
  const f=fixture(t)
  const send=()=>{
    const {id}=f.direct({type:'sendCoordinator',sessionId:f.owner,text:'delivery to check'},{path:f.path,session:f.session})
    assert.ok(f.store.update(f.store.pending().find(m=>m.messageId===id),{delivery:'unknown'}))
    return id
  }
  const first=send()
  const pending=()=>f.store.lead.control.pendingCheck(f.projectId)
  conflict(()=>f.configure())
  const earlier=pending()
  assert.equal(earlier.items[0].id,first)
  send()
  conflict(()=>f.configure({handoffStamp:earlier.stamp}))
  const final=pending()
  assert.equal(final.items.length,2)
  conflict(()=>f.configure({handoffStamp:final.stamp},{...f.boundary(),owner:randomUUID()}))
  assert.deepEqual(pending(),final)
  f.configure({handoffStamp:final.stamp})
  f.restart()
  assert.equal(pending(),undefined)
  assert.equal(f.store.pending().length,0)
  assert.equal(f.project().messages.filter(m=>m.delivery==='unknown').length,2)
})

test('handoff requires confirming the original CLI receipt even after its source changes',t=>{
  const f=fixture(t)
  f.configure({config:{...f.settings.config,agents:['codex-cli'],shareMembers:true}})
  const source={name:'Synthetic source',confirm:true}
  f.call({type:'saveSource',...source,sourceVersion:0,text:'Version one.'})
  const lead=f.store.lead, orders=lead.orders
  const {id:turnId}=f.call({type:'send',text:'Review the synthetic source.'})
  assert.equal(lead.claim(f.lead()).id,turnId)
  const job={key:'sample',title:'Synthetic review',agent:'codex-cli',mode:'review',priority:1,after:[],
    goal:'Check the example.',scope:'Synthetic local text.',deliverable:'A finding.',acceptance:'Provide a result.',
    context:{name:source.name,version:1}}
  const [{id}]=orders.execute(f.lead(),turnId,[{id:randomUUID(),command:{type:'dispatch',job}}])
  lead.finish(turnId,{text:'Scheduled the synthetic review.',model:'fixture'})
  f.call({type:'approve',ids:[id]})
  const {job:launch}=orders.take([f.lead()])
  const {task}=f.store.cli.request(launch.method,launch.params)
  f.store.cli.identify(task,randomUUID())
  orders.settled(launch.id)
  assert.equal(f.store.cli.finish(task.messageId,'unknown'),true)

  function settleReport(kind) {
    assert.equal(lead.collect(f.lead()),true)
    const report=lead.claim(f.lead())
    assert.equal(report.origin,'reports')
    const [{messageId,kind:receiptKind}]=lead.view(f.projectId).turns.find(turn=>turn.id===report.id).events
    assert.equal(messageId,task.messageId)
    assert.equal(receiptKind,kind)
    lead.finish(report.id,{text:'Recorded the synthetic status.',model:'fixture'})
  }
  settleReport('unknown')
  f.call({type:'saveSource',...source,sourceVersion:1,text:'Version two.'})
  const [stale]=orders.view(f.projectId,f.lead())
  assert.equal(stale.status,'stale')
  assert.equal(stale.delivery,'unknown')
  assert.equal(lead.control.pendingCheck(f.projectId),undefined)
  const restore=()=>f.call(f.confirm('coordinator'),f.boundary())
  conflict(restore)
  assert.equal(f.lead().handoff.role,'member')

  const resolve={type:'resolve',id,messageId:task.messageId,confirm:true}
  conflict(()=>f.call({...resolve,confirm:false}))
  conflict(()=>f.call({...resolve,messageId:randomUUID()}))
  assert.equal(orders.view(f.projectId,f.lead())[0].delivery,'unknown')
  f.call(resolve)
  settleReport('cancelled')
  restore()
  assert.equal(f.lead().handoff.role,'coordinator')
  assert.equal(f.store.coordinatorFor(f.projectId).id,f.owner)
  assert.doesNotThrow(()=>f.store.requireBridgeOwner(f.owner))
  assert.deepEqual(f.store.pending(),[])
  assert.deepEqual(orders.view(f.projectId,f.lead()).map(row=>[row.id,row.messageId,row.attempt,row.delivery]),
    [[id,task.messageId,1,'cancelled']])
  assert.equal(f.project().messages.filter(message=>message.threadId===task.threadId && message.kind==='prompt').length,1)
})

test('upgrading a legacy work project freezes its recipient until explicit configuration',t=>{
  const f=fixture(t)
  f.configure()
  f.direct({type:'setMode',mode:'work'})
  const id=f.lead().conversation
  f.restart(db=>{
    db.exec("DELETE FROM child_bindings; DELETE FROM messages; DELETE FROM threads; DROP TABLE lead_control")
  })
  assert.equal(f.lead().active,false)
  f.direct({type:'setMode',mode:'create'})
  f.restart()
  assert.equal(f.lead().active,false)
  assert.equal(f.lead().handoff,undefined)
  conflict(()=>f.configure({adopt:false}))
  f.configure()
  assert.equal(f.lead().active,true)
  assert.equal(f.lead().conversation,id)
  assert.equal(f.project().threads.length,1)
})

test('an old managed Codex retains its original native identity and cannot become a Desktop by name',t=>{
  const f=fixture(t,true)
  const native=randomUUID()
  f.store.identifyLead(f.projectId,f.owner,native)
  f.configure()
  assert.deepEqual(f.lead().handoff,{managed:true,name:f.session.name,role:'member',threadId:null})
  for(const id of [native,f.owner]) assert.throws(()=>f.store.requireBridgeOwner(id),{status:403})
  f.call(f.confirm('coordinator'))
  assert.equal(f.store.leadId(f.projectId,f.owner),native)
  f.restart()
  assert.equal(f.lead().active,false)
  f.call(f.confirm('member'))
  assert.equal(f.project().threads.length,0)
  const fresh=fixture(t,true)
  fresh.configure()
  assert.equal(fresh.lead().handoff,undefined)
  conflict(()=>fresh.call(fresh.confirm('coordinator')))
})

test('a fresh idle boundary clears only a stale Desktop progress marker, keeping the unresolved record',t=>{
  const f=fixture(t)
  f.restart(db=>db.prepare("INSERT INTO desktop_activity VALUES (?,?,?,?)")
    .run(f.projectId,'lost-old-turn','prompt',JSON.stringify({status:'running',steps:[]})))
  const before=f.store.bindings()[0]
  conflict(()=>f.call(f.settings))
  assert.equal(f.store.activity(before,'lost-old-turn').status,'running')
  f.configure()
  assert.equal(f.store.activity(before,'lost-old-turn').status,'unconfirmed')
})

test('absent confirmed main turns need a positive idle observation before handoff review',async()=>{
  const turnId=randomUUID()
  const d={messageId:randomUUID(),turnId,sessionId:randomUUID(),threadId:null,createdAt:Date.now()-130000,delivery:'running'}
  let checked=0
  const idle=async()=>{checked++;return true}
  const empty=async()=>({data:[]})
  await assert.rejects(inspectDelivery(async()=>{throw Error('closed')},d,idle))
  assert.equal(await inspectDelivery(empty,{...d,createdAt:Date.now()},idle),undefined)
  assert.equal(checked,0)
  assert.equal(await inspectDelivery(empty,d,async()=>false),undefined)
  const receipt=await inspectDelivery(empty,d,idle)
  assert.equal(receipt.delivery,'unknown')
  assert.equal(receipt.turnId,turnId)
  const original={id:d.sessionId,cwd:'/project',source:'vscode',status:{type:'idle'}}
  const conflicting=await sessions(async()=>({data:[original,{...original,status:{type:'active'}}]}),'/project')
  assert.equal(conflicting.length,1)
  assert.equal(conflicting[0].status,'unknown')
})

test('a completed plain report permits explicit handoff without changing its verdict',t=>{
  const f=fixture(t)
  f.configure({config:{...f.settings.config,agents:['codex-cli']}})
  const lead=f.store.lead, orders=lead.orders
  const {id:turnId}=f.call({type:'send',text:'Review this sample.'})
  lead.claim(f.lead())
  const job={key:'sample',title:'Synthetic review',agent:'codex-cli',mode:'review',priority:1,after:[],
    goal:'Check the example.',scope:'Sample only.',deliverable:'A finding.',acceptance:'Provide a result.'}
  const [{id}]=orders.execute(f.lead(),turnId,[{id:randomUUID(),command:{type:'dispatch',job}}])
  lead.finish(turnId,{text:'Scheduled.',model:'fixture'})
  f.call({type:'approve',ids:[id]})
  const {job:launch}=orders.take([f.lead()])
  const {task}=f.store.cli.request(launch.method,launch.params)
  f.store.cli.identify(task,randomUUID())
  orders.settled(launch.id)
  f.store.cli.finish(task.messageId,'answered','Delivered a finding.')
  const handoff=allowReported=>f.call({...f.confirm('coordinator'),allowReported},f.boundary())
  conflict(()=>handoff(true))
  lead.collect(f.lead())
  const summary=lead.claim(f.lead())
  lead.finish(summary.id,{text:'The member reported a finding.',model:'fixture'})
  conflict(()=>handoff(false))
  handoff(true)
  assert.equal(f.lead().handoff.role,'coordinator')
  const [row]=orders.view(f.projectId,f.lead())
  assert.equal(row.messageId,task.messageId)
  assert.equal(row.verdict,null)
  assert.equal(row.archived,0)
})

test('a legacy member can resume its original Desktop and retains a right-pane thread for a later handoff',t=>{
  const f=fixture(t)
  const original=f.store.bindings()[0]
  assert.ok(f.store.sync(original,turn('visible-before-upgrade')))
  f.configure({},f.boundary('visible-before-upgrade'))
  const {conversation,version}=f.lead()
  f.restart(db=>db.exec('DELETE FROM child_bindings; DELETE FROM messages WHERE thread_id IS NOT NULL; DELETE FROM threads; DROP TABLE lead_control'))
  assert.deepEqual(f.lead().handoff,{role:'member',name:f.session.name,managed:false,threadId:null})
  assert.equal(f.lead().active,true)
  assert.equal(f.project().threads.length,0)
  assert.deepEqual(f.store.bindings(),[])
  const request=f.args(f.confirm('coordinator'))
  assert.deepEqual(f.store.lead.probe(request),{project:f.projectId,path:f.path,owner:f.owner,version})

  conflict(()=>f.call({...request,confirm:false},f.boundary()))
  conflict(()=>f.call(request))
  conflict(()=>f.call(request,{...f.boundary(),owner:randomUUID()}))
  conflict(()=>f.call(request,f.boundary(null)))
  const {id:queued}=f.call({type:'send',text:'Pending before handoff.'})
  conflict(()=>f.call(request,f.boundary('private-native-boundary')))
  assert.equal(f.project().threads.length,0)
  assert.equal(f.store.lead.claim(f.lead()).id,queued)
  f.store.lead.finish(queued,{text:'Completed the pending fixture.',model:'fixture'})

  const result=f.call(request,f.boundary('private-native-boundary'))
  assert.deepEqual(result,{id:conversation,version:version+1})
  assert.deepEqual(f.call(request),result)
  assert.equal(f.store.lead.probe(request),undefined)
  f.restart()
  assert.equal(f.lead().active,false)
  assert.equal(f.lead().handoff.role,'coordinator')
  const {threadId}=f.lead().handoff
  assert.ok(threadId)
  assert.equal(f.project().threads.length,1)
  assert.equal(f.project().threads[0].id,threadId)
  assert.equal(f.project().threads[0].sessionId,undefined)
  const bound=f.store.bindings()[0]
  assert.equal(bound.sessionId,f.owner)
  assert.equal(bound.resumeAfter,'private-native-boundary')
  assert.ok(!f.project().messages.some(message=>message.text==='private-native-boundary'))
  assert.ok(f.project().messages.some(message=>message.text==='visible-before-upgrade'))

  f.call(f.confirm('member'),f.boundary('private-native-boundary'))
  assert.equal(f.lead().active,true)
  assert.equal(f.lead().handoff.threadId,threadId)
  assert.equal(f.project().threads[0].sessionId,f.owner)
  assert.equal(f.lead().conversation,conversation)
})

test('legacy Desktop recovery does not offer an idle probe for local, managed, or ownerless projects',t=>{
  const local=fixture(t)
  local.configure()
  local.restart(db=>db.exec(`
    DELETE FROM child_bindings; DELETE FROM messages WHERE thread_id IS NOT NULL; DELETE FROM threads;
    UPDATE lead_settings SET local=1;
    UPDATE lead_control SET kind='legacy',thread_id=NULL;
  `))
  const managed=fixture(t,true)
  managed.store.identifyLead(managed.projectId,managed.owner,randomUUID())
  managed.configure()
  managed.restart(db=>db.exec("UPDATE lead_control SET kind='legacy'"))
  const orphan=fixture(t)
  orphan.configure()
  orphan.restart(db=>db.exec(`
    DELETE FROM child_bindings; DELETE FROM messages WHERE thread_id IS NOT NULL; DELETE FROM threads;
    UPDATE lead_settings SET owner='missing-owner';
    UPDATE lead_control SET kind='legacy',thread_id=NULL;
  `))
  for (const f of [local,managed,orphan]) {
    assert.equal(f.lead()?.handoff,undefined)
    const request=f.args(f.confirm('coordinator'))
    assert.equal(f.store.lead.probe(request),undefined)
    conflict(()=>f.call(request,f.boundary()))
  }
})

test('an explicit return from Desktop can collect dormant cancellations without dropping a pending report',t=>{
  const f=fixture(t)
  f.configure()
  f.call(f.confirm('coordinator'),f.boundary())
  f.offline()
  const {conversation}=f.lead()
  f.restart(db=>{
    for(const kind of ['cancelled','failed']) {
      const id=randomUUID()
      db.prepare("INSERT INTO messages VALUES (?, ?, NULL, 'message','Synthetic receipt', 100)").run(id,f.projectId)
      db.prepare("INSERT INTO deliveries(message_id,session_id,session_name,delivery) VALUES (?,?,'Test',?)")
        .run(id,f.owner,kind)
      db.prepare(`INSERT INTO lead_inbox(event_id,project_id,conversation,message_id,kind,created)
        VALUES (?,?,?,?,?,100)`).run(randomUUID(),f.projectId,conversation,id,kind)
    }
  })
  const giveBack=()=>f.call(f.confirm('member'),f.boundary())
  conflict(giveBack)
  f.restart(db=>db.exec("UPDATE lead_inbox SET kind='cancelled'"))
  conflict(giveBack)
  f.restart(db=>db.exec("UPDATE deliveries SET delivery='cancelled'"))
  conflict(()=>f.call({...f.confirm('member'),confirm:false},f.boundary()))
  giveBack()
  assert.equal(f.lead().active,true)
  assert.equal(f.lead().conversation,conversation)
  assert.equal(f.store.pending().length,0)
  f.restart(db=>{
    assert.equal(db.prepare("SELECT count(*) n FROM lead_inbox WHERE kind='cancelled' AND conversation=?").get(conversation).n,2)
    assert.equal(db.prepare("SELECT count(*) n FROM deliveries WHERE delivery='cancelled'").get().n,2)
  })
})
