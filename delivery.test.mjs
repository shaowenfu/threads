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
