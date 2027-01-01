import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {copyFile,cp,lstat,mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {performance} from 'node:perf_hooks'
import {setTimeout as wait} from 'node:timers/promises'
import {parseArgs} from 'node:util'
import {createCliRunner,settings} from '../apps/web/src/cli-tasks.ts'
import {addUsage} from '../apps/web/src/run-usage.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {runWorkspaceTest} from '../apps/web/src/task-workspace-test.ts'
import {runClaude} from '../packages/adapters/src/claude-cli.ts'
import {runAgy} from '../packages/adapters/src/agy-run.ts'
import {CHANGES,files,simulatedChanges} from './phase4-bench/fixture.mjs'

const usageFields=['input','output','cached','reasoning']
const modules=Object.keys(CHANGES)
const expectedFiles=scope=>(scope==='both' ? modules.flatMap(name=>CHANGES[name]) : CHANGES[scope]).toSorted()
const gitEnvironment={PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0',GIT_AUTHOR_NAME:'Threads benchmark',GIT_AUTHOR_EMAIL:'benchmark@example.invalid',
  GIT_COMMITTER_NAME:'Threads benchmark',GIT_COMMITTER_EMAIL:'benchmark@example.invalid',
  GIT_AUTHOR_DATE:'2026-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-01-01T00:00:00Z'}

function options() {
  const {values}=parseArgs({options:{
    live:{type:'boolean'},help:{type:'boolean'},provider:{type:'string',default:'claude'},model:{type:'string'},effort:{type:'string'},
    order:{type:'string',default:'single-first'},'timeout-seconds':{type:'string',default:'900'},
  }})
  if (values.help) {
    console.log('node scripts/phase4-member-benchmark.mjs [--live] [--provider claude|agy] [--model MODEL] [--effort EFFORT] [--order single-first|parallel-first] [--timeout-seconds 1–1800]')
    console.log('默认使用模拟执行器。--live 使用当前 Linux/WSL 用户已有登录，每组使用一个从同一基线复制的独立本机项目。')
    return
  }
  if (!['claude','agy'].includes(values.provider) || !['single-first','parallel-first'].includes(values.order)) {
    throw Error('请检查成员来源与执行顺序。')
  }
  const provider=values.provider==='claude'?'claude-cli':'agy-cli'
  const seconds=Number(values['timeout-seconds'])
  if (!Number.isSafeInteger(seconds) || seconds<1 || seconds>1800) throw Error('超时须为 1 至 1800 秒。')
  const selected=settings(values.model??(provider==='claude-cli'?'sonnet':'default'),
    values.effort??(provider==='claude-cli'?'medium':'default'),provider)
  return {live:values.live===true,provider,order:values.order,timeoutMs:seconds*1000,...selected}
}

function git(path,...args) {
  return execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{
    cwd:path,env:gitEnvironment,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:10000,
  }).trim()
}

async function makeRoot() {
  const root=await mkdtemp(join(await realpath(tmpdir()),'threads-member-benchmark-'))
  const info=await lstat(root)
  if (!info.isDirectory() || info.uid!==process.getuid?.() || (info.mode&0o077)) throw Error('需要当前用户独占的测试目录。')
  return root
}

async function seed(root) {
  const path=join(root,'baseline')
  await mkdir(path,{mode:0o700})
  for (const name of ['src','test']) await mkdir(join(path,name),{mode:0o700})
  for (const [file,text] of Object.entries(files)) await writeFile(join(path,file),text,{flag:'wx',mode:0o600})
  git(path,'init','--quiet','--template=','--initial-branch=main','--object-format=sha1')
  git(path,'add','--all')
  git(path,'commit','--quiet','-m','Synthetic appointment planner baseline')
  assert.equal(git(path,'remote'),'', 'synthetic Git repository must have no remote')
  return path
}

async function acceptanceFiles(root) {
  const template=await readFile(new URL('./phase4-bench/acceptance.mjs',import.meta.url),'utf8')
  const scripts={}
  for (const scope of ['both',...modules]) {
    scripts[scope]=join(root,`check-${scope}.mjs`)
    await writeFile(scripts[scope],template.replace('__BENCHMARK_SCOPE__',scope),{flag:'wx',mode:0o600})
  }
  return scripts
}

