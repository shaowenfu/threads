import test from 'node:test'
import assert from 'node:assert/strict'
import {setCheckpoint, checkpointContext} from './handoff.mjs'

function fixture() {
  const t = {
    id: 4, briefVersion: 2, engine: 'A',
    messages: [{id:'m1', from:'你', text:'private body', status:'completed', version:3}]
  }
  const state = {version:3, threads:[t, {id:5, messages:[{id:'foreign', status:'completed'}]}]}
  const data = {goal:'测试导出', decisions:'保留空值', progress:'已验证单行',
    open:'多行待确认', next:'运行多行测试', sources:['m1']}
  return {state, t, data}
}

test('checkpoint survives history rollover and restart with only reviewed text and local references', () => {
  const {state, t, data} = fixture()
  const expected = {...data, threadId:4, version:3, briefVersion:2}
  const result = setCheckpoint(state, t, {...data, sources:['m1','m1'], raw:'private', version:0})
  assert.deepEqual(result, expected)
  result.sources.push('foreign')
  for (let i=0; i<30; i++) t.messages.push({id:'later-'+i, status:'completed', text:'private'})
  const restored = JSON.parse(JSON.stringify(state))
  const thread = restored.threads[0]
  thread.checkpoint.unknown = {transcript:'private'}
  for (const engine of ['B','A']) {
    thread.engine = engine
    const preview = checkpointContext(restored, thread)
    assert.deepEqual(preview, expected)
    preview.sources.pop()
    preview.goal = 'preview only'
  }
  assert.equal(checkpointContext(restored,restored.threads[1]), null)
  restored.threads[1].checkpoint = thread.checkpoint
  assert.equal(checkpointContext(restored,restored.threads[1]), null)
})

test('missing, foreign, ambiguous, queued, stale or otherwise ineligible sources cannot be handed off', () => {
  for (const change of [
    {id:'changed'}, {stale:true}, {waiting:true}, {version:1}, {briefVersion:1},
    ...['queued','running','cancelled','failed','rejected','interrupted',undefined].map(status=>({status}))
  ]) {
    const {state, t, data} = fixture()
    setCheckpoint(state, t, data)
    Object.assign(t.messages[0], change)
    assert.equal(checkpointContext(state,t), null)
    assert.throws(()=>setCheckpoint(state,t,data), /有效/)
    assert.equal(t.checkpoint.decisions, data.decisions)
  }
  const {state,t,data} = fixture()
  assert.throws(()=>setCheckpoint(state,t,{...data,sources:['foreign']}), /有效/)
  t.messages.push({...t.messages[0]})
  assert.throws(()=>setCheckpoint(state,t,data), /有效/)
})

test('memory and brief changes invalidate saved text until a new confirmation', () => {
  const {state,t} = fixture()
  setCheckpoint(state, t, {decisions:'停留 3 秒'})
  state.version++
  assert.equal(checkpointContext(state,t), null)
  assert.equal(t.checkpoint.decisions,'停留 3 秒')
  setCheckpoint(state, t, {decisions:'停留 5 秒'})
  assert.equal(checkpointContext(state,t).version, state.version)
  t.briefVersion++
  assert.equal(checkpointContext(state,t),null)
  assert.equal(setCheckpoint(state,t,{goal:'   ',sources:[]}),null)
  assert.equal(t.checkpoint,null)
})

test('invalid or oversized edits preserve the last confirmed checkpoint', () => {
  const {state,t,data} = fixture()
  const saved = setCheckpoint(state,t,data)
  for (const bad of [
    null, [], {goal:42}, {open:'字'.repeat(2001)}, {sources:[1]}, {sources:[' ']},
    {sources:'m1'}, {sources:Array(17).fill('m1')},
    {goal:'g'.repeat(2000), decisions:'d'.repeat(2000), open:'o'.repeat(2000), next:'n'}
  ]) {
    assert.throws(()=>setCheckpoint(state,t,bad))
    assert.deepEqual(checkpointContext(state,t),saved)
  }
  t.checkpoint.sources = ['foreign']
  assert.equal(checkpointContext(state,t),null)
})

test('legacy conversations can start fresh without automatically importing unverified history', () => {
  const t = {id:0, messages:[{from:'你',text:'do not export'}]}
  const state = {threads:[t]}
  assert.equal(checkpointContext(state,t),null)
  setCheckpoint(state,t,{goal:'继续'})
  assert.deepEqual(checkpointContext(state,t),{
    threadId:0, version:0, briefVersion:0, goal:'继续', decisions:'', progress:'', open:'', next:'', sources:[]
  })
})

