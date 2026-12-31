import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {callBridgeRpc} from '../packages/adapters/src/antigravity-session.ts'

const sourcePath='src/claim.mjs'
const testPath='test/claim.test.mjs'
const baselineCode=readFileSync(new URL('./fixtures/coordination/claim.mjs',import.meta.url),'utf8')
const fixedCode=baselineCode.replace('    await Promise.resolve()\n    this.owner = id',
  '    this.owner = id\n    await Promise.resolve()')
const regressionTest=`import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Claim} from '../src/claim.mjs'

test('only the first caller claims ownership',async()=>{
  const claim=new Claim()
  const results=await Promise.all([claim.take('first'),claim.take('second')])
  assert.deepEqual(results,[true,false])
  assert.equal(claim.owner,'first')
})
`

function replayAvailable() {
  if (process.platform!=='linux' || process.arch!=='x64') return false
  try {
    const options=execFileSync('/usr/bin/setpriv',['--help'],{encoding:'utf8'})
    return options.includes('--landlock-access') && options.includes('--seccomp-filter')
  } catch { return false }
}

const isolatedReplay={skip:replayAvailable()?false:'Requires Linux x86-64 with Landlock and seccomp support'}

async function fixture(t) {
  const temp=mkdtempSync(join(tmpdir(),'threads-delivery-review-'))
  const home=join(temp,'workbench')
  const root=join(temp,'project')
  let service
  t.after(async()=>{
    try {
      if (service) {
        const closed=once(service.server,'close')
        service.close()
        await closed
      }
    } finally { rmSync(temp,{recursive:true,force:true}) }
  })

  mkdirSync(join(root,'src'),{recursive:true})
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:root,encoding:'utf8',
    env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'}}).trim()
  git('init','-q')
  writeFileSync(join(root,sourcePath),baselineCode)
  git('add',sourcePath)
  git('-c','user.name=Delivery fixture','-c','user.email=fixture@example.invalid','commit','-q','-m','Baseline with a double claim')
  const base=git('rev-parse','HEAD')
  const unrelatedEdit='// An unrelated edit in the original working directory.\n'
  writeFileSync(join(root,sourcePath),baselineCode+unrelatedEdit)
  const status=git('status','--porcelain')

  const coordinatorId=randomUUID()
  const store=openWorkbench(home)
  try {
    const projectId=store.state().projects[0].id
    const action=(input,session)=>store.action(readRequest({projectId,requestId:randomUUID(),...input}),session)
    action({type:'editProject',name:'Delivery review fixture',path:root})
    action({type:'bindCoordinator',sessionId:coordinatorId},
      {path:root,session:{id:coordinatorId,name:'Synthetic Coordinator'}})
  } finally { store.close() }

  const jobs=[]
  service=createWorkbenchServer(home,join(home,'no-codex'),{dir:join(home,'no-claude')},
    {claudeProjects:home,antigravityBrain:home},(job,progress)=>new Promise(resolve=>{
      jobs.push({job,resolve})
      progress('agent','Synthetic Claude session confirmed')
    }))
  service.server.listen(0,'127.0.0.1')
  await once(service.server,'listening')
  const rpc=(method,params={})=>callBridgeRpc(service.antigravitySocketPath,method,{coordinatorId,requestId:randomUUID(),...params})

  async function terminal(receipt) {
    for (let attempt=0;attempt<100;attempt++) {
      const result=await rpc('threads/result',{messageId:receipt.messageId})
      if (result && result.delivery!=='running') return result
      await delay(20)
    }
    assert.fail('The synthetic CLI result did not become terminal')
  }

  const codeWorker=await rpc('team/start',{title:'Implementation member',model:'sonnet',effort:'medium',text:'Confirm the session.'})
  const testWorker=await rpc('team/start',{title:'Independent test member',model:'sonnet',effort:'medium',text:'Confirm the session.'})
  jobs[0].resolve('Implementation member ready.')
  jobs[1].resolve('Test member ready.')
  assert.equal((await terminal(codeWorker)).delivery,'answered')
  assert.equal((await terminal(testWorker)).delivery,'answered')
  const members=[
    {threadId:codeWorker.threadId,role:'code',paths:[sourcePath],text:'Prevent a second caller from taking ownership.'},
    {threadId:testWorker.threadId,role:'test',paths:[testPath],text:'Write an independent assertion that only the first caller wins.'},
  ]
  const brief=()=>rpc('threads/brief')
  const develop=(params={})=>rpc('team/develop',{base,members,...params})
  const verify=(batch,p={})=>rpc('team/verify',{batchId:batch.batchId,...p})
  const accept=(member,p={})=>rpc('team/review',{taskId:member.taskId,version:member.version,messageId:member.messageId,
    verdict:'accept',text:'Inspected the independently reproduced claim regression.',...p})
  const task=(receipt,snapshot)=>snapshot.tasks.find(entry=>entry.id===receipt.taskId)
  async function deliver(batch,testContent=regressionTest) {
    for (const member of batch.members) {
      const active=jobs.find(entry=>entry.job.messageId===member.messageId)
      assert.ok(active,'The workbench launched the batch delivery through the CLI runner')
      const {job}=active
      assert.equal(job.resume,true)
      assert.equal(job.path,root)
      assert.equal(job.sessionId,member.role==='code'?jobs[0].job.sessionId:jobs[1].job.sessionId)
      active.resolve(JSON.stringify({files:[{path:member.paths[0],content:member.role==='code'?fixedCode:testContent}]}))
    }
    for (const member of batch.members) assert.equal((await terminal(member)).delivery,'answered')
  }
  function unchanged() {
    assert.equal(git('rev-parse','HEAD'),base)
    assert.equal(git('status','--porcelain'),status)
    assert.equal(readFileSync(join(root,sourcePath),'utf8'),baselineCode+unrelatedEdit)
  }
  const advance=()=>git('-c','user.name=Delivery fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-q','-m','Advanced HEAD')
  const state=async()=> (await (await fetch('http://127.0.0.1:'+service.server.address().port+'/api/state')).json()).projects[0]
  return {rpc,brief,develop,verify,accept,task,jobs,members,deliver,unchanged,advance,state}
}

