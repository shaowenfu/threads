// Run with Node 24 and an installed Chromium/Playwright. Add --project-test to run repository tests.
// Only --live-members starts Claude.
import assert from 'node:assert/strict'
import {openSettings,reveal,showOrder} from './check-dispatch-panel.mjs'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {cp,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {parseArgs} from 'node:util'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'
import {runWorkspaceTest} from '../apps/web/src/task-workspace-test.ts'
import {runClaude} from '../packages/adapters/src/claude-cli.ts'
import {DatabaseSync} from 'node:sqlite'
import {callBridgeRpc} from '../packages/adapters/src/antigravity-session.ts'

const {values}=parseArgs({options:{'live-members':{type:'boolean'},'project-test':{type:'boolean'}}})
const live=values['live-members']===true
const projectTest=values['project-test']===true
const screenshots=process.env.THREADS_UI_SCREENSHOTS
const capture=async label=>{
  if(screenshots) await page.screenshot({path:join(screenshots,(live?'delivery-live-':'delivery-offline-')+label+'.png')})
}
const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const tmp=await mkdtemp(join(tmpdir(),'threads-lead-delivery-'))
const model='fixture/lead-delivery'
const key='sk-or-delivery-fixture-only'
const implementationPath='src/stock.mjs'
const projectTestPath='test/stock.test.mjs'
const original='export function countStock(lines) { return {} }\n'
const syntheticImplementation=`export function countStock(lines) {
  const quantities = new Map()
  for (const line of lines) {
    if (!line || typeof line.code !== 'string' || !Number.isSafeInteger(line.quantity) || line.quantity <= 0) continue
    const code = line.code.trim().toUpperCase()
    if (!/^[A-Z][A-Z0-9-]{0,15}$/.test(code)) continue
    quantities.set(code, (quantities.get(code) ?? 0) + line.quantity)
  }
  return Object.fromEntries([...quantities].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}
`
const acceptanceSource=`import assert from 'node:assert/strict'
import test from 'node:test'
import {countStock} from './src/stock.mjs'

test('counts normalized categories, preserves input and orders keys', () => {
  const rows = Object.freeze([
    Object.freeze({code:' bz-1 ',quantity:2}),
    Object.freeze({code:'apple',quantity:3}),
    Object.freeze({code:'BZ-1',quantity:4}),
  ])
  const result = countStock(rows)
  assert.deepEqual(result,{'APPLE':3,'BZ-1':6})
  assert.deepEqual(Object.keys(result),['APPLE','BZ-1'])
})

test('skips malformed rows and nonpositive or fractional quantities', () => {
  assert.deepEqual(countStock([null,{}, {code:'!bad',quantity:3}, {code:'a',quantity:1.5},
    {code:'2B',quantity:4},{code:'b',quantity:0},{code:'c',quantity:-2},
    {code:'toString',quantity:5},{code:' a ',quantity:1}]),{A:1,TOSTRING:5})
})

test('preserves API shape for empty input', () => assert.deepEqual(countStock([]),{}))
`
const projectTestSource=`import assert from 'node:assert/strict'
import test from 'node:test'
import {countStock} from '../src/stock.mjs'

test('empty inventory keeps the exported object API', () => assert.deepEqual(countStock([]), {}))

test('invalid inventory rows do not add stock', () => {
  assert.deepEqual(countStock([null, {code:'?',quantity:3}, {code:'a',quantity:0}]), {})
})
`
const goal='按项目 README 实现库存汇总，并交付可独立复核的补丁。'
const afterRestart='工作台已恢复，请确认先前派单的当前状态。'
const follow='请检查当前工作副本中的实现，指出一个已覆盖的输入边界。不要改动任何文件。'
const assignment={key:'stock',title:'实现库存汇总',agent:'claude-cli',mode:'workspace',
  goal:'按 README 实现 countStock，并保持导出接口。',
  scope:'仅修改 src/stock.mjs。只使用本合成工作副本，不得联网、读取凭据、访问其他项目、改动 Git 或启动其他 Agent。',
  deliverable:'交付工作副本中的候选改动，简述改动及实际做过的核对。',
  acceptance:'符合 README 中的归一化、累计、排序、无效项跳过和不修改输入要求。',
  ...(projectTest?{projectTest:'node'}:{})}
const launches=[],turns=[],reports=[],errors=[],outside=[]
const gitEnvironment={PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0',GIT_AUTHOR_NAME:'Synthetic fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',
  GIT_COMMITTER_NAME:'Synthetic fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'}
const git=(cwd,...args)=>execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{
  cwd,env:gitEnvironment,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:10000,
}).trim()

