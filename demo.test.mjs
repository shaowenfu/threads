import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createEngine} from './engine.mjs'
import {run} from './adapters.mjs'

const engines=['demo','codex','api']
for(const worker of engines)test('demo sample ignores worker default '+worker,async()=>{
  const state={worker,threads:[],memory:'local',version:0}
  const calls=[],ready=Promise.withResolvers()
  const {act}=createEngine(state,()=>{},async(name,c,signal)=>{
    calls.push(name)
    if(!c.id)return run(name,c,signal)
    if(calls.length===3)ready.resolve()
    return {reply:'stub'}
  },engines)
  act({op:'send',text:'并行：检查字段；设计用例'})
  await ready.promise
  assert.deepEqual(calls,['demo','demo','demo'])
  assert.equal(state.worker,worker)
  act({op:'new',text:'explicit'})
  assert.equal(calls[3],worker)
})