test('development batches are atomic and idempotent across the real workbench bridge',async t=>{
  const {brief,develop,verify,accept,jobs,members,deliver,unchanged,state}=await fixture(t)
  const before=await brief()
  const requestId=randomUUID()
  await assert.rejects(develop({requestId,members:[members[0],{...members[1],threadId:randomUUID()}]}))
  await assert.rejects(develop({members:[members[0],{...members[1],role:'code',paths:[sourcePath]}]}))
  await assert.rejects(develop({members:[members[0],{...members[1],threadId:members[0].threadId}]}))
  await assert.rejects(develop({base:'HEAD'}))
  assert.equal(jobs.length,2)
  const after=await brief()
  assert.equal(after.seq,before.seq)
  assert.deepEqual(after.tasks,before.tasks)

  const [batch,duplicate]=await Promise.all([develop({requestId}),develop({requestId})])
  assert.deepEqual(duplicate,batch)
  assert.ok(batch.batchId)
  assert.equal(batch.members.length,2)
  assert.equal(jobs.length,4)
  assert.equal(new Set(batch.members.map(member=>member.taskId)).size,2)
  assert.equal(new Set(batch.members.map(member=>member.messageId)).size,2)
  for (const member of batch.members) {
    const request=members.find(item=>item.threadId===member.threadId)
    assert.ok(request)
    assert.deepEqual(member.paths,request.paths)
    assert.equal(member.role,request.role)
    assert.equal(member.version,1)
  }
  await assert.rejects(develop({requestId,members:[{...members[0],text:'A changed request.'},members[1]]}))
  await assert.rejects(verify(batch))
  await deliver(batch)
  for (const member of batch.members) await assert.rejects(accept(member))
  const project=await state()
  for (const member of batch.members) {
    const row=project.brief.tasks.find(task=>task.id===member.taskId)
    assert.deepEqual(row.assignment.paths,member.paths)
    assert.equal(row.assignment.role,member.role)
    assert.equal(project.messages.find(m=>m.taskId===member.taskId && m.kind==='reply').assignmentMessageId,member.messageId)
    const prompt=jobs.find(entry=>entry.job.messageId===member.messageId).job.text
    assert.equal(prompt.includes('export class Claim'),member.role==='code')
  }
  await assert.rejects(develop(),/文件/)
  assert.deepEqual(await develop({requestId}),batch)
  assert.equal(jobs.length,4)
  unchanged()
})

test('the same independent assertion fails on the baseline and passes before either task can be accepted',isolatedReplay,async t=>{
  const {brief,develop,verify,accept,task,deliver,unchanged}=await fixture(t)
  const batch=await develop()
  await deliver(batch)
  for (const member of batch.members) await assert.rejects(accept(member))

  const requestId=randomUUID()
  const evidence=await verify(batch,{requestId})
  assert.equal(evidence.before.status,'fail',evidence.before.detail)
  assert.match(evidence.before.detail,/only the first caller claims ownership/u)
  assert.equal(evidence.after.status,'pass',evidence.after.detail)
  assert.equal(evidence.passed,true)
  assert.match(evidence.digest,/^[a-f0-9]{64}$/u)
  assert.deepEqual(await verify(batch,{requestId}),evidence)
  const verified=await brief()
  for (const member of batch.members) {
    assert.equal(task(member,verified).verification?.passed,true)
    assert.notEqual(task(member,verified).status,'accepted')
  }

  const code=batch.members.find(member=>member.role==='code')
  const testMember=batch.members.find(member=>member.role==='test')
  await assert.rejects(accept(code,{messageId:testMember.messageId}))
  await accept(code)
  const partiallyAccepted=await brief()
  assert.equal(task(code,partiallyAccepted).status,'accepted')
  assert.notEqual(task(testMember,partiallyAccepted).status,'accepted')
  await accept(testMember)
  const accepted=await brief()
  for (const member of batch.members) assert.equal(task(member,accepted).status,'accepted')
  unchanged()
})