function complete(text,output) {
  return new Response('data: '+JSON.stringify({type:'response.completed',response:{
    id:'response-'+randomUUID(),status:'completed',model,usage:{input_tokens:21,output_tokens:8},
    output:output??[{type:'message',role:'assistant',content:[{type:'output_text',text}]}],
  }})+'\n\n',{headers:{'Content-Type':'text/event-stream'}})
}
async function upstream(url,options) {
  assert.match(url,/^https:\/\/openrouter\.ai\/api\/v1\/(key|models|responses)$/u)
  if(url.endsWith('/key')) return Response.json({data:{disabled:false}})
  if(url.endsWith('/models')) return Response.json({data:[{id:model,name:'离线交付协调模型'}]})
  const request=JSON.parse(options.body)
  const last=request.input.at(-1)
  assert.ok(!options.body.includes(follow),'member direct chat reached the Coordinator model')
  if(last.type==='function_call_output') {
    assert.equal(last.call_id,'call-workspace')
    assert.equal(JSON.parse(last.output).status,'suggested')
    return complete('已提出库存汇总任务，等待确认工作区权限。')
  }
  if(last.role==='assistant') {
    assert.deepEqual(request.tools.map(tool=>tool.name),['inspect'])
    const rows=JSON.parse(last.content.slice(last.content.indexOf('[',1)))
    reports.push(...rows)
    return complete('成员在独立副本完成了库存汇总，补丁可在成员对话查看。')
  }
  assert.equal(last.role,'user')
  turns.push(last.content)
  if (last.content===goal) return complete('',[{type:'function_call',id:'item-workspace',call_id:'call-workspace',
    name:'dispatch',status:'completed',arguments:JSON.stringify(assignment)}])
  assert.equal(last.content,afterRestart)
  assert.ok(request.input.some(row=>row.role==='user' && row.content===goal))
  return complete('已恢复原任务记录，仍可查看成员回报和补丁。')
}

