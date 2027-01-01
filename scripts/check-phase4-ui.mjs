// Temporary workbench, real browser and Responses protocol. The upstream
// Coordinator is always a deterministic fixture. Only --live-members can
// start an already signed-in member. It uses a new, empty synthetic project.
// Add --change-alias to verify a resumed Claude turn with Haiku and low effort.
import assert from 'node:assert/strict'
import {closeDispatches,openDispatches} from './check-dispatch-panel.mjs'
import {once} from 'node:events'
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'
import {claudeArgs,runClaude} from '../packages/adapters/src/claude-cli.ts'
import {runAgy} from '../packages/adapters/src/agy-run.ts'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const live=process.argv.includes('--live-members')
const mixed=process.argv.includes('--mixed')
const progress=process.argv.includes('--with-progress')
assert.ok(!progress||!live,'Progress scenario requires offline member fixtures')
const changeAlias=process.argv.includes('--change-alias')
const mini=process.argv.includes('--minimax')
assert.ok(!mini || (!live && changeAlias),'MiniMax checks use offline resumed member fixtures')
const followModel=mini?'MiniMax-M4':live && !changeAlias?'sonnet':'haiku'
const followEffort='low'
const shots=process.env.THREADS_UI_SCREENSHOTS
const home=mkdtempSync(join(tmpdir(),'threads-phase4-ui-'))
const work=join(home,'example')
mkdirSync(work,{mode:0o700})
const model='example/planner'
const goal='检查订货与退货的两种计算，交叉核对数量。'
const nextQuestion='现在两项工作是什么状态？'
const follow='在你刚才算出的订货总数上再加三件是多少？只写“追加后共 N 件”，将 N 换成结果。'
const specs=[
  {key:'order',title:'核算订货数量',agent:'claude-cli',goal:'仓库有 12 箱，每箱 12 件。请核算总件数，第一行写“订货 N 件”，第二行说明换算。'},
  {key:'return',title:'核算退货数量',agent:mixed?'agy-cli':'claude-cli',goal:'另有 7 箱退货，每箱 8 件。请核算总件数，第一行写“退货 N 件”，第二行说明换算。'}
].map(s=>({...s,mode:'review',scope:'只做这个无敏感数据的算例，禁止读写文件或调用工具。',
  deliverable:'一行结果和一行算式。',acceptance:'数量、单位、换算均正确。'}))
const gates=[Promise.withResolvers(),Promise.withResolvers()]
const launches=[],errors=[],decisions=[],reports=[]
const releaseModel=Promise.withResolvers()
const final=(text,tools=[])=>{
  const output=tools.length?tools.map((job,i)=>({type:'function_call',status:'completed',call_id:'call_'+i,
    id:'item_'+i,name:'dispatch',arguments:JSON.stringify(job)})):
    [{type:'message',role:'assistant',content:[{type:'output_text',text}]}]
  return new Response('data: '+JSON.stringify({type:'response.completed',
    response:{id:'r_'+randomUUID(),status:'completed',model,output}})+'\n\n',{headers:{'Content-Type':'text/event-stream'}})
}
const inbound=[]
async function localProvider(url,init) {
  assert.ok(url.startsWith('https://openrouter.ai/api/v1/'))
  if(url.endsWith('/key')) return Response.json({data:{disabled:false}})
  if(url.endsWith('/models')) return Response.json({data:[{id:model,name:'演练模型 · 仅本机'},{id:'example/check',name:'复核模型'}]})
  assert.ok(url.endsWith('/responses'))
  const request=JSON.parse(init.body)
  const last=request.input.at(-1)
  const q=last.content
  assert.ok(!init.body.includes(follow),'member-only prompt leaked to main model')
  inbound.push({kind:last.type||last.role,model:request.model})
  if(last.type==='function_call_output') {
    const receipts=request.input.filter(x=>x.type==='function_call_output').map(x=>JSON.parse(x.output))
    assert.equal(new Set(receipts.map(r=>r.id)).size,2)
    assert.ok(receipts.every(r=>r.status==='suggested'))
    return final('订货和退货可分别核算。我列出了两项建议，可单独启动或一起启动。')
  }
  if(last.role==='assistant') {
    assert.ok(request.tools.every(t=>t.name==='inspect'))
    const data=JSON.parse(q.slice(q.indexOf('[' ,1)))
    reports.push(...data)
    const summary=data.map(r=>r.status==='review'?(r.taskKey==='order'?'订货成员':'退货成员')+'已交付，等待核验。':'成员未完成，请核对回执。').join('')
    return final(summary)
  }
  assert.equal(last.role,'user')
  decisions.push(q)
  if(q===goal) return final('',specs)
  if(q===nextQuestion) {
    const snap=JSON.parse(request.input.at(-2).content.slice(request.input.at(-2).content.indexOf('{')))
    const running=snap.tasks.filter(t=>t.status==='running')
    assert.equal(running.length,2)
    await releaseModel.promise
    return final('两名成员正在并行核对，仍可继续对话。')
  }
  return final('已记录。')
}
function worker(agent) {
  return async (task,progress,signal,identify)=>{
    assert.equal(task.path,work)
    const i=launches.length
    const row={agent,session:task.sessionId,model:task.model,effort:task.effort,resume:task.resume,started:Date.now()}
    launches.push(row)
    try {
      if(changeAlias && agent==='claude-cli' && task.resume) {
        const args=claudeArgs(task)
        row.claudeFlags={model:args[args.indexOf('--model')+1],effort:args[args.indexOf('--effort')+1],
          resumesOriginal:args.includes('--resume') && args[args.indexOf('--resume')+1]===task.sessionId}
      }
      if(live) {
        const value=await (agent==='claude-cli'?runClaude(task,progress,signal):runAgy(task,progress,signal,identify))
        row.valid=!!value.trim()
        row.finished=Date.now()
        return value
      }
      if(identify) identify(task.resume?task.sessionId:randomUUID())
      progress('agent','正在核对样例中的换算')
      if(i<2) await gates[i].promise
      return ['订货 144 件，12 × 12 = 144','退货 56 件，7 × 8 = 56','追加后共 147 件'][i]
    } finally { row.finished??=Date.now() }
  }
}
const app=createWorkbenchServer(home,join(home,'no-codex.sock'),{dir:join(home,'registry')},
  {claudeProjects:join(home,'no-other-projects'),antigravityBrain:join(home,'no-history')},
  worker('claude-cli'),worker(mixed?'agy-cli':'disabled'),(h,opts)=>createModelAccounts(h,{...opts,fetch:localProvider}))