test('a failed baseline check requires explicit return, revision and a new batch before acceptance',isolatedReplay,async t=>{
  const {rpc,brief,develop,verify,accept,task,deliver,jobs,members}=await fixture(t)
  const batch=await develop()
  const weakTest=regressionTest.replace('  assert.deepEqual(results,[true,false])\n  assert.equal(claim.owner,\'first\')',
    '  assert.equal(results.length,2)')
  await deliver(batch,weakTest)
  const evidence=await verify(batch)
  assert.equal(evidence.before.status,'pass',evidence.before.detail)
  assert.equal(evidence.after.status,'pass',evidence.after.detail)
  assert.equal(evidence.passed,false)
  for (const member of batch.members) await assert.rejects(accept(member))
  assert.equal(jobs.length,4)

  const reviewer=batch.members.find(member=>member.role==='test')
  await accept(reviewer,{verdict:'return',text:'Assert which caller wins and verify the original owner stays in place.'})
  await rpc('team/revise',{taskId:reviewer.taskId,version:reviewer.version,
    text:'Assert the first claimant wins and the second reports failure.'})
  const version=reviewer.version+1
  assert.equal(task(reviewer,await brief()).version,version)
  await assert.rejects(rpc('team/follow',{threadId:reviewer.threadId,taskId:reviewer.taskId,version,text:'Rerun only the test.'}))
  assert.equal(jobs.length,4)

  const next=await develop({members:members.map(member=>{
    const previous=batch.members.find(item=>item.threadId===member.threadId)
    const isTest=member.role==='test'
    return {...member,taskId:previous.taskId,version:isTest?version:previous.version,
      text:isTest?'Use both return values and check the final owner.':member.text}
  })})
  assert.notEqual(next.batchId,batch.batchId)
  assert.equal(jobs.length,6)
  for (const member of next.members) {
    const previous=batch.members.find(item=>item.threadId===member.threadId)
    assert.equal(member.taskId,previous.taskId)
    assert.notEqual(member.messageId,previous.messageId)
    assert.equal(member.version,member.role==='test'?version:previous.version)
  }
  await deliver(next)
  await assert.rejects(verify(batch))
  assert.equal((await verify(next)).passed,true)
  for (const member of next.members) await accept(member)
})

test('new shared context and revised requirements invalidate earlier verification for acceptance',isolatedReplay,async t=>{
  const {rpc,brief,develop,verify,accept,task,deliver}=await fixture(t)
  const name='claim-rule'
  await rpc('team/publish',{name,version:0,text:'Only the first caller may claim ownership.'})
  const contextual=await develop({context:{name,version:1}})
  await deliver(contextual)
  assert.equal((await verify(contextual)).passed,true)
  await rpc('team/publish',{name,version:1,text:'Also require that a failed attempt cannot replace the owner.'})
  const expired=await brief()
  for (const member of contextual.members) {
    assert.equal(task(member,expired).status,'stale')
    await assert.rejects(accept(member))
  }

  const revised=await develop({context:{name,version:2}})
  await deliver(revised)
  assert.equal((await verify(revised)).passed,true)
  const code=revised.members.find(member=>member.role==='code')
  const testMember=revised.members.find(member=>member.role==='test')
  await rpc('team/revise',{taskId:code.taskId,version:code.version,text:'Preserve the return values and guard against a third caller.'})
  assert.equal(task(code,await brief()).status,'stale')
  await assert.rejects(accept(code))
  await assert.rejects(accept(code,{version:code.version+1}))
  await assert.rejects(accept(testMember))
})

test('moving HEAD after replay blocks acceptance and re-verification on the earlier commit',isolatedReplay,async t=>{
  const {develop,verify,accept,deliver,advance}=await fixture(t)
  const batch=await develop()
  await deliver(batch)
  assert.equal((await verify(batch)).passed,true)
  advance()
  await assert.rejects(verify(batch),/基线/)
  for (const member of batch.members) await assert.rejects(accept(member),/基线/)
})