let app,browser,page,origin,home,source
try {
  source=await mkdtemp(join(tmp,'source-'))
  home=await mkdtemp(join(tmp,'workbench-'))
  const replay=join(await mkdtemp(join(tmp,'replay-')),'checkout')
  const acceptance=join(tmp,'fixed-acceptance.mjs')
  const patch=join(tmp,'downloaded.patch')
  await mkdir(join(source,'src'))
  await writeFile(join(source,implementationPath),original)
  await writeFile(join(source,'README.md'),`# Synthetic stock count

Implement the existing countStock(lines) export in src/stock.mjs. The input is an array.
Use entries with a string code and a positive safe-integer quantity. Trim and uppercase codes and accept only 1–16 characters, starting with an ASCII letter,
followed by ASCII letters, digits or hyphens. Skip invalid entries, sum duplicates, and return an object with keys inserted in ASCII ascending order.
Return an empty object for an empty array. Do not modify input, add dependencies, or edit any other path.
`)
  if(projectTest) {
    await mkdir(join(source,'test'))
    await writeFile(join(source,projectTestPath),projectTestSource)
  }
  await writeFile(acceptance,acceptanceSource)
  git(source,'init','--quiet','--template=','--initial-branch=main')
  git(source,'add','--all')
  git(source,'commit','--quiet','-m','Synthetic baseline')
  const base=git(source,'rev-parse','HEAD')
  const assertSource=async()=>{
    assert.equal(git(source,'remote'),'')
    assert.equal(git(source,'rev-parse','HEAD'),base)
    assert.equal(git(source,'status','--porcelain','--untracked-files=all'),'')
    assert.equal(await readFile(join(source,implementationPath),'utf8'),original)
  }
  await cp(source,replay,{recursive:true,errorOnExist:true,force:false})
  assert.equal(git(replay,'rev-parse','HEAD'),base)
  await writeFile(join(replay,'.threads-acceptance.mjs'),'')
  const baseline=await runWorkspaceTest(replay,'acceptance',acceptance)
  assert.equal(baseline.status,'assertion','fixed acceptance must fail against the clean baseline: '+baseline.detail)
  function assertProjectPassed(result,label) {
    assert.equal(result?.status,'pass',label+' must pass: '+result?.detail)
    assert.match(result.detail,/^# tests 2$/mu)
    assert.match(result.detail,/^# pass 2$/mu)
  }
  if(projectTest) assertProjectPassed(await runWorkspaceTest(replay,'node'),'baseline repository tests')

  async function worker(task,progress,signal) {
    const current=await realpath(task.path)
    assert.equal(dirname(dirname(current)),join(home,'task-workspaces'))
    assert.equal(task.execution,'workspace')
    const call={session:task.sessionId,resume:task.resume,path:current}
    launches.push(call)
    if (!task.resume) {
      assert.equal(await readFile(join(current,implementationPath),'utf8'),original)
      assert.ok(task.text.includes(assignment.goal))
    } else assert.equal(task.text,follow)
    assert.ok(!task.text.includes(acceptance) && !task.text.includes('counts normalized categories') &&
      !task.text.includes(syntheticImplementation))
    if (live) return runClaude(task,progress,signal)
    signal.throwIfAborted()
    progress('agent','正在核对合成库存样例。')
    if (!task.resume) await writeFile(join(current,implementationPath),syntheticImplementation)
    return task.resume?'已复核空输入边界。':'已在独立工作副本实现库存汇总。'
  }
  async function start() {
    app=createWorkbenchServer(home,join(home,'unused-codex.sock'),{dir:join(home,'registry')},
      {claudeProjects:join(home,'no-claude'),antigravityBrain:join(home,'no-antigravity')},
      worker,async()=>{throw Error('Only the approved Claude fixture member can run.')},
      (directory,options)=>createModelAccounts(directory,{...options,fetch:upstream}))
    app.server.listen(0,'127.0.0.1')
    await once(app.server,'listening')
    origin='http://127.0.0.1:'+app.server.address().port
  }
  async function openPage() {
    page=await browser.newPage({viewport:{width:1480,height:900},acceptDownloads:true})
    page.setDefaultTimeout(live?30000:8000)
    page.on('pageerror',error=>errors.push(error.message))
    page.on('response',response=>{if(response.status()>=400) errors.push(new URL(response.url()).pathname+' '+response.status())})
    await page.route('**/*',route=>{
      const url=new URL(route.request().url())
      if(url.origin===origin) return route.continue()
      outside.push(url.origin)
      return route.abort()
    })
    await page.goto(origin)
  }
  async function stop() {
    const closed=once(app.server,'close')
    app.close()
    await closed
    app=undefined
  }
  const state=async()=> (await (await fetch(origin+'/api/state')).json()).projects[0]
  async function until(label,condition) {
    const end=Date.now()+(live?325000:10000)
    let p
    while(Date.now()<end) {
      p=await state()
      const failed=p.coordination?.turns.find(row=>row.error) ??
        p.coordination?.orders.find(row=>['failed','unknown'].includes(row.status))
      assert.ok(!failed,label+': '+JSON.stringify({status:failed?.status,error:failed?.error??failed?.reason}))
      if(condition(p)) return p
      await wait(75)
    }
    assert.fail(label+': '+JSON.stringify({orders:p?.coordination?.orders.map(o=>[o.key,o.status]),errors}))
  }
  const main=()=>page.locator('#write textarea')
  const settings=()=>page.locator('.lead-setup')
  const click=selector=>page.locator(selector).first().click()
  const record=p=>p.coordination.orders.find(o=>o.key==='stock')
  const turn=(p,text)=>p.coordination.turns.find(t=>t.input===text)
  async function send(text) {
    await main().fill(text)
    await page.getByRole('button',{name:'发送给 Coordinator',exact:true}).click()
  }
  async function connect() {
    const account=settings().locator('[data-lead-accounts]')
    if(await account.getAttribute('open')===null) await account.locator(':scope > summary').click()
    await settings().locator('#lead-provider').selectOption('openrouter')
    await settings().locator('[data-account=add]').click()
    await settings().locator('input[type=password]').fill(key)
    await settings().locator('[data-account=connect]').click()
    await settings().getByText(/选择账号后可查看模型|账号已授权/u).waitFor()
  }

  await start()
  const first=await state()
  const edited=await fetch(origin+'/api/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({type:'editProject',requestId:randomUUID(),projectId:first.id,path:source,name:'合成交付验收'})})
  assert.ok(edited.ok)
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  await openPage()
  await click('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible')
  await connect()
  await settings().locator('#lead-profile').selectOption({index:1})
  await settings().locator('#lead-model').selectOption(model)
  await settings().locator('[data-lead-members] > summary').click()
  await settings().locator('#lead-policy').selectOption('confirm')
  await settings().locator('[value=claude-cli]').check()
  await settings().locator('[data-lead-advanced] > summary').click()
  await settings().locator('[name=maxParallel]').fill('1')
  await settings().locator('[name=consent]').check()
  await settings().locator('[type=submit]').click()
  await settings().waitFor({state:'detached'})
  await send(goal)
  const proposed=await until('workspace suggested',p=>record(p)?.status==='suggested' && turn(p,goal)?.status==='completed')
  const {id:orderId}=record(proposed)
  assert.equal(record(proposed).job.projectTest,projectTest?'node':undefined)
  assert.equal(launches.length,0)
  await page.locator('#timeline .lead-task[data-order="'+orderId+'"] [data-action=lead-approve]').click()
  const permission=page.getByRole('dialog',{name:'确认派发'})
  await permission.getByText(/隔离副本写文件/u).waitFor()
  await permission.getByText(assignment.title,{exact:true}).waitFor()
  if(projectTest) await permission.getByText(/node --test/u).first().waitFor()
  await capture('approval')
  assert.equal(launches.length,0)
  await permission.getByRole('button',{name:'确认派发',exact:true}).click()
  await permission.waitFor({state:'hidden'})
  const delivered=await until('reviewable delivery and read-only report',p=>record(p)?.status==='review' &&
    p.coordination.turns.some(t=>t.status==='completed' && t.events.some(e=>e.messageId===record(p).messageId)))
  const order=record(delivered)
  const member=delivered.threads.find(t=>t.id===order.threadId)
  assert.equal(launches.length,1)
  assert.deepEqual(member.workspace?.paths,[implementationPath])
  assert.equal(member.workspace?.messageId,order.messageId)
  assert.equal(member.workspace?.status,'unverified')
  // The logical owner id no longer grants a native coordinator's tools.
  // Verify the exact persisted run in this disposable fixture independently.
  await assert.rejects(callBridgeRpc(app.antigravitySocketPath,'threads/evidence',{
    coordinatorId:delivered.coordinator.id,messageId:order.messageId,
  }),/没有主会话权限/u)
  const readDelivery=()=>{
    const db=new DatabaseSync(join(home,'workbench.sqlite'),{readOnly:true})
    try {
      const row=db.prepare('SELECT verification FROM run_evidence WHERE message_id=?').get(order.messageId)
      return {workspace:JSON.parse(row.verification)}
    } finally {db.close()}
  }
  let projectEvidence
  if(projectTest) {
    const {workspace}=await readDelivery()
    assertProjectPassed(workspace.project?.baseline,'recorded project baseline')
    assertProjectPassed(workspace.project?.candidate,'recorded project candidate')
    assert.deepEqual(member.workspace.project,{baseline:{status:'pass'},candidate:{status:'pass'}})
    assert.equal(member.workspace.base,base)
    assert.equal(workspace.baseline,undefined)
    assert.equal(workspace.candidate,undefined)
    assert.equal(workspace.passed,false)
    assert.equal(workspace.base,base)
    projectEvidence=workspace.project
  }
  assert.equal(reports.filter(event=>event.messageId===order.messageId && event.kind==='answered').length,1)
  const evidenceLink=page.locator('#timeline .lead-trace[data-child="'+order.threadId+'"]')
  await (await reveal(evidenceLink)).click()
  const details=page.locator('#workers .managed-details')
  await details.locator('summary').click()
  await details.getByText(implementationPath,{exact:true}).waitFor()
  if(projectTest) {
    await details.getByText('项目测试 · 基线通过 · 候选通过',{exact:true}).waitFor()
    assert.equal(await details.locator('code[title="'+base+'"]').textContent(),base.slice(0,12))
  }
  const downloadLink=details.getByRole('link',{name:'下载变更补丁'})
  await capture('evidence')
  assert.equal(await downloadLink.getAttribute('href'),'/api/workspace.patch?message='+order.messageId)
  const download=page.waitForEvent('download')
  await downloadLink.click()
  await (await download).saveAs(patch)
  const originalPatch=await readFile(patch)
  assert.ok(originalPatch.length>0)
  git(replay,'apply','--check',patch)
  git(replay,'apply',patch)
  assert.deepEqual(git(replay,'diff','--name-only').split('\n'),[implementationPath])
  const candidate=await runWorkspaceTest(replay,'acceptance',acceptance)
  assert.equal(candidate.status,'pass','fixed acceptance must pass on the downloaded candidate: '+candidate.detail)
  if(projectTest) assertProjectPassed(await runWorkspaceTest(replay,'node'),'replayed candidate repository tests')
  await assertSource()

  // Restart after delivery. The original task survives and an offline prompt
  // stays queued until the same synthetic OpenRouter account is reconnected.
  await page.close()
  await stop()
  await start()
  await openPage()
  const restored=await state()
  assert.equal(restored.lead.connected,false)
  assert.equal(restored.lead.conversation,delivered.lead.conversation)
  assert.equal(record(restored).messageId,order.messageId)
  assert.equal(record(restored).status,'review')
  await send(afterRestart)
  await until('offline prompt queued',p=>turn(p,afterRestart)?.status==='queued')
  assert.deepEqual(turns,[goal])
  await openSettings(page)
  await connect()
  await settings().getByRole('button',{name:'关闭',exact:true}).click()
  const reconnected=await until('same account resumed the queue',p=>p.lead.connected && turn(p,afterRestart)?.status==='completed')
  assert.equal(reconnected.lead.profileId,delivered.lead.profileId)
  assert.equal(reconnected.lead.conversation,delivered.lead.conversation)
  assert.equal(launches.length,1)
  assert.equal(record(reconnected).status,'review')

  await (await showOrder(page,orderId)).locator('[data-action=thread]').click()
  const direct=page.getByRole('textbox',{name:'子会话消息'})
  await direct.fill(follow)
  await direct.press('Enter')
  const continued=await until('original member direct follow-up',p=>p.messages.some(m=>
    m.threadId===order.threadId && m.source==='member-chat' && m.kind==='reply' && m.text.trim()))
  assert.equal(launches.length,2)
  assert.deepEqual(launches[1],{...launches[0],resume:true})
  assert.equal(continued.threads.find(t=>t.id===order.threadId).sessionId,member.sessionId)
  assert.equal(record(continued).messageId,order.messageId)
  const patchResponse=await fetch(origin+'/api/workspace.patch?message='+order.messageId)
  assert.ok(patchResponse.ok)
  assert.deepEqual(Buffer.from(await patchResponse.arrayBuffer()),originalPatch)
  if(projectTest) assert.deepEqual((await readDelivery()).workspace.project,projectEvidence)
  await capture('recovered')

  await assertSource()
  await page.reload()
  const card=await showOrder(page,orderId)
  await card.locator('[data-status=review]').waitFor()
  assert.equal(await card.locator('[data-action=lead-review],[data-verdict]').count(),0)
  // Reading a proposed change does not accept or apply it. The optional
  // decision is tucked into the original dispatch and uses its pinned patch.
  const choose=card.locator('[data-action=lead-finishReply]')
  assert.equal(await choose.isVisible(),false)
  await card.locator('details[data-record="'+orderId+'"] > summary').click()
  await choose.click()
  const decision=page.getByRole('dialog',{name:'采用这条回复'})
  await decision.getByText('改动尚未通过独立验证。请先检查对应的补丁。').waitFor()
  assert.equal(await decision.locator('a[download]').getAttribute('href'),'/api/workspace.patch?message='+order.messageId)
  assert.match(await decision.innerText(),new RegExp(implementationPath))
  assert.equal(await decision.locator('textarea,input').count(),0)
  await decision.getByRole('button',{name:'取消',exact:true}).click()
  const final=record(await state())
  assert.equal(final.messageId,order.messageId)
  assert.ok(!final.verdict)
  await capture('reported')
  assert.deepEqual(turns,[goal,afterRestart])
  assert.equal(reports.length,1)
  assert.deepEqual(errors,[])
  assert.deepEqual(outside,[])
  console.log(JSON.stringify({liveMembers:live,changes:[implementationPath],baseline:baseline.status,
    downloadedCandidate:candidate.status,workspaceCertificate:member.workspace.status,
    ...(projectEvidence?{projectTests:{baseline:projectEvidence.baseline.status,candidate:projectEvidence.candidate.status}}:{}),
    recovered:true,originalSessionResumed:true,delivery:final.status,sourceUnchanged:true}))
} catch(error) {
  if(page && !page.isClosed()) console.error(JSON.stringify({errors,
    screen:await page.locator('body').innerText().then(text=>text.slice(-1100)).catch(()=>null)}))
  throw error
} finally {
  await browser?.close()
  if(app?.server.listening) {
    const closed=once(app.server,'close')
    app.close()
    await closed
  }
  await rm(tmp,{recursive:true,force:true})
}
