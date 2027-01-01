import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {closeSync,mkdirSync,mkdtempSync,openSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {test} from 'node:test'
import {acceptanceV1,acceptanceV2,baselineFiles,requirementV1,requirementV2,solutionV1,solutionV2,targetFile}
  from '../scripts/phase5-bench/fixture.mjs'

function sandbox(t) {
  const root=mkdtempSync(join(tmpdir(),'threads-phase5-fixture-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const env={HOME:root,PATH:process.env.PATH,LANG:'C.UTF-8',npm_config_offline:'true',npm_config_audit:'false',
    npm_config_fund:'false',npm_config_cache:join(root,'npm-cache'),npm_config_userconfig:join(root,'npm-user'),
    npm_config_globalconfig:join(root,'npm-global')}
  function folder(name,implementation=baselineFiles[targetFile],acceptance) {
    const cwd=join(root,name)
    const files={...baselineFiles,[targetFile]:implementation,...(acceptance?{'test/acceptance.test.mjs':acceptance}:{})}
    for (const [file,text] of Object.entries(files)) {
      const path=join(cwd,file)
      mkdirSync(dirname(path),{recursive:true})
      writeFileSync(path,text)
    }
    return cwd
  }
  let commandCount=0
  async function run(cwd,command,args) {
    commandCount++
    const outputPath=join(root,'command-'+commandCount+'.log')
    const output=openSync(outputPath,'wx')
    try {
      const child=spawn(command,args,{cwd,env,stdio:['ignore',output,output],timeout:8000})
      const [status,signal]=await once(child,'close')
      const log=readFileSync(outputPath,'utf8')
      assert.equal(signal,null,log)
      return {status,log}
    } finally {
      closeSync(output)
    }
  }
  return {folder,run,check:(cwd,...files)=>run(cwd,process.execPath,['--test','--test-isolation=none','--test-reporter=tap',...files])}
}

const publicTest='test/example.test.mjs', hiddenTest='test/acceptance.test.mjs'

function rejects(output,caseName) {
  assert.equal(output.status,1,output.log)
  assert.ok(output.log.split('\n').some(line=>/^not ok \d+ - /u.test(line) && line.endsWith(caseName)),output.log)
}

test('fixture remains self-contained and its unmodified baseline passes npm test',async t=>{
  const f=sandbox(t)
  assert.deepEqual(Object.keys(baselineFiles).sort(),['README.md','package.json',targetFile,publicTest].sort())
  const pkg=JSON.parse(baselineFiles['package.json'])
  assert.equal(pkg.dependencies,undefined)
  assert.equal(pkg.devDependencies,undefined)
  assert.match(requirementV1,/只发整单/u)
  assert.match(requirementV2,/允许部分发料/u)
  for (const acceptance of [acceptanceV1,acceptanceV2]) {
    const paths=[...acceptance.matchAll(/^import .+ from '([^']+)'$/gmu)].map(match=>match[1])
    assert.deepEqual(paths,['node:assert/strict','node:test','../'+targetFile])
  }
  const output=await f.run(f.folder('baseline'),'npm',['test'])
  assert.equal(output.status,0,output.log)
})

test('v1 and v2 pass their own acceptance and fail the other version for a policy conflict',async t=>{
  const f=sandbox(t)
  const implementations={baseline:baselineFiles[targetFile],v1:solutionV1,v2:solutionV2}
  const suites={v1:acceptanceV1,v2:acceptanceV2}
  const conflict={baseline:{v1:'an unfilled order leaves all remaining parts for a later smaller order',
    v2:'priority takes effect before inventory is reserved'},v1:{v2:'partial fulfillment spends its stock and reports only the deficit'},
    v2:{v1:'arrival order wins over urgency when stock can satisfy only one order'}}

  for (const [version,implementation] of Object.entries(implementations)) {
    for (const [suite,acceptance] of Object.entries(suites)) {
      const cwd=f.folder(version+'-against-'+suite,implementation,acceptance)
      const publicResult=await f.check(cwd,publicTest)
      assert.equal(publicResult.status,0,publicResult.log)
      const independent=await f.check(cwd,hiddenTest)
      if (version===suite) {
        assert.equal(independent.status,0,independent.log)
        if (suite==='v2') assert.ok(Number(independent.log.match(/^# tests (\d+)/mu)?.[1])>=10,independent.log)
      } else rejects(independent,conflict[version][suite])
    }
  }
})

test('independent v2 checks catch typical incorrect implementations',async t=>{
  const f=sandbox(t)
  const mutants=[
    ['low-first','b.priority-a.priority','a.priority-b.priority','priority takes effect before inventory is reserved'],
    ['alphabetical-tie','b.priority-a.priority','b.priority-a.priority || a.id.localeCompare(b.id)',
      'priority ties preserve input order rather than sorting by ID'],
    ['full-backorder','const shortage=order.quantity-issued','const shortage=issued<order.quantity?order.quantity:0',
      'partial fulfillment spends its stock and reports only the deficit'],
    ['duplicates',' || seen.has(id)','', 'the first valid duplicate wins before sorting, across all SKUs'],
    ['omitted-priority','quantity,priority=0','quantity,priority','omitted priority equals zero and remains behind higher priorities'],
    ['wrong-integer','Math.min(available,order.quantity)','Math.min(available,order.quantity)|0',
      'safe-integer stock is neither rounded nor wrapped'],
  ]
  for (const [name,original,replacement,rejection] of mutants) {
    const changed=solutionV2.replace(original,replacement)
    assert.notEqual(changed,solutionV2,name)
    const cwd=f.folder(name,changed,acceptanceV2)
    rejects(await f.check(cwd,hiddenTest),rejection)
  }
})
