import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {CodexSubscriptionProvider} from '../packages/adapters/src/responses-provider.ts'

const model='sample'
const message={type:'message',role:'assistant',content:[{type:'output_text',text:'Acknowledged.'}]}
const dispatch={type:'function_call',id:'item-a',call_id:'call-a',name:'dispatch',
  arguments:JSON.stringify({key:'check',title:'Check',agent:'codex-cli',mode:'review',goal:'Check the sample.',
    scope:'Sample only.',deliverable:'A report.',acceptance:'Cite one fact.'})}
const frame=(event,headers={})=>new Response('data: '+JSON.stringify(event)+'\n\n',
  {headers:{'content-type':'text/event-stream',...headers}})
const complete=(fields={},headers)=>frame({type:'response.completed',response:{
  status:'completed',model,id:'response-'+randomUUID(),output:[message],...fields
}},headers)

// Exercise the actual Responses parser, account lease and Coordinator. Every
// response comes from this in-process fixture, including catalog and key checks.
async function fixture(t,subscription=false) {
  const home=mkdtempSync(join(tmpdir(),'threads-lead-accounts-'))
  const store=openWorkbench(home)
  const {id:projectId}=store.action(readRequest({type:'createProject',requestId:randomUUID(),name:'Account test'}))
  const provider=subscription?'codex-subscription':'openrouter'
  const secret=(subscription?'fixture-token-':'sk-or-fixture-')+randomUUID()
  const posts=[],workers=[],replies=[]
  let verified=true,notifications=0,exposed=false,catalog=[model,'other']
  let runtime,accounts,profileId,client
  const view=()=>runtime.view(projectId)
  function changed() {
    notifications++
    if(!runtime) return
    if(JSON.stringify([view(),accounts.state()]).includes(secret)) exposed=true
    runtime.kick()
  }
  async function fake(url,init) {
    if(url.endsWith('/key')) return verified?Response.json({data:{}}):Response.json({error:{}},{status:401})
    if(url.endsWith('/models')) return Response.json(subscription?
      {models:[{slug:model,display_name:'Sample',visibility:'list'}]}:{data:catalog.map(id=>({id,name:id}))})
    if(!url.endsWith('/responses')) throw Error('Unexpected fixture request')
    posts.push({signal:init.signal,body:JSON.parse(init.body)})
    return replies.shift()??complete()
  }
  async function run(task,progress,signal,identify) {
    identify(randomUUID())
    workers.push(task.messageId)
    return 'Synthetic delivery'
  }
  const cli=createCliRunner(store.cli,run,changed,run,run)
  t.after(()=>{
    runtime?.close()
    cli.close()
    accounts?.close?.()
    store.close()
    rmSync(home,{recursive:true,force:true})
  })
  if(subscription) {
    // Supply the authenticated identity directly, without a login listener.
    profileId=randomUUID()
    client=new CodexSubscriptionProvider(async()=>secret,{fetch:fake})
    const models=await client.listModels(profileId)
    accounts={
      state:()=>({accounts:[{provider,profileId,canInfer:true,status:'ready',models}]}),
      provider:(id,profile)=>id===provider && profile===profileId?client:undefined
    }
  } else {
    accounts=createModelAccounts(home,{fetch:fake,changed})
    const connected=await accounts.execute({type:'connectOpenRouter',key:secret})
    profileId=connected.profileId
  }
  runtime=createLeadRuntime(store,cli,accounts,changed)
  runtime.start()
  const action=(type,fields={})=>runtime.action({type,projectId,version:1,requestId:randomUUID(),...fields})
  const configure=(projectId,selected)=>action('configure',{projectId,version:0,consent:true,expectedOwner:null,config:{
    provider,profileId,model:selected,effort:'default',agents:['codex-cli'],policy:'auto',maxParallel:1,
    shareReports:false,shareMembers:false
  }})
  configure(projectId,model)
  async function settle() {
    for(let i=0;i<100;i++) {
      const before=notifications
      runtime.kick()
      await tick()
      if(before===notifications) return view().coordination
    }
    assert.fail('Unexpected dispatch loop')
  }
  function checkRedaction() {
    assert.equal(exposed,false,'An account or Coordinator update contained the credential')
    assert.equal(JSON.stringify(view()).includes(secret),false,'A public trace contained the credential')
    for(const name of readdirSync(home).filter(n=>n.startsWith('workbench.sqlite'))) {
      assert.equal(readFileSync(join(home,name)).includes(secret),false,'A database file contained the credential')
    }
  }
  return {action,settle,view,workers,posts,secret,replies,checkRedaction,
    send:text=>action('send',{text}),
    paused:()=>client.isPaused(profileId),
    otherProject() {
      const {id}=store.action(readRequest({type:'createProject',requestId:randomUUID(),name:'Other model'}))
      configure(id,'other')
      return {send:text=>action('send',{projectId:id,text}),view:()=>runtime.view(id)}
    },
    refresh(valid=true,models=catalog) {
      verified=valid
      catalog=models
      return subscription?client.listModels(profileId):accounts.execute({type:'refresh',provider,profileId})
    }}
}

