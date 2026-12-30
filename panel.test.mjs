import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as flush} from 'node:timers/promises'
import {createEngine} from './engine.mjs'

test('local controls, exact report links and blockers stay usable during a long coordinator call',async()=>{
  const state={threads:[],worker:'demo',version:1,memory:'只导出已选订单'}
  const main=Promise.withResolvers(), worker=Promise.withResolvers(), calls=[]
  const {act}=createEngine(state,()=>{},async(_,ctx)=>{
    calls.push(ctx)
    if(!ctx.id)return main.promise
    if(ctx.request==='hold')return worker.promise
    if(ctx.request==='fail')throw Error('offline')
    return {reply:'ok',summary:'checked'}
  },['demo'])
  const t=state.threads
  assert.equal(t[0].status,'idle')
  act({op:'send',text:'wait'})
  const a=act({op:'new',text:'same'}), b=act({op:'new',text:'same'})
  const c=act({op:'new',text:'fail'})
  await flush()
  const report=t[0].messages.find(m=>m.kind==='report'&&m.link===b)
  assert.equal(t[b].messages.find(m=>m.id===report.targetMessageId).text,'ok')
  assert.deepEqual(t.map(x=>x.status),['working','completed','completed','failed'])
  act({op:'send',id:b,text:'direct'})
  act({op:'ask',id:a,to:b,text:'Which field?'})
  await flush()
  assert.equal(calls.find(c=>c.request==='direct').id,b)
  assert.deepEqual(t.map(x=>x.status),['working','waiting','waiting','failed'])
  act({op:'answer',id:b,text:'order_id',replyTo:t[b].questions[0].id})
  act({op:'send',id:c,text:'hold'})
  await flush()
  act({op:'stop',id:c})
  worker.resolve({reply:'late'})
  await flush()
  assert.deepEqual(t.map(x=>x.status),['working','completed','completed','cancelled'])
  assert.equal(calls.filter(c=>c.answerTo).length,1)
  assert.equal(calls.filter(c=>c.id===0).length,1)
  main.resolve({reply:'done'})
  await flush()
  assert.equal(t[0].status,'idle')
})
