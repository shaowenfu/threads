import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {openWorkbench, readRequest} from '../apps/web/src/workbench-store.ts'

const providers = ['claude-cli', 'agy-cli', 'codex-cli']
const taskTypes = [
  ['缺陷定位', '从示例日志定位导出空行消失的环节，并列出可复现的输入。'],
  ['实现评审', '审查示例分页设计，验证游标在并发写入时是否会跳过记录。'],
  ['验收设计', '给取消和恢复流程编写验收断言，覆盖失败和重试。'],
  ['交付说明', '把示例迁移方案整理成发布说明，写清回滚需要的前置条件。'],
]
const userTexts = [
  '先确认目标：导出要保留空行。\n验收时请核对表头、空行和最后一行。',
  'Please inspect the pagination sample and note any assumptions.',
  '我补充一个输入：`country=CN&limit=2`，结果应包含两条。',
  '先给我看计划，尤其是这一步会读哪些共享资料。',
  '把刚才的结果和原始证据对一下。\n- 确认版本\n- 核对失败样例',
  '如果验收脚本失败，请保留原始结果并说明阻塞。',
  '能否让成员独立复核重复记录？请直接给它验收条件。',
  'The second sample has a blank quantity. Preserve it as blank.',
  '请用同一规则复核。',
  '这里有两个目标：先保存用户草稿，再处理积压的投递。',
  '回到刚才的范围，先解释空游标，再讨论代码。',
  '收到。请保留当前约束，并补上无权限时的反馈。',
  '请用同一规则复核。',
  '回报表中请标明执行者、证据与是否仍需人工判断。',
  '数据里有两个同名条目，但它们的记录 ID 不同。',
  'Please send the short summary first. Keep the fixture for review.',
  '开始前说明如何回滚。提交和合并留给我。',
  '再补一个例子：\n`{"rows":[0,null,""]}`',
  '收到复核结果后，告诉我哪些验收点已拿到证据。',
  '这个回合只需要验收结论和仍然阻塞的事项。',
]

