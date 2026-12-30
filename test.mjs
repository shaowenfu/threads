import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createEngine} from './engine.mjs'
import {setTimeout as wait} from 'node:timers/promises'
import {createServer} from 'node:http'
function setup(run){
  const state={threads:[],worker:'demo',memory:'初始',version:0}
  const calls=[]
  const {act}=createEngine(state,()=>{},async (name,c,s)=>{
    calls.push({name,...c})
    return await run(c,s)
  },['demo','api'])
  return {act,state,calls,t:state.threads}
}
test('Coordinator stays usable while two workers are busy. Only summaries reach it',async()=>{
  const {act,t,calls}=setup(async c=>{
    if(!c.id)return {reply:'ok',actions:c.request==='start'?[{to:'new',text:'a'},{to:'new',text:'b'}]:[]}
    await wait(50);return {reply:'private',summary:'public'}
  })
  act({op:'send',text:'start'});await wait(3)
  assert.ok(!t[0].busy&&t[1].busy&&t[2].busy)
  act({op:'send',text:'hello'});await wait(2)
  assert.equal(t[0].messages.at(-1).text,'ok')
  await wait(60);assert.equal(t[0].messages.at(-1).text,'public')
  assert.ok(!JSON.stringify(t[0]).includes('private'))
  assert.equal(calls[2].recent.length,0)
})
test('Fresh memory on dequeue, stale results marked and follow-up sees only valid replies',async()=>{
  const {act,t,calls}=setup(async c=>{await wait(5);return {reply:'done '+c.request}})
  act({op:'new',text:'a'});act({op:'send',id:1,text:'b'})
  act({op:'memory',text:'新',version:0})
  assert.throws(()=>act({op:'memory',text:'并发改动',version:0}))
  await wait(30)
  assert.equal(calls[1].memory,'新')
  assert.ok(!calls[1].recent.some(m=>m.text==='done a'))
  act({op:'send',id:1,text:'c'})
  assert.equal(calls[2].recent.at(-1).text,'done b')
  assert.ok(t[1].messages[2].stale)
})
test('Switch engine without changing thread, relay has no infinite loops',async()=>{
 const {act,t,calls}=setup(async c=>({reply:'response',actions:c.request==='peer'||c.request==='loop'?[{to:c.id===1?2:1,text:'loop'}]:[]}))
 act({op:'new',text:'A'});act({op:'new',text:'B'});await wait(3)
 const {token}=act({op:'preview',id:1,engine:'api'})
 act({op:'engine',id:1,engine:'api',token});act({op:'send',id:1,text:'peer'});await wait(5)
 assert.equal(calls[2].name,'api');assert.equal(calls[2].original,'A')
 assert.equal(calls[3].id,2);assert.equal(calls.length,5)
 act({op:'relay',id:2,to:1,text:'loop'});await wait(4)
 assert.equal(calls.length,6);assert.equal(t.length,3)
})
test('Cancel only one thread, restart does not duplicate pending calls',async()=>{
 const {act,t,state}=setup(async(c,signal)=>{await wait(18,null,{signal});return {reply:'ok'}})
 act({op:'new',text:'a'});act({op:'new',text:'b'})
 const snapshot=structuredClone(state)
 act({op:'stop',id:1});await wait(4)
 assert.ok(!t[1].busy&&t[2].busy)
 createEngine(snapshot,()=>{},()=>assert.fail(),['demo'])
 assert.equal(snapshot.threads[2].busy,false)
 await wait(24);assert.equal(t[2].messages.at(-1).text,'ok')
})
test('Chat Completions adapter against local fake endpoint',async()=>{
 const server=createServer(async(req,res)=>{
   let body='';for await(const part of req)body+=part
   const c=JSON.parse(JSON.parse(body).messages[1].content)
   res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({reply:c.memory})}}]}))
 })
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 try{
   process.env.CHAT_URL='http://127.0.0.1:'+server.address().port+'/v1/chat/completions'
   process.env.CHAT_MODEL='test';delete process.env.CHAT_KEY
   const {run}=await import('./adapters.mjs')
   const result=await run('api',{memory:'新的决策'},new AbortController().signal)
   assert.equal(result.reply,'新的决策')
 }finally{server.close()}
})