for(const reconnectFirst of [true,false]) {
  test('failed verification invalidates a late dispatch arriving '+(reconnectFirst?'after':'before')+' reconnect',async t=>{
    const f=await fixture(t)
    // Intentionally ignore the transport signal. A late response may already
    // be in memory when the account loses authorization.
    const late=Promise.withResolvers()
    f.replies.push(late.promise)
    f.send('Old request')
    assert.equal((await f.settle()).turns[0].status,'running')
    assert.equal(f.posts.length,1)
    await assert.rejects(f.refresh(false),{status:400})
    assert.equal(f.view().lead.connected,false)
    if(reconnectFirst) await f.refresh()
    late.resolve(complete({output:[dispatch]}))
    await f.settle()
    if(!reconnectFirst) await f.refresh()
    if(f.view().lead.hold) f.action('resume')
    const {orders,turns}=await f.settle()
    assert.deepEqual(orders,[])
    assert.equal(f.workers.length,0)
    assert.equal(f.posts[0].signal.aborted,true)
    assert.equal(f.posts.length,1)
    assert.ok(['failed','cancelled','unknown'].includes(turns[0].status))
    f.send('New request')
    assert.equal((await f.settle()).turns[1].status,'completed')
    assert.equal(f.posts.length,2)
    assert.equal(f.posts[1].body.input.at(-1).content,'New request')
  })
}

test('catalog removal aborts only the missing model and rediscovery cannot revive an old tool',async t=>{
  const f=await fixture(t)
  const other=f.otherProject()
  const removed=Promise.withResolvers(),allowed=Promise.withResolvers()
  f.replies.push(removed.promise,allowed.promise)
  f.send('This model will disappear')
  await f.settle()
  other.send('Keep this request running')
  await f.settle()
  assert.deepEqual(f.posts.map(p=>p.body.model),[model,'other'])
  await f.refresh(true,['other'])
  await f.settle()
  assert.equal(f.view().lead.connected,false)
  assert.equal(other.view().lead.connected,true)
  assert.equal(f.posts[0].signal.aborted,true)
  assert.equal(f.posts[1].signal.aborted,false)
  allowed.resolve(complete({model:'other'}))
  await f.settle()
  assert.equal(other.view().coordination.turns[0].status,'completed')
  await f.refresh(true,[model,'other'])
  assert.equal(f.view().lead.connected,true)
  removed.resolve(complete({output:[dispatch]}))
  await f.settle()
  if(f.view().lead.hold) f.action('resume')
  f.send('Fresh request after rediscovery')
  const {orders,turns}=await f.settle()
  assert.deepEqual(orders,[])
  assert.equal(f.workers.length,0)
  assert.ok(['failed','cancelled','unknown'].includes(turns[0].status))
  assert.equal(turns[1].status,'completed')
  assert.deepEqual(f.posts.map(p=>p.body.model),[model,'other',model])
})

const echoes=[
  ['response ID',key=>complete({id:'response-'+key})],
  ['model name',key=>complete({model:key})],
  ['service request ID',key=>complete({},{'x-request-id':key})],
  ['error request ID',key=>Response.json({error:{message:key}},{status:429,headers:{'x-request-id':key}})],
  ['tool call ID',key=>complete({output:[{...dispatch,call_id:key}]})],
  ['tool arguments',key=>complete({output:[{...dispatch,
    arguments:JSON.stringify({...JSON.parse(dispatch.arguments),goal:'Synthetic echo '+key})}]})],
  ['assistant text',key=>complete({output:[{...message,content:[{type:'output_text',text:'Synthetic echo '+key}]}]})],
  ['joined subscription reply',key=>complete({output:[{...message,content:[
    {type:'output_text',text:key.slice(0,20)},{type:'output_text',text:key.slice(20)}
  ]}]}),true]
]
for(const [field,echo,subscription] of echoes) {
  test('a credential reflected in the '+field+' never reaches a trace, SQLite or a worker',async t=>{
    const f=await fixture(t,subscription)
    f.replies.push(echo(f.secret))
    f.send('Check a reflected field')
    const {turns,orders}=await f.settle()
    f.checkRedaction()
    assert.equal(turns[0].traces.length,1)
    assert.equal(orders.length,0)
    assert.equal(f.workers.length,0)
    assert.equal(f.posts.length,1)
  })
}

test('a normal authorized response can dispatch and continue with a clean trace',async t=>{
  const f=await fixture(t)
  f.replies.push(complete({output:[dispatch]}))
  f.send('Dispatch once')
  const {turns,orders}=await f.settle()
  assert.equal(turns[0].status,'completed')
  assert.equal(turns[0].traces.length,2)
  assert.deepEqual(orders.map(o=>o.status),['review'])
  assert.equal(f.workers.length,1)
  f.checkRedaction()
})

test('a subscription quota hold survives discovery and resumes only unsent input on explicit consent',async t=>{
  const f=await fixture(t,true)
  const code='subscription_sharing_usage_limit_exceeded'
  f.replies.push(frame({type:'response.failed',response:{error:{code}}}))
  f.send('Do not replay')
  f.send('Next in line')
  const states=async()=>(await f.settle()).turns.map(r=>r.status)
  assert.deepEqual(await states(),['failed','queued'])
  assert.equal(f.view().coordination.turns[0].error.code,code)
  assert.ok(f.view().lead.hold)
  assert.ok(f.paused())
  await f.refresh()
  assert.throws(()=>f.action('resume',{version:0}),{status:409})
  assert.deepEqual(await states(),['failed','queued'])
  assert.ok(f.paused())
  assert.equal(f.posts.length,1)
  f.action('resume')
  assert.deepEqual(await states(),['failed','completed'])
  assert.equal(f.paused(),false)
  assert.ok(!f.view().lead.hold)
  assert.deepEqual(f.posts.map(p=>p.body.input.at(-1).content),['Do not replay','Next in line'])
})
