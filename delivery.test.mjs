import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as flush} from 'node:timers/promises'
import {createEngine} from './engine.mjs'

const setup=(run,state={threads:[],worker:'demo',memory:'',version:0})=>
  createEngine(state,()=>{},run,['demo','api'])

test('retry after lost admission reply or reload resolves the same request',async()=>{
  let runs=0
  const run=async()=>({reply:String(++runs)})
  const app=setup(run)
  const req={op:'new',text:'same',requestId:'original'}
  assert.equal(app.act(req),app.act(req))
  await flush()
  const restored=setup(run,structuredClone(app.state))
  assert.equal(restored.act(req),1)
  assert.equal(restored.receipt(req.requestId).status,'completed')
  assert.throws(()=>restored.act({...req,text:'other'}),/ID/)
  assert.equal(runs,1)
})

test('a full queue reports failures for both manual and automatic sends',async()=>{
  let release
  const gate=new Promise(r=>{release=r})
  const app=setup(async (_,ctx)=>{
    if(ctx.id===2)await gate
    return {reply:'ok',actions:ctx.request==='dispatch'?[{to:2,text:'lost?'}]:[]}
  })
  for(let i=0;i<2;i++)app.act({op:'new',text:'same'})
  await flush()
  for(let i=0;i<12;i++)app.act({op:'send',id:2,text:'wait'})
  app.act({op:'relay',id:1,to:2,text:'test',requestId:'manual'})
  app.act({op:'send',id:1,text:'dispatch'})
  await flush()
  const rejected=app.state.receipts.filter(r=>r.status==='rejected')
  assert.equal(rejected.length,2)
  for(const r of rejected){
    assert.equal(r.targetId,2)
    assert.equal(r.sourceId,1)
    assert.match(r.reason,/已满/)
    assert.ok(r.origin&&r.noticeId)
  }
  release()
  await flush()
})
test('bad destinations, oversized actions and routing overflow have receipts',async()=>{
  const app=setup(async()=>({reply:'ok',actions:[
    {to:404,text:'bad'},{to:'new',text:'x'.repeat(6001)},null,{to:'new',text:'fourth'}
  ]}))
  app.act({op:'send',text:'try'})
  await flush()
  assert.equal(app.state.threads.length,1)
  assert.equal(app.state.receipts.filter(r=>r.status==='rejected').length,4)
})

test('cancel or restore an active turn with pending work without contaminating the next input',async()=>{
  let resolve, last, count=0
  const run=async (_,c)=>{
    last=c
    count++
    if(c.request==='OLD_1'&&count===1)await new Promise(r=>{resolve=r})
    return {reply:'ok',actions:c.request==='OLD_1'?[{to:'new',text:'late'}]:[]}
  }
  const app=setup(run)
  const id=app.act({op:'new',text:'OLD_1'})
  for(const text of ['OLD_2','OLD_3'])app.act({op:'send',id,text})
  const snapshot=structuredClone(app.state)
  app.act({op:'stop',id})
  resolve()
  await flush()
  const restored=setup(run,snapshot)
  assert.equal(count,1)
  for(const a of [app,restored]){
    const t=a.state.threads[id]
    assert.equal(t.queue.length,0)
    assert.equal(a.state.threads.length,2)
    assert.equal(t.messages.some(m=>m.waiting),false)
    const inputs=t.messages.filter(m=>m.kind==='input')
    assert.ok(inputs.every(m=>m.status===(a===app?'cancelled':'interrupted')))
    a.act({op:'send',id,text:'fresh'})
    await flush()
    assert.doesNotMatch(JSON.stringify(last),/OLD_/)
    const retry={op:'retry',id,messageId:inputs[1].id,requestId:'retry'}
    const before=count
    a.act(retry);a.act(retry)
    await flush()
    assert.equal(count,before+1)
    assert.equal(last.request,'OLD_2')
    assert.ok(t.messages.find(m=>m.retryOf===inputs[1].id))
  }
})

test('restart migrates legacy busy and waiting records without replay',()=>{
  const old={threads:[{id:0,busy:true,queue:[{index:1}],messages:[
    {from:'你',text:'running',waiting:false},{from:'你',text:'waiting',waiting:true}
  ]}],version:0,memory:''}
  setup(()=>assert.fail(),old)
  assert.deepEqual(old.threads[0].messages.slice(0,2).map(x=>x.status),['interrupted','interrupted'])
})
