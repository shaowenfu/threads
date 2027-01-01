import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {createAgentResources,normalizeCodexFacts} from '../apps/web/src/agent-resources.ts'
import {codexCapabilities} from '../apps/web/src/codex-run.ts'

const epoch=1_800_000_000_000
const basic=['codex-cli','claude-cli','agy-cli']
const listed=[
  {model:'gpt-6.2-sol',default:true,efforts:['low','medium']},
  {model:'gpt-6.3-astra',default:false,efforts:['high','xhigh']},
]
const fresh={
  models:listed,catalogComplete:true,available:true,
  windows:[{scope:'primary',usedPercent:54,resetsAt:epoch/1000+100}],
}

function fixture(t,probe) {
  const db=new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY);
    CREATE TABLE messages (id TEXT PRIMARY KEY,project_id TEXT,body TEXT);
    CREATE TABLE deliveries (message_id TEXT PRIMARY KEY,provider TEXT,delivery TEXT,source TEXT);
    CREATE TABLE run_evidence (message_id TEXT PRIMARY KEY,usage TEXT,verification TEXT);
  `)
  t.after(()=>db.close())
  const projectId=randomUUID()
  const other=randomUUID()
  for(const id of [projectId,other]) db.prepare('INSERT INTO projects VALUES (?)').run(id)
  let current=epoch
  const resources=createAgentResources({db,probe,clock:()=>current})
  const scope={projectId,agents:basic,allowed:basic,probeCodex:true}
  function receipt({project=projectId,agent='codex-cli',model=listed[0].model,delivery='answered',source=null,verified=false,malformed=false}={}) {
    const messageId=randomUUID()
    db.prepare('INSERT INTO messages VALUES (?,?,?)').run(messageId,project,'opaque-project-body')
    db.prepare('INSERT INTO deliveries VALUES (?,?,?,?)').run(messageId,agent,delivery,source)
    db.prepare('INSERT INTO run_evidence VALUES (?,?,?)').run(messageId,
      malformed?'invalid':JSON.stringify({model,token:'never-export',count:9145}),
      malformed?'invalid':JSON.stringify({status:verified?'passed':'failed',url:'https://fixture.invalid/private'}))
  }
  return {resources,scope,receipt,other,advance(ms){current+=ms}}
}

test('App Server pagination preserves real identifiers and emits only structured catalog and quota fields',async()=>{
  const requests=[]
  const rpc=async(method,params)=>{
    requests.push({method,params})
    if (method==='model/list') {
      if (!params.cursor) return {data:[
        {model:listed[0].model,displayName:'omit display name',isDefault:true,
          supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'},{reasoningEffort:'low'}]},
        {model:'hidden-fixture',hidden:true},
      ],nextCursor:'continue-fixture'}
      return {data:[
        {model:listed[0].model,supportedReasoningEfforts:[]},
        {model:listed[1].model,isDefault:false,
          supportedReasoningEfforts:[{reasoningEffort:'high'},null,{reasoningEffort:'xhigh'}]},
      ],nextCursor:null}
    }
    assert.equal(method,'account/rateLimits/read')
    return {ordinaryUsageAllowed:true,accountId:'omit account',rateLimits:{limitName:'omit quota name',
      primary:{usedPercent:37.25,resetsAt:epoch,windowDurationMins:300,comment:'omit quota comment'},
      secondary:{usedPercent:88,resetsAt:epoch/1000+100,windowDurationMins:10080},
      credits:{balance:900}}}
  }
  const before=Date.now()
  const value=await codexCapabilities(rpc)
  assert.deepEqual(value.models,listed)
  assert.equal(value.available,true)
  assert.equal(value.catalogComplete,true)
  assert.deepEqual(value.windows,[
    {scope:'primary',usedPercent:37.2,resetsAt:epoch/1000,windowDurationMins:300},
    {scope:'secondary',usedPercent:88,resetsAt:epoch/1000+100,windowDurationMins:10080},
  ])
  assert.ok(value.asOf>=before && value.asOf<=Date.now())
  assert.deepEqual(requests,[
    {method:'model/list',params:{limit:50,includeHidden:false}},
    {method:'model/list',params:{limit:50,includeHidden:false,cursor:'continue-fixture'}},
    {method:'account/rateLimits/read',params:{}},
  ])
  assert.ok(!JSON.stringify(value).includes('omit'))
})

test('broken or looping catalogs remain partial and never turn a model field into a boolean',async()=>{
  let pages=0
  const partial=await codexCapabilities(async method=>{
    if (method==='account/rateLimits/read') throw Error('fixture unavailable')
    pages++
    return {data:[{model:true},{model:'gpt-fixture'},{model:'https://fixture.invalid'},
      {model:'sk-fixture-secret-name'}],nextCursor:'repeat'}
  })
  assert.equal(pages,2)
  assert.equal(partial.catalogComplete,false)
  assert.equal(partial.available,null)
  assert.deepEqual(partial.models,[{model:'gpt-fixture',default:false,efforts:[]}])
  assert.deepEqual(partial.windows,[])

  pages=0
  const bounded=await codexCapabilities(async method=>{
    if (method==='account/rateLimits/read') return {ordinaryUsageAllowed:'false',rateLimits:{primary:{usedPercent:-30}}}
    return {data:[{model:'example-'+(++pages)}],nextCursor:String(pages)}
  })
  assert.equal(pages,8)
  assert.equal(bounded.catalogComplete,false)
  assert.equal(bounded.available,null)
  assert.deepEqual(bounded.windows,[])
})

test('an aborted native probe does not advance to more pages or an account read',async()=>{
  const stop=new AbortController()
  const methods=[]
  await assert.rejects(codexCapabilities(async method=>{
    methods.push(method)
    stop.abort()
    return {data:[],nextCursor:'page-2'}
  },stop.signal),{name:'AbortError'})
  assert.deepEqual(methods,['model/list'])
})

test('discovery requires its own consent and is restricted to allowed selected Codex in an existing project',async t=>{
  const calls=[]
  const {resources,scope}=fixture(t,async request=>{
    calls.push(request)
    return fresh
  })
  const declined={...scope,probeCodex:false}
  const notShared={...scope,allowed:['claude-cli']}
  const notSelected={...scope,agents:['agy-cli']}
  const nonexistent={...scope,projectId:randomUUID()}
  for(const view of [declined,notShared,notSelected,nonexistent,{...scope,projectId:'bad project'}]) {
    await resources.refresh(view)
  }
  assert.deepEqual(calls,[])
  assert.equal(resources.snapshot(declined).agents['codex-cli'].availability,'unknown')
  assert.deepEqual(Object.keys(resources.snapshot(notShared).agents),['claude-cli'])
  assert.deepEqual(Object.keys(resources.snapshot(notSelected).agents),['agy-cli'])
  assert.deepEqual(resources.snapshot(nonexistent).agents,{})
  await resources.refresh(scope)
  assert.deepEqual(calls,[{projectId:scope.projectId,agent:'codex-cli'}])
  assert.equal(resources.snapshot(scope).agents['codex-cli'].availability,'available')
  assert.deepEqual(resources.snapshot(declined).agents['codex-cli'].models,[])
  assert.deepEqual(resources.snapshot(declined).agents['codex-cli'].quota,{status:'unknown'})
})

test('pending reads coalesce, stay project-scoped, and expire without blocking a snapshot',async t=>{
  const gates=[]
  const {resources,scope,other,advance}=fixture(t,request=>{
    const gate=Promise.withResolvers()
    gates.push({...gate,request})
    return gate.promise
  })
  const first=resources.refresh(scope)
  assert.equal(resources.refresh(scope),first)
  await Promise.resolve()
  assert.equal(gates.length,1)
  const someoneElse={...scope,projectId:other}
  assert.equal(resources.snapshot(someoneElse).agents['codex-cli'].availability,'unknown')
  assert.equal(resources.snapshot(scope).agents['codex-cli'].availability,'unknown')
  gates[0].resolve(fresh)
  await first
  await resources.refresh(scope)
  assert.equal(gates.length,1)
  assert.equal(resources.snapshot(scope).agents['codex-cli'].availability,'available')
  assert.equal(resources.snapshot(someoneElse).agents['codex-cli'].availability,'unknown')
  advance(15_000)
  assert.equal(resources.snapshot(scope).agents['codex-cli'].availability,'unknown')
  const next=resources.refresh(scope)
  await Promise.resolve()
  assert.equal(gates.length,2)
  gates[1].reject(Error('raw failure omitted'))
  await next
  await resources.refresh(scope)
  assert.equal(gates.length,2)
  assert.deepEqual(resources.snapshot(scope).agents['codex-cli'].quota,{status:'unknown'})
})

test('history uses only the original project and selected providers, retaining counts without private model strings',async t=>{
  const {resources,scope,receipt,other}=fixture(t,async()=>fresh)
  receipt({verified:true})
  receipt({delivery:'failed'})
  receipt({model:'private-custom-alias',malformed:false})
  receipt({malformed:true})
  receipt({model:listed[1].model,source:'member-chat'})
  receipt({model:listed[1].model,source:'team-exchange'})
  receipt({model:listed[1].model,project:other})
  receipt({model:listed[1].model,delivery:'running'})
  receipt({agent:'claude-cli',model:'sonnet'})
  receipt({agent:'claude-cli',model:'my-private-endpoint/model'})
  receipt({agent:'agy-cli',model:'my-other-private-endpoint/model'})
  await resources.refresh(scope)
  const {agents}=resources.snapshot(scope)
  assert.deepEqual(agents['codex-cli'].observed,[
    {model:null,runs:2,answered:2,failed:0,verified:0},
    {model:listed[0].model,runs:2,answered:1,failed:1,verified:1},
  ])
  assert.deepEqual(agents['claude-cli'].models.filter(model=>model.kind==='alias').map(model=>model.id),['haiku','sonnet','opus'])
  assert.equal(agents['claude-cli'].models.find(model=>model.id==='MiniMax-M4')?.kind,'preset')
  assert.equal(agents['claude-cli'].models.some(model=>model.id==='default'),false)
  assert.deepEqual(agents['claude-cli'].observed,[
    {model:null,runs:1,answered:1,failed:0,verified:0},
    {model:'sonnet',runs:1,answered:1,failed:0,verified:0},
  ])
  assert.equal(agents['agy-cli'].customModel,true)
  assert.equal(agents['agy-cli'].availability,'unknown')
  assert.equal(agents['agy-cli'].modelSource,'unknown')
  assert.deepEqual(agents['agy-cli'].quota,{status:'unknown'})
  assert.deepEqual(agents['agy-cli'].observed,[{model:null,runs:1,answered:1,failed:0,verified:0}])
  const serialized=JSON.stringify(agents)
  for(const secret of ['private','never-export','opaque-project-body','fixture.invalid','9145']) {
    assert.ok(!serialized.includes(secret))
  }
})

test('model, history and quota snapshots are bounded and untrusted metadata does not leave the collector',async t=>{
  const input={...fresh,models:Array.from({length:400},(_,i)=>({model:'model-'+i+'-'.repeat(54),default:false,
    efforts:Array.from({length:90},(_,j)=>'effort-'+j+'-'.repeat(10)),accessToken:'raw fixture token'})),
    windows:[{scope:'primary',usedPercent:99.96,resetsAt:epoch+60_000,account:'raw fixture account'},
      {scope:'secondary',usedPercent:1001,windowDurationMins:undefined},{scope:'extra',usedPercent:180}]}
  const {resources,scope,receipt}=fixture(t,async()=>input)
  for(let i=0;i<100;i++) receipt()
  await resources.refresh(scope)
  const snapshot=resources.snapshot(scope)
  assert.equal(snapshot.agents['codex-cli'].models.length,12)
  assert.ok(snapshot.agents['codex-cli'].models.every(model=>model.efforts.length===8))
  assert.equal(snapshot.agents['codex-cli'].catalogComplete,false)
  assert.equal(snapshot.agents['codex-cli'].observed[0].runs,64)
  assert.equal(snapshot.agents['codex-cli'].quota.windows[0].usedPercent,99.9)
  assert.equal(snapshot.agents['codex-cli'].quota.windows[0].resetsAt,epoch/1000+60)
  assert.ok(!JSON.stringify(snapshot).includes('raw fixture'))
  assert.ok(JSON.stringify(snapshot).length<5200)
  snapshot.agents['codex-cli'].models[0].efforts.push('mutated')
  assert.ok(!JSON.stringify(resources.snapshot(scope)).includes('mutated'))
  assert.equal(normalizeCodexFacts(null),undefined)
})

test('quota updates and Codex logout invalidate old data, including a late response after reconnect',async t=>{
  const pending=[]
  const {resources,scope,other}=fixture(t,(request,signal)=>{
    const gate=Promise.withResolvers()
    pending.push({...gate,request,signal})
    return gate.promise
  })
  const sibling={...scope,projectId:other}
  const first=resources.refresh(scope)
  const second=resources.refresh(sibling)
  await Promise.resolve()
  pending[0].resolve(fresh)
  pending[1].resolve(fresh)
  await Promise.all([first,second])
  assert.equal(resources.snapshot(scope).agents['codex-cli'].quota.windows[0].usedPercent,54)

  resources.invalidate(scope.projectId)
  assert.equal(resources.snapshot(scope).agents['codex-cli'].availability,'unknown')
  assert.equal(resources.snapshot(sibling).agents['codex-cli'].availability,'available')
  const changing=resources.refresh(scope)
  await Promise.resolve()
  pending[2].resolve({...fresh,windows:[{scope:'primary',usedPercent:79,resetsAt:epoch/1000+100}]})
  await changing
  assert.equal(resources.snapshot(scope).agents['codex-cli'].quota.windows[0].usedPercent,79)

  resources.invalidate()
  const leaving=resources.refresh(scope)
  await Promise.resolve()
  resources.invalidate()
  assert.equal(pending[3].signal.aborted,true)
  assert.equal(resources.snapshot(sibling).agents['codex-cli'].availability,'unknown')
  const reconnected=resources.refresh(scope)
  await Promise.resolve()
  pending[4].resolve({...fresh,models:[{model:'new-account-model',default:true,efforts:[]}],windows:[]})
  await reconnected
  // Some transports cannot cancel a request immediately. Its eventual
  // reply must never overwrite the newly authenticated capabilities.
  pending[3].resolve(fresh)
  await leaving
  assert.deepEqual(resources.snapshot(scope).agents['codex-cli'].models.map(model=>model.id),['new-account-model'])
  assert.deepEqual(resources.snapshot(scope).agents['codex-cli'].quota,{status:'unknown'})
})

test('an expired exhausted window stops providing a current unavailability signal',async t=>{
  const {resources,scope,advance}=fixture(t,async()=>({...fresh,available:false,
    windows:[{scope:'primary',usedPercent:100,resetsAt:epoch/1000+2}]}))
  await resources.refresh(scope)
  const before=resources.snapshot(scope).agents['codex-cli']
  assert.equal(before.availability,'rate_limited')
  assert.equal(before.quota.status,'known')
  advance(2100)
  const after=resources.snapshot(scope).agents['codex-cli']
  assert.equal(after.availability,'unknown')
  assert.deepEqual(after.quota,{status:'unknown'})
})

test('an unavailable Desktop probe leaves the CLI status unknown',async t=>{
  const {resources,scope}=fixture(t,async()=>{
    throw Error('synthetic Desktop socket unavailable')
  })
  await resources.refresh(scope)
  const codex=resources.snapshot(scope).agents['codex-cli']
  assert.equal(codex.availability,'unknown')
  assert.equal(codex.modelSource,'unknown')
  assert.deepEqual(codex.quota,{status:'unknown'})
  assert.ok(!JSON.stringify(codex).includes('socket'))
})
