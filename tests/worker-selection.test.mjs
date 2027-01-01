import assert from 'node:assert/strict'
import {test} from 'node:test'
import {chooseWorker} from '../apps/web/src/worker-routing.ts'

const agents=['codex-cli','claude-cli','agy-cli']
const codex=[
  {id:'gpt-6-luna',kind:'listed',efforts:['low']},
  {id:'gpt-6.2-sol',kind:'listed',efforts:['low','medium'],isDefault:true},
  {id:'gpt-6.3-astra',kind:'listed',efforts:['high','xhigh']},
]
const historical=(runs,answered,verified)=>({
  model:'internal-model-name',runs,answered,verified,failed:runs-answered,
})
function resource(agent,options={}) {
  return {agent,availability:'unknown',models:[],modelSource:'unknown',efforts:[],quota:{status:'unknown'},
    observed:[],...options}
}
const catalog=(options={})=>resource('codex-cli',{models:codex,modelSource:'app-server',availability:'available',...options})
const quota=(...used)=>({status:'known',scope:'account',asOf:1_800_000_000_000,
  windows:used.map((usedPercent,i)=>({scope:i?'secondary':'primary',usedPercent}))})

test('a fixed authorized agent stays fixed and preserves explicitly supplied settings',()=>{
  const resources={
    'claude-cli':resource('claude-cli',{availability:'rate_limited'}),
    'codex-cli':catalog({availability:'available'}),
  }
  const result=chooseWorker({agent:'claude-cli',model:'private-model-alias',effort:'high',
    difficulty:'simple',preference:'speed'},agents,resources)
  assert.deepEqual(result,{agent:'claude-cli',model:'private-model-alias',effort:'high',
    reason:'按派单指定的模型和推理等级。'})
  assert.ok(!result.reason.includes('private-model-alias'))
  assert.equal(chooseWorker({agent:'claude-cli'},['codex-cli'],resources),undefined)
  assert.equal(chooseWorker({agent:'codex-desktop'},['codex-desktop'],resources),undefined)
})

test('gateway aliases and custom Antigravity settings keep their local defaults unless explicitly supplied',()=>{
  const resources={
    'claude-cli':resource('claude-cli',{modelSource:'adapter',models:[
      {id:'sonnet',kind:'alias',efforts:['low','medium','high']},
    ]}),
    'agy-cli':resource('agy-cli',{customModel:true}),
  }
  for(const agent of ['claude-cli','agy-cli']) {
    for(const difficulty of ['simple','routine','complex']) {
      const chosen=chooseWorker({agent,difficulty,preference:'quality'},agents,resources)
      assert.equal(chosen.model,'default')
      assert.equal(chosen.effort,'default')
      const automatic=chooseWorker({agent:'auto',difficulty,preference:'quality'},[agent],resources)
      assert.equal(automatic.model,'default')
      assert.equal(automatic.effort,'default')
    }
  }
  assert.equal(chooseWorker({agent:'claude-cli',effort:'high'},agents,resources).model,'default')
  assert.equal(chooseWorker({agent:'claude-cli',model:'haiku'},agents,resources).effort,'default')
  assert.equal(chooseWorker({agent:'agy-cli',model:'fixture-custom'},agents,resources).effort,'default')
})

test('automatic selection rejects explicit settings and ignores all unavailable, unselected and non-CLI candidates',()=>{
  const resources={
    'codex-cli':catalog({availability:'unavailable'}),
    'claude-cli':resource('claude-cli',{availability:'rate_limited'}),
    'agy-cli':resource('agy-cli',{availability:'available'}),
  }
  for(const fields of [{model:'fixture-model'},{effort:'low'},{model:'default'},{effort:'default'}]) {
    assert.equal(chooseWorker({agent:'auto',...fields},agents,resources),undefined)
  }
  assert.equal(chooseWorker({agent:'auto'},['codex-cli','claude-cli'],resources),undefined)
  assert.equal(chooseWorker({agent:'auto'},['codex-desktop'],resources),undefined)
  assert.equal(chooseWorker({agent:'auto'},[],{}),undefined)
  assert.equal(chooseWorker({agent:'auto'},agents,resources).agent,'agy-cli')
  assert.equal(chooseWorker({agent:'auto'},['claude-cli','agy-cli'],{}).agent,'claude-cli')
})