function testSummary(result) {
  if (!result) return
  const counts={}
  for (const key of ['tests','pass','fail','skipped','todo']) {
    const count=result.detail.match(new RegExp(`^# ${key} (\\d+)$`,'mu'))?.[1]
    if (count!==undefined) counts[key]=Number(count)
  }
  return {status:result.status,...counts}
}

async function replay(path,script) {
  await writeFile(join(path,'.threads-acceptance.mjs'),'',{flag:'wx',mode:0o600})
  const acceptance=await runWorkspaceTest(path,'acceptance',script)
  const authored=await runWorkspaceTest(path,'node')
  return {acceptance,authored}
}

function prompt(scope) {
  const assignment=scope==='both'?'Implement both the availability and scheduling sections of README.md.'
    : scope==='availability'?'Implement only the Availability section of README.md. The scheduling module is intentionally unfinished and handled elsewhere.'
      : 'Implement only the Scheduling section of README.md. The availability module is intentionally unfinished and handled elsewhere.'
  const checks=scope==='both'?modules.map(name=>`test/${name}.test.mjs`).join(' '):`test/${scope}.test.mjs`
  return [
    assignment,
    `The only paths you may change or create are ${expectedFiles(scope).join(', ')}. Add the indicated unit test file for each assigned module.`,
    `Run node --test ${checks} inside the working copy. Report the observed test result and remaining concerns.`,
    'Use only the synthetic project and provided tools. Keep the prewired entry point unchanged. No network, dependencies, credentials, Git writes or sub-agents.',
  ].join('\n')
}

function measureUsage(work) {
  const totals={}
  for (const key of usageFields) {
    const values=work.map(item=>item.usage?.[key])
    if (values.length && values.every(value=>Number.isSafeInteger(value) && value>=0)) {
      const sum=values.reduce((n,value)=>n+value,0)
      if (Number.isSafeInteger(sum)) totals[key]=sum
    }
  }
  return totals
}

