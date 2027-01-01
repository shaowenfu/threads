import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {openWorkbench, readRequest} from '../apps/web/src/workbench-store.ts'

async function fixture(t, runClaude, projectTest) {
  const dir = await mkdtemp(join(tmpdir(),'threads-workspace-run-'))
  const home = join(dir,'home')
  const root = join(dir,'project')
  const acceptanceScript = join(dir,'accept.mjs')
  await mkdir(home,{mode:0o700})
  await mkdir(root)
  await writeFile(acceptanceScript,`import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
console.log('private acceptance stdout')
console.error('private acceptance stderr')
const entry = new URL('./index.mjs', import.meta.url)
assert.equal(existsSync(entry), true, 'fixture entry missing')
assert.equal((await import(entry)).default, 3, 'the pinned condition is exactly three')
`)
  const store = openWorkbench(home)
  let runner
  t.after(async ()=>{
    runner?.close()
    store.close()
    await rm(dir,{recursive:true,force:true})
  })
  const {id:projectId} = store.state().projects[0]
  const coordinatorId = randomUUID()
  const action = (details, check)=>store.action(readRequest({projectId,requestId:randomUUID(),...details}),check)
  action({type:'editProject',name:'Empty project fixture',path:root})
  action({type:'bindCoordinator',sessionId:coordinatorId},
    {path:root,session:{id:coordinatorId,name:'Fixture Coordinator'}})

  const terminal = Promise.withResolvers()
  let receipt
  runner = createCliRunner(store.cli,(job,progress)=>runClaude(job,progress,acceptanceScript),()=>{
    if (!receipt) return
    const result = store.result(coordinatorId,receipt.messageId)
    if (result && result.delivery!=='running') terminal.resolve(result)
  })
  receipt = runner.request('start',{coordinatorId,requestId:randomUUID(),provider:'claude-cli',
    execution:'workspace',acceptanceScript,projectTest,title:'First fixture entry',text:'Export the number 3 from index.mjs.',
    model:'sonnet',effort:'medium'})
  return {root,receipt,done:terminal.promise,
    evidence:()=>store.cli.jobs.read({coordinatorId,messageId:receipt.messageId}),
    brief:()=>store.brief.read({coordinatorId}),
    accept(task) {
      return store.brief.decide('review',{coordinatorId,taskId:task.id,version:task.version,
        messageId:receipt.messageId,requestId:randomUUID(),verdict:'accept',text:'Fixture delivery inspected.'})
    },
  }
}

for (const repair of [3, 7]) {
  test(`an empty project uses the pinned acceptance and stops after one repair yielding ${repair}`,
    {timeout:10000}, async t=>{
      const calls = []
      const review = await fixture(t, async (job, progress, acceptanceScript)=>{
        const {path,sessionId,resume,text,messageId} = job
        calls.push({path,sessionId,resume,text,messageId})
        const first = calls.length===1
        assert.ok(calls.length<=2,'automatic repair must run at most once')
        progress('agent','Synthetic Claude session confirmed')
        job.onUsage({model:'fixture-sonnet',input:first?11:13,output:first?2:4,cached:first?1:0,reasoning:first?0:2})
        await writeFile(join(path,'index.mjs'),`export default ${first?2:repair}\n`)
        if (first) await writeFile(acceptanceScript,'throw new Error("changed after dispatch")\n')
        return first ? 'Original simulated answer' : 'Repaired simulated answer'
      })
      const result = await review.done
      assert.equal(result.delivery,'answered')
      const {workspace,usage} = review.evidence()
      assert.ok(workspace)
      assert.deepEqual(await readdir(review.root),[])
      if ([workspace.baseline,workspace.candidate].some(check=>check?.status==='unavailable')) {
        assert.equal(workspace.status,'unverified')
        assert.equal(calls.length,1)
        assert.ok(!process.env.THREADS_REQUIRE_ISOLATION,'host must support isolated verification')
        t.skip('Isolated acceptance is unavailable on this host.')
        return
      }
      assert.equal(result.reply,'Repaired simulated answer')
      assert.equal(calls.length,2)
      assert.equal(calls[0].resume,false)
      assert.equal(calls[1].resume,true)
      assert.equal(calls[1].sessionId,calls[0].sessionId)
      assert.equal(calls[1].messageId,review.receipt.messageId)
      assert.equal(calls[1].path,calls[0].path)
      assert.notEqual(calls[0].path,review.root)
      assert.equal(calls[1].text,'独立验收未通过。请根据原任务要求检查实现，修正问题并重跑项目已有测试。')
      assert.deepEqual(usage,{model:'fixture-sonnet',input:24,output:6,cached:1,reasoning:2})
      assert.deepEqual(workspace.paths,['index.mjs'])
      assert.equal(workspace.baseline.status,'assertion')
      assert.equal(workspace.status,repair===3?'passed':'failed')
      assert.equal(workspace.candidate.status,repair===3?'pass':'assertion')
      assert.match(workspace.candidate.detail,/private acceptance stdout/)
      assert.match(workspace.candidate.detail,/private acceptance stderr/)
      if (repair===7) assert.match(workspace.candidate.detail,/the pinned condition is exactly three/)
      assert.equal(await readFile(join(calls[0].path,'index.mjs'),'utf8'),`export default ${repair}\n`)
      const [task] = review.brief().tasks
      assert.equal(task.attempt,1)
      if (repair===3) {
        review.accept(task)
        assert.equal(review.brief().tasks[0].status,'accepted')
      } else assert.throws(()=>review.accept(task),{status:409})
    })
}

