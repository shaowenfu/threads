import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as flush} from 'node:timers/promises'
import {createEngine} from './engine.mjs'

async function setup(respond) {
  const state={threads:[],worker:'cli',memory:'',version:0}
  const calls=[]
  const app=createEngine(state,()=>{},async (engine,c)=>{
    calls.push({engine,...c})
    return await respond(c) ?? {reply:'ok'}
  },['demo','cli','api'])
  for(let i=0;i<3;i++)app.act({op:'new',text:'same'})
  await flush()
  const {token}=app.act({op:'preview',id:2,engine:'api'})
  app.act({op:'engine',id:2,engine:'api',token})
  calls.length=0
  return {...app,calls}
}

const ask={op:'ask',id:1,to:2,text:'PRIVATE_Q',requestId:'q'}

test('automatic question queues behind a busy peer and only its explicit answer resumes the sender',async()=>{
  const gate=Promise.withResolvers()
  const {act,calls}=await setup(c=>{
    if(c.request==='busy')return gate.promise
    if(c.request==='start')return {reply:'A_LOCAL',actions:[{type:'ask',to:2,text:ask.text}]}
    if(c.question)return {reply:'B_LOCAL',answer:'PRIVATE_ANSWER'}
    if(c.answerTo)return {reply:'done',actions:[{type:'ask',to:3,text:'no further hops'}]}
  })
  act({op:'send',id:2,text:'busy'})
  act({op:'send',id:1,text:'start'})
  await flush()
  act({op:'send',id:2,text:'later'})
  assert.deepEqual(calls.map(c=>c.request),['busy','start'])
  gate.resolve({reply:'ready'})
  await flush()
  assert.deepEqual(calls.filter(c=>c.id===2).map(c=>c.request),['busy',ask.text,'later'])
  const question=calls.find(c=>c.question)
  assert.equal(question.engine,'api')
  assert.equal(question.question.fromId,1)
  assert.ok(question.question.id)
  assert.doesNotMatch(JSON.stringify(question),/A_LOCAL/)
  const resumed=calls.filter(c=>c.answerTo)
  assert.equal(resumed.length,1)
  assert.equal(resumed[0].id,1)
  assert.equal(resumed[0].engine,'cli')
  assert.equal(resumed[0].answerTo,question.question.id)
  assert.match(resumed[0].request,/PRIVATE_ANSWER/)
  assert.doesNotMatch(JSON.stringify(resumed),/B_LOCAL/)
  assert.equal(calls.length,5)
  for(const id of [0,3])act({op:'send',id,text:'status'})
  await flush()
  assert.doesNotMatch(JSON.stringify(calls.slice(5)),/PRIVATE_|A_LOCAL|B_LOCAL/)
})

test('an ordinary reply keeps the question open; replaying either request causes no extra work',async()=>{
  const {act,calls,state,receipt}=await setup(c=>c.question?{reply:'unshared'}:undefined)
  act(ask);act(ask)
  await flush()
  const replyTo=receipt('q').messageId
  const b=state.threads[2]
  assert.equal(calls.length,1)
  assert.ok(b.questions.some(q=>q.id===replyTo&&q.fromId===1))
  const answer={op:'answer',id:2,replyTo,text:'explicit',requestId:'a'}
  act(answer);act(answer)
  await flush()
  act(ask);act(answer)
  await flush()
  assert.equal(calls.length,2)
  assert.equal(calls[1].answerTo,replyTo)
  assert.equal(calls[1].id,1)
  assert.equal(b.questions.length,0)
})

for(const status of ['failed','cancelled'])test('sender sees '+status+' without a late wake-up',async()=>{
  const gate=Promise.withResolvers()
  const {act,calls,state,receipt}=await setup(c=>c.question?gate.promise:undefined)
  act(ask)
  await flush()
  if(status==='failed')gate.reject(Error('failure'))
  else {
    act({op:'stop',id:2})
    gate.resolve({reply:'late',answer:'too late'})
  }
  await flush()
  assert.equal(receipt('q').status,status)
  assert.ok(state.threads[1].messages.some(m=>m.requestId==='q'&&m.status===status))
  assert.equal(calls.length,1)
})

test('out-of-order answers follow the original IDs and wake a busy sender once each',async()=>{
  const gate=Promise.withResolvers()
  const {act,calls,receipt}=await setup(c=>c.request==='busy'?gate.promise:undefined)
  act({...ask,requestId:'first'})
  act({...ask,to:3,requestId:'second'})
  await flush()
  const a=receipt('first').messageId, b=receipt('second').messageId
  act({op:'send',id:1,text:'busy'})
  assert.throws(()=>act({op:'answer',id:3,replyTo:a,text:'wrong'}))
  act({op:'answer',id:3,replyTo:b,text:'second'})
  act({op:'answer',id:2,replyTo:a,text:'first'})
  act({op:'answer',id:2,replyTo:a,text:'again',requestId:'again'})
  assert.equal(receipt('again').status,'rejected')
  assert.equal(calls.length,3)
  gate.resolve({reply:'done'})
  await flush()
  assert.deepEqual(calls.slice(3).map(c=>[c.answerTo,c.request,c.canRoute]),[[b,'second',false],[a,'first',false]])
})