async function runArm({root,seedPath,check,config,arm,signal}) {
  const base=join(root,arm),path=join(base,'project'),home=join(base,'home'),assembled=join(base,'assembled')
  await mkdir(base,{mode:0o700})
  await cp(seedPath,path,{recursive:true,errorOnExist:true,force:false})
  await mkdir(home,{mode:0o700})
  assert.equal(git(path,'remote'),'')
  const baseline=git(path,'rev-parse','HEAD')
  const store=openWorkbench(home)
  const projectId=store.state().projects[0].id,coordinatorId=randomUUID()
  const act=(details,checked)=>store.action(readRequest({projectId,requestId:randomUUID(),...details}),checked)
  act({type:'editProject',name:`Appointment planner ${arm}`,path})
  act({type:'bindCoordinator',sessionId:coordinatorId},{path,session:{id:coordinatorId,name:'Isolated benchmark assignment owner'}})

  const jobs=new Map(),invocations=[]
  const timing=performance.now()
  const ms=()=>Math.round(performance.now()-timing)
  function forbidden() { throw Error('This benchmark only permits the selected CLI and its assigned job.') }
  async function invoke(job,progress,abort,identify) {
    const s=jobs.get(job.messageId)
    if (!s) return forbidden()
    const info={scope:s.scope,startedMs:ms(),resume:job.resume,status:'running'}
    invocations.push(info)
    try {
      const workspaceRoot=await realpath(join(home,'task-workspaces'))
      const memberFolder=createHash('sha256').update(s.threadId).digest('hex')
      const actual=await realpath(job.path)
      if (actual!==join(workspaceRoot,memberFolder,'work') || job.execution!=='workspace') return forbidden()
      let answer
      if (config.live) {
        const observed={...job,onUsage:usage=>{
          info.usage=addUsage(info.usage,usage)
          job.onUsage?.(usage)
        }}
        answer=config.provider==='claude-cli'?await runClaude(observed,progress,abort):await runAgy(observed,progress,abort,identify)
      } else {
        abort.throwIfAborted()
        if (config.provider==='agy-cli') identify(s.nativeId)
        progress('agent','模拟成员已确认会话')
        await Promise.all(expectedFiles(s.scope).map(file=>writeFile(join(actual,file),simulatedChanges[file])))
        answer='模拟工作副本已生成，可由独立测试核实。'
      }
      info.status='returned'
      return answer
    } catch (error) {
      info.status='ended-with-error'
      throw error
    } finally { info.completedMs=ms() }
  }

  const runner=createCliRunner(store.cli,config.provider==='claude-cli'?invoke:forbidden,()=>{},
    config.provider==='agy-cli'?invoke:forbidden,forbidden)
  let interrupted=false
  function activeJobs() {
    return [...jobs].filter(([id])=>store.result(coordinatorId,id)?.delivery==='running')
  }

  try {
    signal.throwIfAborted()
    const dispatchStart=ms()
    for (const scope of arm==='single'?['both']:modules) {
      const receipt=runner.request('start',{coordinatorId,requestId:randomUUID(),title:`Benchmark ${scope}`,provider:config.provider,
        model:config.model,effort:config.effort,text:prompt(scope),execution:'workspace',acceptanceScript:check[scope],projectTest:'node'})
      jobs.set(receipt.messageId,{...receipt,scope,nativeId:randomUUID(),dispatchedMs:ms()})
      console.log(`${arm}: dispatched ${scope}`)
    }
    while (activeJobs().length && !signal.aborted && ms()-dispatchStart<config.timeoutMs) await wait(100)
    if (activeJobs().length) {
      interrupted=true
      for (const [messageId] of activeJobs()) {
        try { runner.cancel({coordinatorId,messageId}) } catch (error) { if (!(error instanceof Error)) throw error }
      }
      const stopBy=ms()+8_000
      while (activeJobs().length && ms()<stopBy) await wait(100)
      if (activeJobs().length) runner.close()
    }
    const memberWallMs=ms()-dispatchStart
    const members=[]
    for (const [messageId,entry] of jobs) {
      const result=store.result(coordinatorId,messageId)
      const {usage,workspace}=store.cli.jobs.read({coordinatorId,messageId})
      const permitted=expectedFiles(entry.scope)
      const acceptedPaths=workspace?.paths && JSON.stringify(workspace.paths.toSorted())===JSON.stringify(permitted)
      let patch
      if (result?.delivery==='answered' && acceptedPaths && workspace?.base===baseline) {
        patch=join(base,`${entry.scope}.patch`)
        await writeFile(patch,await store.cli.jobs.patch(messageId),{mode:0o600,flag:'wx'})
      }
      members.push({scope:entry.scope,delivery:result?.delivery,
        verification:workspace?.status,changedPaths:workspace?.paths,scopePassed:!!acceptedPaths,
        acceptance:{baseline:testSummary(workspace?.baseline),candidate:testSummary(workspace?.candidate)},
        memberTests:testSummary(workspace?.project?.candidate),patch,usage})
    }

    const assemblyStart=ms()
    let assembly={status:'unavailable',reason:'有交付缺少已验证来源的限定路径补丁。'}
    if (members.every(member=>member.patch)) {
      await cp(seedPath,assembled,{recursive:true,errorOnExist:true,force:false})
      assert.equal(git(assembled,'rev-parse','HEAD'),baseline)
      assert.equal(git(assembled,'status','--porcelain'),'')
      for (const {scope,patch} of members) {
        const paths=expectedFiles(scope)
        const diff=await readFile(patch,'utf8')
        assert.doesNotMatch(diff,/^(new file mode (?!100644$)|old mode|new mode|deleted file|rename |copy |GIT binary patch)/mu)
        assert.deepEqual(git(assembled,'apply','--numstat',patch).split('\n').map(row=>row.split('\t')[2]).toSorted(),paths)
        git(assembled,'apply','--check','--index',patch)
        git(assembled,'apply','--index',patch)
        for(const file of paths) assert.ok((await lstat(join(assembled,file))).isFile())
      }
      assert.deepEqual(git(assembled,'diff','--cached','--name-only').split('\n').toSorted(),expectedFiles('both'))
      const logs=await replay(assembled,check.both)
      await writeFile(join(base,'acceptance.tap'),logs.acceptance.detail+'\n',{mode:0o600,flag:'wx'})
      await writeFile(join(base,'member-tests.tap'),logs.authored.detail+'\n',{mode:0o600,flag:'wx'})
      const fixed=testSummary(logs.acceptance),authored=testSummary(logs.authored)
      const passed=logs.acceptance.status==='pass' && fixed.pass===13 && fixed.tests===fixed.pass &&
        logs.authored.status==='pass' && authored.pass>=3 && authored.pass===authored.tests &&
        members.every(item=>item.verification==='passed' && item.scopePassed)
      assembly={status:passed?'passed':'failed',path:assembled,acceptance:fixed,authored}
    }
    assert.equal(git(path,'status','--porcelain'),'', 'source fixture must stay unchanged')
    const providerWorkMs=invocations.length && invocations.every(entry=>entry.completedMs!==undefined)
      ? invocations.reduce((sum,entry)=>sum+entry.completedMs-entry.startedMs,0) : undefined
    return {arm,baseline,memberWallMs,assemblyMs:ms()-assemblyStart,totalMs:ms()-dispatchStart,
      invocations,providerWorkMs,automaticRepairTurns:invocations.filter(entry=>entry.resume).length,
      timeoutOrSignal:interrupted,manualInterventions:signal.aborted?1:0,members,reportedUsage:measureUsage(invocations),assembly}
  } finally { runner.close();store.close() }
}

