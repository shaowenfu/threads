import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as flush} from 'node:timers/promises'
import {createEngine} from './engine.mjs'

test('outbound context never falls back to local titles, exception text or full replies',async()=>{
  const state={threads:[],worker:'demo',memory:'',version:0}
  const inputs=[]
  const app=createEngine(state,()=>{},async(engine,c)=>{
    inputs.push(c)
    if(c.request==='err') throw Error('PRIVATE_ERROR')
    if(c.request==='share')return {reply:'PRIVATE_FULL',summary:'safe summary'}
    return {reply:'PRIVATE_FULL'}
  },['demo','api'])
  const a=app.act({op:'new',text:'PRIVATE_TITLE'})
  await flush()
  app.act({op:'send',id:a,text:'err'})
  app.act({op:'send',id:a,text:'share'})
  await flush()
  app.act({op:'worker',engine:'api'})
  const b=app.act({op:'new',text:'sibling'})
  app.act({op:'send',text:'status'})
  await flush()
  const others=inputs.filter(c=>c.id!==a)
  assert.equal(others.length,2)
  assert.doesNotMatch(JSON.stringify(others),/PRIVATE/)
  assert.match(JSON.stringify(others.find(c=>!c.id)),/safe summary/)
  assert.match(JSON.stringify(state.threads[a]),/PRIVATE_ERROR/)
  app.act({op:'relay',id:a,to:b,text:'PRIVATE_SHARED'})
  await flush()
  assert.equal(inputs.at(-1).request,'PRIVATE_SHARED')
  app.act({op:'memory',text:'explicit',version:0})
  app.act({op:'send',id:b,text:'again'})
  await flush()
  assert.equal(inputs.at(-1).memory,'explicit')
})

test('old raw reports and title-derived senders stay local when loading v0.1',async()=>{
  const legacy={threads:[{id:0,engine:'demo',title:'main',queue:[],messages:[
    {from:'PRIVATE_TITLE',text:'PRIVATE_BODY',link:1}
  ]},{id:1,title:'PRIVATE_TITLE',engine:'demo',messages:[],queue:[]}],memory:'',version:0}
  let sent
  const app=createEngine(legacy,()=>{},async(_,c)=>{sent=c;return {reply:'OK'}},['demo'])
  app.act({op:'send',text:'hello'})
  await flush()
  assert.doesNotMatch(JSON.stringify(sent),/PRIVATE/)
  assert.equal(legacy.threads[0].messages[0].text,'PRIVATE_BODY')
})

for(const changed of [false,true])test('settings and live work, rules changed = '+changed,async()=>{
  const state={threads:[],worker:'demo',memory:'3 秒',version:0}
  const pending=Promise.withResolvers(), inputs=[]
  const {act}=createEngine(state,()=>{},async(_,c)=>{
    inputs.push(c)
    if(c.request==='start')return pending.promise
    return {reply:'OK'}
  },['demo','api'])
  act({op:'new',text:'target'})
  const id=act({op:'new',text:'start'})
  act({op:'send',id,text:'queued'})
  const settings={op:'settings',title:'改名',engine:'api',version:0,text:changed?'5 秒':'3 秒'}
  act(settings)
  act(settings)
  assert.equal(state.version,Number(changed))
  if(changed)assert.throws(()=>act({...settings,title:'冲突',text:'7 秒'}))
  assert.equal(state.title,'改名')
  pending.resolve({reply:'SENSITIVE_RESULT',summary:'OLD_REPORT',actions:[{to:1,text:'follow-up'}]})
  await flush()
  act({op:'send',text:'review'})
  await flush()
  assert.equal(inputs.filter(c=>c.request==='follow-up').length,Number(!changed))
  const queued=inputs.find(c=>c.request==='queued')
  assert.equal(queued.memory,settings.text)
  assert.equal(JSON.stringify(queued).includes('SENSITIVE_RESULT'),!changed)
  assert.equal(JSON.stringify(inputs.at(-1)).includes('OLD_REPORT'),!changed)
  assert.match(JSON.stringify(state.threads[id]),/SENSITIVE_RESULT/)
})