app.server.listen(0,'127.0.0.1')
await once(app.server,'listening')
const origin='http://127.0.0.1:'+app.server.address().port
const state=async()=> (await (await fetch(origin+'/api/state')).json()).projects[0]
const browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
const page=await browser.newPage({viewport:{width:1480,height:900}})
page.setDefaultTimeout(live?70000:6500)
page.on('pageerror',e=>errors.push(e.message))
page.on('response',r=>{if(r.status()>=400) errors.push(new URL(r.url()).pathname+' '+r.status())})
const image=async label=>{if(shots) await page.screenshot({path:join(shots,(live?(mixed?'mixed-':'live-'):'offline-')+label+'.png')})}
const waitFor=async (fn,name,timeout=live?150000:7000)=>{
  const start=Date.now()
  while(Date.now()-start<timeout) {
    const s=await state()
    const failure=s.coordination?.turns.find(t=>t.error)
    assert.ok(!failure,'Coordinator error '+failure?.error?.code)
    if(await fn(s)) return s
    await wait(50)
  }
  throw Error('Timeout waiting for '+name)
}
const main=page.locator('#write textarea')
const member=page.locator('#workers .composer textarea')
const click=selector=>page.locator(selector).first().click()
const send=async (input,value)=>{await input.fill(value);await input.press('Enter')}
try {
  const p=await state()
  const change=await fetch(origin+'/api/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({type:'editProject',requestId:randomUUID(),projectId:p.id,path:work,name:'库存核算 · 隔离验收',environment:'示例'})})
  assert.ok(change.ok)
  await page.goto(origin)
  await click('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible')
  await page.selectOption('#lead-provider','openrouter')
  await click('.lead-setup [data-account=add]')
  await page.locator('.lead-setup input[type=password]').fill('sk-or-only-local-fixture')
  await click('.lead-setup [data-account=connect]')
  await page.waitForFunction(()=>document.querySelector('#lead-profile')?.options.length>1)
  await page.selectOption('#lead-profile',{index:1})
  await page.selectOption('#lead-model',model)
  await page.selectOption('#lead-policy','confirm')
  await page.check('.lead-setup [value=claude-cli]')
  if(mixed) await page.check('.lead-setup [value=agy-cli]')
  await page.check('.lead-setup [name=consent]')
  await click('.lead-setup [type=submit]')
  await page.locator('#write form[data-lead]:not([data-lead=""]) textarea').waitFor()
  assert.equal(inbound.length,0)
  await send(main,goal)
  await openDispatches(page)
  await page.locator('[data-action=lead-all]').waitFor()
  assert.equal(launches.length,0)
  await image('proposals')
  if(progress) {
    await closeDispatches(page)
    await click('#lead-work .lead-work-control')
    await waitFor(s=>s.coordination.projectPause?.suggestions===2,'project hold')
    await openDispatches(page)
  }
  await click('[data-action=lead-all]')
  await closeDispatches(page)
  if(progress) {
    await waitFor(s=>s.coordination.projectPause?.approved===2,'deferred dispatch')
    assert.equal(launches.length,0)
    await page.reload()
    await page.locator('#lead-work .lead-work-paused').waitFor()
    assert.equal(launches.length,0)
    await click('#lead-work .lead-work-control')
    await page.locator('.lead-work-review[open]').waitFor()
    assert.match(await page.locator('.lead-work-review dl').innerText(),/2/u)
    await click('.lead-work-review button[type=submit]')
    // Members can start on the server while the original confirmation
    // dialog still makes the input inert. Exercise two immediate sends as
    // soon as the composer is accessible, without waiting between them.
    await page.locator('.lead-work-review[open]').waitFor({state:'hidden'})
  }
  const running=await waitFor(s=>s.coordination?.orders.filter(o=>o.status==='running').length===2,'parallel claims')
  assert.equal(launches.length,2)
  assert.notEqual(launches[0].session,launches[1].session)
  await send(main,nextQuestion)
  await send(main,'稍后请分别列出依据。')
  await waitFor(s=>s.coordination.turns.some(t=>t.status==='queued'&&t.input==='稍后请分别列出依据。'),'ordered user input')
  releaseModel.resolve()
  await page.getByText('两名成员正在并行核对，仍可继续对话。',{exact:true}).first().waitFor()
  const selected=running.coordination.orders.find(o=>o.key==='order')
  await click('#workers .thread-row[data-id="'+selected.threadId+'"]')
  await member.waitFor()
  await send(member,follow)
  await waitFor(s=>s.messages.some(m=>m.source==='member-chat' && m.delivery==='scheduled'),'direct chat queued while member works')
  await click('#workers .cli-choice')
  const form=page.locator('#dialog-form')
  const profile=form.locator('[name=userSettings]')
  if(mini) {
    if(!process.env.THREADS_CLAUDE_SETTINGS) {
      assert.ok(await profile.isDisabled(),'disable gateway changes while work or a message is pending')
      assert.ok(!await profile.isChecked())
    } else assert.equal(await profile.count(),0)
    await form.locator('[name=model]').selectOption('custom')
    await form.locator('[name=customId]').fill('MiniMax-M2.5')
  }
  await form.locator('[name=model]').selectOption(followModel)
  if(mini) assert.equal(await form.locator('[name=customId]').isDisabled(),true)
  await form.locator('[name=effort]').selectOption(followEffort)
  await form.locator('button[type=submit]').click()
  await page.locator('#workers .cli-choice').getByText(/low/iu).first().waitFor()
  await image('parallel')
  gates[0].resolve()
  gates[1].resolve()
  const terminal=await waitFor(s=>s.coordination.orders.length===2 && s.coordination.orders.every(o=>o.status!=='running' && o.status!=='queued') &&
    s.coordination.turns.every(t=>t.status==='completed') && reports.length>=2,'completion and report summaries')
  assert.deepEqual(terminal.coordination.orders.map(o=>o.status),['review','review'])
  const all=await waitFor(s=>s.messages.some(m=>m.source==='member-chat'&&m.kind==='reply'),'direct reply')
  assert.equal(reports.length,2)
  assert.equal(new Set(reports.map(r=>r.eventId)).size,2)
  assert.ok(reports.find(r=>r.taskKey==='order')?.excerpt?.includes('144'))
  assert.ok(reports.find(r=>r.taskKey==='return')?.excerpt?.includes('56'))
  assert.equal(launches.length,3)
  assert.ok(launches[2].resume)
  assert.equal(launches[2].session,launches[0].session)
  assert.equal(launches[2].effort,followEffort)
  assert.equal(launches[2].model,followModel)
  if(changeAlias) {
    assert.equal(launches[2].agent,'claude-cli')
    assert.notEqual(launches[0].model,launches[2].model)
    assert.notEqual(launches[0].effort,launches[2].effort)
    assert.deepEqual(launches[2].claudeFlags,{model:followModel,effort:followEffort,resumesOriginal:true})
  }
  assert.ok(all.messages.some(m=>m.source==='member-chat'&&m.kind==='reply'&&m.text.includes('147')))
  await page.getByText(/追加后共\s*147\s*件/u).last().waitFor()
  if(mini && !process.env.THREADS_CLAUDE_SETTINGS) {
    // Only toggle the preference against an offline runner; do not launch a
    // model or open any local settings to exercise this UI.
    for(const enabled of [true,false]) {
      await click('#workers .cli-choice')
      assert.equal(await profile.isChecked(),!enabled)
      assert.ok(await profile.isEnabled())
      await form.getByText(/原会话上下文和后续消息/u).waitFor()
      await profile.setChecked(enabled)
      await form.locator('button[type=submit]').click()
      await form.waitFor({state:'hidden'})
      await waitFor(s=>s.threads.find(t=>t.id===selected.threadId)?.userSettings===enabled,'remember selected gateway')
    }
    assert.equal(launches.length,3)
  }
  await openDispatches(page)
  const reportsInView=page.locator('#brief-orders .exchange-entry')
  await reportsInView.last().waitFor()
  assert.equal(await reportsInView.count(),2)
  assert.equal(await page.locator('.exchange-entry .exchange-body:visible').count(),0)
  assert.equal(await page.locator('#timeline').getByText(follow).count(),0)
  await reportsInView.first().locator('.exchange-toggle').click()
  assert.ok(await reportsInView.first().locator('.exchange-body').isVisible())
  await reportsInView.first().locator('.exchange-toggle').click()
  await click('.lead-task[data-order="'+selected.id+'"] [data-action=lead-review]')
  await page.locator('#dialog-form [name=verdict]').selectOption('accept')
  await page.locator('#dialog-form [name=text]').fill('核对 12 × 12 = 144，验收通过。')
  await click('#dialog-form button[type=submit]')
  await page.getByRole('dialog',{name:'核验交付'}).waitFor({state:'hidden'})
  await openDispatches(page)
  await page.locator('[data-action=lead-archive]').first().waitFor()
  await image('review')
  await click('[data-action=lead-archive]')
  await click('#dialog-form button[type=submit]')
  await page.getByRole('dialog',{name:'归档成员'}).waitFor({state:'hidden'})
  await openDispatches(page)
  await page.locator('[data-action=lead-restore]').waitFor()
  await page.reload()
  await openDispatches(page)
  await click('[data-action=lead-restore]')
  await click('#dialog-form button[type=submit]')
  await page.getByRole('dialog',{name:'恢复成员'}).waitFor({state:'hidden'})
  await openDispatches(page)
  await page.locator('[data-action=lead-archive]').first().waitFor()
  assert.equal(launches.length,3)
  if(progress) {
    await click('#brief-orders .brief-steps summary')
    await page.locator('.lead-work-steps [data-stage=accepted]').waitFor()
    assert.equal(await page.locator('.lead-work-steps li').count(),2)
    await click('.lead-work-steps [data-stage=attention] [data-action=result]')
    await click('[data-action=lead-checkDelivery]')
    await click('#dialog-form button[type=submit]')
    const checked=await waitFor(s=>s.coordination.turns.some(t=>t.status==='completed' &&
      t.events.some(e=>e.kind==='check')),'review recommendation')
    assert.equal(checked.coordination.work.accepted,1)
    assert.equal(checked.coordination.work.attention,1)
    assert.equal(reports.filter(r=>r.kind==='check').length,1)
    assert.equal(launches.length,3)
    await page.locator('#dialog-form').waitFor({state:'hidden'})
    await page.locator('.lead-work-tally').waitFor()
    await image('progress')
  }
  await closeDispatches(page)
  assert.deepEqual(decisions,[goal,nextQuestion,'稍后请分别列出依据。'])
  for(const width of [320,390,800,960,1220,1720]) {
    await page.setViewportSize({width,height:830})
    await wait(150)
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'overflow at '+width)
    if(width===390) await image('narrow')
  }
  assert.deepEqual(errors,[])
  const overlap=Math.min(launches[0].finished,launches[1].finished)-Math.max(launches[0].started,launches[1].started)
  assert.ok(overlap>0)
  console.log(JSON.stringify({coordinator:'synthetic Responses via OpenRouterProvider',live,mixed,...(changeAlias?{changeAlias}:{}),overlapMs:overlap,
    launches:launches.map(({session,...data})=>data),reports:reports.length,modelRequests:inbound.length,errors}))
} catch(error) {
  const project=await state().catch(()=>({}))
  console.log(JSON.stringify({browserErrors:errors,turns:project.coordination?.turns.map(t=>[t.origin,t.status,t.error?.code]),
    jobs:project.coordination?.orders.map(o=>[o.key,o.status,o.reason,o.error]),screen:await page.locator('body').innerText().then(s=>s.slice(-650)).catch(()=>'')}))
  await image('failure')
  throw error
} finally {
  for(const gate of gates) gate.resolve()
  releaseModel.resolve()
  await browser.close()
  const closed=once(app.server,'close')
  app.close()
  await closed
  rmSync(home,{recursive:true,force:true})
}