test('Codex follows actual catalog entries and supported levels, and preserves its own default without hints',()=>{
  const resources={'codex-cli':catalog()}
  assert.deepEqual(chooseWorker({agent:'codex-cli'},agents,resources),
    {agent:'codex-cli',model:'default',effort:'default',reason:'沿用 CLI 本机默认配置。'})
  for(const [difficulty,{id,efforts}] of [['simple',codex[0]],['routine',codex[1]],['complex',codex[2]]]) {
    const selected=chooseWorker({agent:'codex-cli',difficulty},agents,resources)
    assert.equal(selected.agent,'codex-cli')
    assert.equal(selected.model,id)
    assert.equal(selected.effort,efforts.at(difficulty==='routine'?1:0))
  }
  const noListed={'codex-cli':catalog({models:[{id:'gpt-6.3-astra',kind:'alias',efforts:['high']}]})}
  assert.equal(chooseWorker({agent:'codex-cli',difficulty:'complex'},agents,noListed).model,'default')
  const noLevel={'codex-cli':catalog({models:[{id:'gpt-6.3-astra',kind:'listed',efforts:['low']}]})}
  assert.equal(chooseWorker({agent:'codex-cli',difficulty:'complex'},agents,noLevel).effort,'default')
})

test('quality favors project verification over available room or unverified completion rate',()=>{
  const resources={
    'claude-cli':resource('claude-cli',{observed:[historical(6,4,3)]}),
    'codex-cli':catalog({observed:[historical(12,12,1)],quota:quota(10)}),
    'agy-cli':resource('agy-cli',{observed:[historical(3,3,0)]}),
  }
  const quality=chooseWorker({agent:'auto',difficulty:'complex',preference:'quality'},agents,resources)
  assert.equal(quality.agent,'claude-cli')
  assert.equal(quality.model,'default')
  assert.match(quality.reason,/通过核验/u)
  assert.ok(!quality.reason.includes('internal-model-name'))
  const balanced=chooseWorker({agent:'auto',difficulty:'complex',preference:'balanced'},agents,resources)
  assert.equal(balanced.agent,'codex-cli')
  assert.equal(balanced.model,'gpt-6.3-astra')
})

test('speed uses a supported lighter Codex level when listed, and otherwise compares known relative window room',()=>{
  const resources={
    'claude-cli':resource('claude-cli',{quota:quota(70,95)}),
    'codex-cli':catalog({quota:quota(91),observed:[historical(2,0,0)]}),
    'agy-cli':resource('agy-cli'),
  }
  const speed=chooseWorker({agent:'auto',preference:'speed'},agents,resources)
  assert.equal(speed.agent,'codex-cli')
  assert.equal(speed.model,'gpt-6-luna')
  assert.equal(speed.effort,'low')
  assert.match(speed.reason,/可见型号/u)

  const knownLimits={
    ...resources,'codex-cli':catalog({modelSource:'unknown',quota:quota(91),observed:[historical(2,0,0)]}),
  }
  const roomy=chooseWorker({agent:'auto',preference:'speed'},['agy-cli','claude-cli','codex-cli'],knownLimits)
  assert.equal(roomy.agent,'codex-cli')
  assert.equal(roomy.model,'default')
  assert.match(roomy.reason,/已知额度/u)
  assert.ok(!/\d/u.test(roomy.reason))
  assert.equal(chooseWorker({agent:'auto',preference:'speed'},agents,{}).agent,'codex-cli')
})

test('a visible catalog with unconfirmed or denied access does not select a concrete model',()=>{
  for(const availability of ['unknown','unavailable','rate_limited']) {
    const resources={'codex-cli':catalog({availability})}
    assert.equal(chooseWorker({agent:'codex-cli',difficulty:'complex'},agents,resources).model,'default')
    const explicit=chooseWorker({agent:'codex-cli',model:'gpt-6.3-astra',effort:'high'},agents,resources)
    assert.deepEqual({agent:explicit.agent,model:explicit.model,effort:explicit.effort},
      {agent:'codex-cli',model:'gpt-6.3-astra',effort:'high'})
  }
  const absent={'codex-cli':catalog({availability:'unknown'})}
  const result=chooseWorker({agent:'auto',difficulty:'complex'},['codex-cli'],absent)
  assert.equal(result.agent,'codex-cli')
  assert.equal(result.model,'default')
})
