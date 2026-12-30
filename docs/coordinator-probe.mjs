// Offline research probe. Only the Threads engine is real. No account, network or checkout.
import {createEngine} from '../engine.mjs'
import {setImmediate as flush} from 'node:timers/promises'
import assert from 'node:assert/strict'

const state={threads:[],worker:'demo',memory:'Preserve zero. Use a blank for null.',version:0}
const gate=Promise.withResolvers()
const calls=[]
const drafts=[]
const reviews=[]
const {act,receipt}=createEngine(state,()=>{},async (_,ctx)=>{
  calls.push(ctx)
  if(ctx.id===0){
    return ctx.request==='delegate'
      ? {reply:'assigned',actions:[{to:'new',text:'Format the sample column'}]}
      : {reply:'still responsive'}
  }
  if(ctx.id===1){
    if(!drafts.length)await gate.promise
    const revise=ctx.request==='zero became blank'
    const values=[0,null,7].map(n=>revise ? n??'' : n||'')
    drafts.push(values)
    return {reply:'private-worker-detail',summary:JSON.stringify(values)}
  }
  const values=JSON.parse(ctx.request)
  const verdict=JSON.stringify(values)==='[0,"",7]'?'approved':'zero became blank'
  reviews.push(verdict)
  return {reply:'private-review-detail',summary:verdict}
},['demo'])

const first={op:'send',requestId:'sample',text:'delegate'}
act(first)
await flush()
const [main,worker]=state.threads
assert.equal(main.busy,false)
assert.equal(worker.busy,true)
act(first)
act({op:'send',text:'status'})
await flush()
assert.equal(main.messages.at(-1).text,'still responsive')
assert.equal(worker.busy,true)
assert.equal(receipt('sample').status,'completed')
gate.resolve()
await flush()
assert.equal(calls.length,3) // The report didn't invoke the coordinator again.

// The harness explicitly schedules each review and at most one revision.
// The engine doesn't infer these actions from a worker's report.
async function follow(source,op,id,requestId){
  const report=main.messages.findLast(m=>m.kind==='report'&&m.link===source&&!m.stale)
  assert.ok(report)
  assert.equal(report.targetMessageId,state.threads[source].messages.at(-1).id)
  const request={op,id,requestId,text:report.text}
  act(request)
  act(request) // Lost acknowledgement.
  await flush()
  assert.equal(receipt(requestId).status,'completed')
}
await follow(1,'new',0,'check1')
assert.equal(reviews[0],'zero became blank')
await follow(2,'send',1,'revise1')
await follow(1,'send',2,'check2')
assert.deepEqual(reviews,['zero became blank','approved'])
assert.deepEqual(drafts,[['','',7],[0,'',7]])
assert.deepEqual(calls.map(c=>c.id),[0,1,0,2,1,2])
assert.equal(JSON.stringify(calls.filter(c=>c.id!==1)).includes('private-worker-detail'),false)
assert.equal(JSON.stringify(calls.filter(c=>c.id!==2)).includes('private-review-detail'),false)
const {context}=act({op:'preview',id:0,engine:'demo'})
assert.deepEqual(context.recent.slice(-4).map(m=>m.text),
  [JSON.stringify(drafts[0]),reviews[0],JSON.stringify(drafts[1]),reviews[1]])
assert.doesNotMatch(JSON.stringify(context),/private-(worker|review)-detail/)
assert.equal(state.threads.length,3)
console.log('Offline only. Coordinator responsive. Two drafts, two reviews, one revision, six simulated turns.')