for (const number of [3,7]) {
  test(`project test failure passes only a fixed retry category when the acceptance result is ${number}`,
    {timeout:10000},async t=>{
      const prompts=[]
      const review=await fixture(t,async (job,progress)=>{
        prompts.push(job.text)
        progress('agent','Synthetic Claude session confirmed')
        await writeFile(join(job.path,'index.mjs'),`export default ${number}\n`)
        await writeFile(join(job.path,'private-location.test.mjs'),`import test from 'node:test'
import assert from 'node:assert/strict'
test('private test label',()=>{
  console.log('private project stdout')
  console.error('private project stderr')
  assert.equal('private actual','private expected','private assertion text')
})
`)
        return 'Synthetic reply'
      },'node')
      assert.equal((await review.done).delivery,'answered')
      const {workspace}=review.evidence()
      if (workspace.status==='unverified') {
        assert.equal(prompts.length,1)
        assert.ok(!process.env.THREADS_REQUIRE_ISOLATION,'host must support isolated verification')
        t.skip('Isolated project testing is unavailable on this host.')
        return
      }
      assert.equal(workspace.status,'failed')
      assert.equal(workspace.project.candidate.status,'fail')
      assert.equal(prompts.length,2)
      assert.equal(prompts[1],`${number===3?'项目测试':'独立验收和项目测试'}未通过。请根据原任务要求检查实现，修正问题并重跑项目已有测试。`)
      for (const marker of ['private-location.test.mjs','private test label','private project stdout',
        'private project stderr','private actual','private expected','private assertion text']) {
        assert.ok(workspace.project.candidate.detail.includes(marker),`missing local evidence for ${marker}`)
      }
    })
}

test('a concurrent user addition stays intact and blocks the conflicting workspace delivery', {timeout:10000}, async t=>{
  const staged = Promise.withResolvers()
  const release = Promise.withResolvers()
  let runs = 0
  const review = await fixture(t,async (job, progress)=>{
    runs++
    progress('agent','Synthetic Claude session confirmed')
    await writeFile(join(job.path,'index.mjs'),'export default 3\n')
    staged.resolve(job.path)
    await release.promise
    return 'Worker candidate ready for inspection.'
  })
  const workspacePath = await staged.promise
  assert.notEqual(workspacePath,review.root)
  await writeFile(join(review.root,'index.mjs'),'export default "user draft"\n',{flag:'wx'})
  release.resolve()
  const result = await review.done
  assert.equal(runs,1)
  assert.equal(result.delivery,'answered')
  assert.equal(result.reply,'Worker candidate ready for inspection.')
  const {workspace} = review.evidence()
  assert.equal(workspace.status,'failed')
  assert.equal(workspace.digest,'')
  assert.match(workspace.reason,/未纳入基线/)
  assert.equal(await readFile(join(review.root,'index.mjs'),'utf8'),'export default "user draft"\n')
  assert.equal(await readFile(join(workspacePath,'index.mjs'),'utf8'),'export default 3\n')
  const [task] = review.brief().tasks
  assert.equal(task.status,'review')
  assert.throws(()=>review.accept(task),{status:409,message:/未通过的验收/})
})