// This exercises local delivery and persistence. Provider answers are synthetic.
test('offline mixed workload survives one reopen without loss, duplicate delivery or cross-project routing', {timeout:10000}, async t => {
  const home = mkdtempSync(join(tmpdir(), 'threads-phase3-load-'))
  let store = openWorkbench(home)
  let runner
  t.after(() => {
    runner?.close()
    store.close()
    rmSync(home, {recursive:true,force:true})
  })
  const apply = (request, check) => store.action(readRequest(request), check)
  const act = (request, check) => apply({requestId:randomUUID(), ...request}, check)
  const projects = [store.state().projects[0].id, act({type:'createProject',name:'对照项目'}).id].map((id, index) => {
    const path = join(home, 'project-' + (index + 1))
    mkdirSync(path)
    act({type:'editProject',projectId:id,name:'示例项目 ' + (index + 1),path})
    const session = {id:randomUUID(),name:'Coordinator ' + (index + 1)}
    const check = {path,session}
    act({type:'bindCoordinator',projectId:id,sessionId:session.id}, check)
    const desktop = ['antigravity','claude'].map(provider => {
      const {id:threadId} = act({type:'createThread',projectId:id,title:provider + ' Desktop'})
      const child = {id:randomUUID(),name:provider + ' Desktop'}
      act({type:'bindThread',projectId:id,threadId,provider,sessionId:child.id},{path,session:child})
      return {threadId,provider,sessionId:child.id}
    })
    return {id,check,desktop,coordinatorId:session.id,history:[]}
  })
  const [first, second] = projects
  const other = project => project===first ? second : first
  const tasks = taskTypes.flatMap(([title,text], index) => providers.map(provider => ({
    title:title + ' · ' + provider, text, provider, project:projects[index%2],
  })))
  const starts = []
  const launches = new Map()
  const inputs = []
  const reports = []
  let onChange = ()=>{}
  function openRunner() {
    const simulate = provider => (job, progress, signal, identify) => {
      const outcome = Promise.withResolvers()
      assert.ok(!launches.has(job.messageId), 'one launch per dispatch receipt')
      launches.set(job.messageId,{provider,job,progress,signal,identify,finish:outcome.resolve})
      return outcome.promise
    }
    runner = createCliRunner(store.cli,simulate('claude-cli'),()=>onChange(),simulate('agy-cli'),simulate('codex-cli'))
  }
  openRunner()

  const liveBinding = project => store.bindings().find(binding=>binding.projectId===project.id)
  function sync(project, turn) {
    if (turn) project.history.push(turn)
    return store.sync(liveBinding(project),{latest:project.history.at(-1).id,turns:project.history})
  }
  function submitInput(index) {
    const project = projects[index%2]
    const text = userTexts[index]
    if (index%4<2) {
      const request = {type:'sendCoordinator',projectId:project.id,sessionId:project.coordinatorId,
        requestId:randomUUID(),text,mode:'queue'}
      const {id} = apply(request,project.check)
      assert.deepEqual(apply(request,project.check),{id,changed:false})
      const delivery = store.pending().find(row=>row.messageId===id)
      if (delivery.delivery==='sending') assert.ok(store.update(delivery,{delivery:'queued',queueId:randomUUID()}))
      inputs.push({project,id,text,request})
    } else {
      const id = randomUUID()
      const turn = {id:randomUUID(),clients:[],entries:[
        {id,kind:'prompt',text,createdAt:1_700_000_000_000+index,attachments:[]},
      ]}
      assert.equal(sync(project,turn),true)
      inputs.push({project,id,text})
    }
  }
  function submitReport(index) {
    const project = projects[index%2]
    const {sessionId,provider,threadId} = project.desktop[Math.floor(index/2)%2]
    const text = '成员主动回报 ' + (index+1) + '。\n证据已写入本轮记录，待 Coordinator 核对。'
    const request = {sessionId,provider,requestId:randomUUID(),text}
    const {id,changed} = store.report(request)
    assert.equal(changed,true)
    assert.deepEqual(store.report(request),{id,changed:false})
    reports.push({project,id,text,threadId,request})
  }
  async function runWave(wave) {
    const batch = []
    for (let offset=0; offset<6; offset++) {
      submitInput(10*wave+offset)
      const {project,provider,title,text} = tasks[6*wave+offset]
      const request = {coordinatorId:project.coordinatorId,requestId:randomUUID(),provider,title,text,execution:'review',
        model:provider==='claude-cli'?'sonnet':'default',effort:provider==='claude-cli'?'medium':'default'}
      const receipt = runner.request('start',request)
      assert.deepEqual(runner.request('start',request),receipt)
      const run = launches.get(receipt.messageId)
      assert.equal(run.provider,provider)
      assert.equal(run.job.path,project.check.path)
      assert.ok(run.job.text.includes(text))
      if (run.identify) run.identify(randomUUID())
      const step = '公开进度 ' + title
      run.progress('agent','模拟成员已接单')
      run.progress(offset%2?'tool':'commentary',step)
      run.progress('agent','模拟检查已完成')
      const entry = {project,request,receipt,step,answer:'模拟交付 · '+title}
      starts.push(entry)
      batch.push(entry)
      if (offset%2===0) submitReport(3*wave+offset/2)
    }
    for (let offset=6; offset<10; offset++) submitInput(10*wave+offset)

    const completed = Promise.withResolvers()
    onChange = () => {
      if (batch.every(({project,receipt})=>store.result(project.coordinatorId,receipt.messageId)?.delivery!=='running')) {
        completed.resolve()
      }
    }
    for (const {receipt,answer} of batch.toReversed()) launches.get(receipt.messageId).finish(answer)
    await completed.promise
    onChange = ()=>{}
    for (const {project,receipt,answer} of batch) {
      assert.equal(store.result(project.coordinatorId,receipt.messageId)?.reply,answer)
    }
  }

  await runWave(0)
  const before = store.pending()
  assert.ok(before.some(row=>row.delivery==='queued'))
  assert.ok(before.some(row=>row.delivery==='scheduled'))
  assert.equal(before.filter(row=>row.delivery==='waiting').length,3)
  const cursors = new Map(projects.map(p=>[p.id,store.brief.read({coordinatorId:p.coordinatorId}).seq]))
  runner.close()
  store.close()
  store = openWorkbench(home)
  store.cli.recover()
  openRunner()
  assert.deepEqual(store.pending(),before)
  for (const {request,receipt} of starts) assert.deepEqual(runner.request('start',request),receipt)
  for (const {project,id,request} of inputs) if (request) assert.deepEqual(apply(request,project.check),{id,changed:false})
  for (const {id,request} of reports) assert.deepEqual(store.report(request),{id,changed:false})
  const original = starts[0]
  assert.throws(()=>runner.request('start',{...original.request,coordinatorId:other(original.project).coordinatorId}),{status:409})
  for (const project of projects) assert.equal(sync(project),false)
  assert.equal(launches.size,6)
  await runWave(1)
  assert.equal(launches.size,12)

  // Simulate observing the original queued user turns and member reports. Once
  // the user queue drains, each report may reach only its own Coordinator.
  for (const project of projects) {
    const users = inputs.filter(input=>input.project===project && input.request)
    const notices = reports.filter(report=>report.project===project)
    const pending = ()=>store.pending().filter(row=>row.projectId===project.id)
    assert.deepEqual(pending().map(row=>row.messageId),[...users,...notices].map(entry=>entry.id))
    for (const {id,text} of users) {
      const row = pending()[0]
      assert.equal(row.messageId,id)
      const turnId = randomUUID()
      const reply = '模拟 Coordinator 回复 · ' + id
      const delivery = row.delivery==='scheduled' ? store.claim(row) : row
      assert.ok(store.update(delivery,{delivery:'running',turnId}))
      assert.ok(store.update({...delivery,delivery:'running'},{delivery:'answered',reply}))
      assert.equal(sync(project,{id:turnId,clients:[id],entries:[
        {id:randomUUID(),clientId:id,kind:'prompt',text,createdAt:1,attachments:[]},
        {id:randomUUID(),kind:'reply',text:reply,createdAt:2,attachments:[]},
      ]}),false)
    }
    for (const {id} of notices) {
      const row = pending()[0]
      assert.equal(row.messageId,id)
      assert.ok(store.update(row,{delivery:'sending'}))
      assert.ok(store.update({...row,delivery:'sending'},{delivery:'answered',reply:'模拟确认回报 · '+id}))
    }
    assert.deepEqual(pending(),[])
    assert.equal(sync(project),false)
  }

  const state = store.state().projects
  const timeline = project=>state.find(item=>item.id===project.id).messages
  const deltaSizes = []
  for (const project of projects) {
    const own = timeline(project)
    const foreign = timeline(other(project))
    const ownStarts = starts.filter(entry=>entry.project===project)
    const ownReports = reports.filter(entry=>entry.project===project)
    const ownInputs = inputs.filter(entry=>entry.project===project)
    const brief = store.brief.read({coordinatorId:project.coordinatorId})
    assert.deepEqual(new Set(brief.tasks.map(task=>task.messageId)),new Set(ownStarts.map(entry=>entry.receipt.messageId)))
    assert.deepEqual(new Set(brief.inbox.map(report=>report.id)),new Set(ownReports.map(report=>report.id)))
    assert.equal(brief.tasks.length,6)
    assert.equal(brief.inbox.length,3)
    assert.equal(ownInputs.length,10)
    assert.equal(new Set(own.map(message=>message.id)).size,own.length)
    for (const {id,text} of ownInputs) {
      assert.equal(own.filter(message=>message.id===id && message.kind==='prompt' && message.text===text).length,1)
      assert.ok(!foreign.some(message=>message.id===id))
    }
    for (const {id,text,threadId} of ownReports) {
      assert.equal(own.filter(message=>message.id===id && message.text===text).length,1)
      assert.ok(!foreign.some(message=>message.id===id))
      assert.equal(brief.inbox.find(report=>report.id===id)?.threadId,threadId)
    }
    for (const {receipt,step,answer} of ownStarts) {
      const entries = own.filter(message=>message.threadId===receipt.threadId)
      const progress = entries.find(message=>message.id==='activity-'+receipt.messageId)?.activity.steps
      assert.equal(progress?.filter(item=>item.text===step).length,1)
      assert.equal(entries.filter(message=>message.kind==='reply' && message.text===answer).length,1)
      assert.equal(own.filter(message=>message.kind==='report' && message.text===answer).length,1)
      assert.equal(store.result(other(project).coordinatorId,receipt.messageId),undefined)
      assert.equal(store.target(other(project).coordinatorId,receipt.threadId),undefined)
      assert.ok(!foreign.some(message=>message.threadId===receipt.threadId || message.text===answer))
    }
    const next = store.brief.read({coordinatorId:project.coordinatorId,after:cursors.get(project.id),delta:true})
    const newTaskMessages = new Set(starts.slice(6).filter(entry=>entry.project===project).map(entry=>entry.receipt.messageId))
    assert.deepEqual(new Set(next.changes.filter(change=>change.taskId).map(change=>change.messageId)),newTaskMessages)
    const notices = next.changes.filter(change=>change.taskId===null)
    assert.deepEqual(new Set(notices.map(change=>change.messageId)),new Set(ownReports.map(report=>report.id)))
    for (const report of ownReports) {
      const expected = reports.indexOf(report)<3 ? [] : ['notice.waiting']
      assert.deepEqual(notices.filter(change=>change.messageId===report.id).map(change=>change.kind),
        [...expected,'notice.sending','notice.answered'])
    }
    const empty = store.brief.read({coordinatorId:project.coordinatorId,after:next.next,delta:true})
    assert.deepEqual(empty,{seq:brief.seq,mode:brief.mode,changes:[],more:false,next:brief.seq})
    deltaSizes.push(Buffer.byteLength(JSON.stringify(empty)))
    assert.ok(deltaSizes.at(-1)<1024)
  }
  assert.equal(inputs.length,20)
  // Twelve public progress steps, twelve member results and six Desktop reports.
  assert.equal(starts.length*2+reports.length,30)
  t.diagnostic('Empty delta responses for the two projects: ' + deltaSizes.join(', ') + ' bytes.')
})