async function main(config) {
  if (process.platform!=='linux') throw Error('隔离执行和回放需要 Linux 或 WSL2。')
  const root=await makeRoot()
  console.log(`Benchmark report: ${join(root,'report.json')}`)
  const seedPath=await seed(root)
  const check=await acceptanceFiles(root)
  const control=join(root,'control')
  await cp(seedPath,control,{recursive:true,errorOnExist:true,force:false})
  const baseline=await replay(control,check.both)
  await copyFile(check.both,join(root,'shared-acceptance.mjs'))
  await writeFile(join(root,'baseline-acceptance.tap'),baseline.acceptance.detail+'\n',{mode:0o600,flag:'wx'})
  assert.equal(baseline.acceptance.status,'assertion','the isolated baseline must fail the shared assertions')
  assert.equal(baseline.authored.status,'pass','the unchanged project smoke test must pass')
  const report={startedAt:new Date().toISOString(),config,root,baseline:{acceptance:testSummary(baseline.acceptance),
    authored:testSummary(baseline.authored)},arms:[]}
  const controller=new AbortController()
  const abort=()=>controller.abort()
  process.once('SIGINT',abort)
  process.once('SIGTERM',abort)
  const save=()=>writeFile(join(root,'report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600})
  try {
    await save()
    for (const arm of config.order==='single-first'?['single','parallel']:['parallel','single']) {
      const result=await runArm({root,seedPath,check,config,arm,signal:controller.signal})
      report.arms.push(result)
      await save()
      const {assembly,totalMs,reportedUsage,automaticRepairTurns,manualInterventions}=result
      console.log(JSON.stringify({arm,simulation:!config.live,status:assembly.status,totalMs,acceptance:assembly.acceptance,
        authored:assembly.authored,reportedUsage,automaticRepairTurns,manualInterventions}))
      if (controller.signal.aborted) break
    }
    if (report.arms.length!==2 || report.arms.some(result=>result.assembly.status!=='passed')) process.exitCode=1
  } finally {
    process.removeListener('SIGINT',abort)
    process.removeListener('SIGTERM',abort)
  }
}

try {
  const config=options()
  if (config) await main(config)
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Benchmark failed.')
  process.exitCode=1
}