import {createEngine} from './engine.mjs'
import {setImmediate as flush} from 'node:timers/promises'

test('handoff after 26 turns and restart, first failure rolls back without forwarding queued work',async()=>{
  const calls=[],gate=Promise.withResolvers()
  const setup=s=>createEngine(s,()=>{},async(engine,c)=>{
    calls.push({engine,...c})
    if(engine==='api'&&c.request==='try')return gate.promise
    return {reply:c.request==='decision'?'DECISION: retain zero':'ok'}
  },['demo','api'])
  const first=setup({threads:[],worker:'demo',version:1,memory:'shared'})
  const id=first.act({op:'new',text:'goal'})
  first.act({op:'new',text:'PRIVATE_SIBLING'})
  first.act({op:'send',id,text:'decision'})
  await flush()
  const source=first.state.threads[id].messages.at(-1)
  first.act({op:'checkpoint',id,version:1,briefVersion:0,decisions:source.text,next:'test zero',sources:[source.id,source.id]})
  for(let i=0;i<26;i++){
    first.act({op:'send',id,text:'next '+i})
    await flush()
  }
  const {act,state}=setup(structuredClone(first.state))
  const t=state.threads[id], target={id,engine:'api'}
  assert.throws(()=>act({op:'engine',...target}),/预览/)
  const preview=act({op:'preview',...target})
  assert.equal(preview.context.recent.length,24)
  assert.equal(preview.context.checkpoint.decisions,source.text)
  assert.deepEqual(preview.context.checkpoint.sources,[source.id])
  assert.doesNotMatch(JSON.stringify(preview),/PRIVATE_SIBLING/)
  const before=calls.length
  act({op:'engine',...target,token:preview.token})
  assert.equal(calls.length,before)
  act({op:'send',id,text:'try'})
  act({op:'send',id,text:'B_ONLY'})
  const sent=calls.at(-1)
  assert.equal(sent.engine,'api')
  assert.deepEqual(sent.checkpoint,preview.context.checkpoint)
  assert.deepEqual(sent.recent,preview.context.recent)
  gate.reject(Error('offline'))
  await flush()
  assert.equal(t.engine,'demo')
  assert.equal(calls.length,before+1)
  assert.equal(t.messages.find(m=>m.text==='B_ONLY').status,'cancelled')
  act({op:'send',id,text:'continue'})
  await flush()
  assert.equal(calls.at(-1).engine,'demo')
  assert.doesNotMatch(JSON.stringify(calls.at(-1)),/B_ONLY|offline/)
  assert.equal(t.messages.find(m=>m.id===source.id).text,source.text)
  const again=act({op:'preview',...target})
  act({op:'engine',...target,token:again.token})
  act({op:'send',id,text:'accept'})
  await flush()
  assert.equal(t.engine,'api')
  assert.equal(calls.at(-1).id,id)
  assert.equal(calls.at(-1).checkpoint.decisions,source.text)
  assert.equal(calls.at(-1).checkpoint.next,'test zero')
})

test('review token binds current material and history exclusions persist on subsequent turns',async()=>{
  const calls=[]
  const {act,state}=createEngine({threads:[],memory:'',worker:'demo',version:0},()=>{},async(name,c)=>{
    calls.push(c)
    return {reply:name==='demo'?'PRIVATE_REPLY':'done'}
  },['demo','api'])
  const id=act({op:'new',text:'PRIVATE_ORIGINAL'})
  await flush()
  const target={id,engine:'api',omitHistory:true}
  const old=act({op:'preview',...target})
  act({op:'memory',version:0,text:'updated'})
  assert.throws(()=>act({op:'engine',...target,token:old.token}),/预览/)
  assert.equal(state.threads[id].engine,'demo')
  const {token,context}=act({op:'preview',...target})
  assert.doesNotMatch(JSON.stringify(context),/PRIVATE/)
  act({op:'engine',...target,token})
  act({op:'send',id,text:'continue'})
  act({op:'send',id,text:'again'})
  await flush()
  assert.doesNotMatch(JSON.stringify(calls.slice(1)),/PRIVATE/)
  assert.equal(calls.at(-1).original,'continue')
  assert.equal(state.threads[id].engine,'api')
  assert.ok(!state.threads[id].pendingSwitch)
})
