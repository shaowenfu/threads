// Chromium and a temporary workbench only. Model responses and CLI members are synthetic.
import assert from 'node:assert/strict'
import {openOptions,openSettings,reveal,showOrder} from './check-dispatch-panel.mjs'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {callBridgeRpc} from '../packages/adapters/src/antigravity-session.ts'

if (process.argv.includes('--live-members')) throw Error('check-lead-edges cannot run with --live-members')
const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const home=mkdtempSync(join(tmpdir(),'threads-lead-edges-'))
const work=join(home,'fixture')
mkdirSync(work,{mode:0o700})

const model='example/edges'
let catalogModel=model
const goal='为合成示例准备三项任务。'
const hold='保持这轮运行，等待我手动停止。'
const withdrawn='这条排队消息稍后撤回。'
const next='停止之后执行这一条。'
const authError='模拟账号授权失效。'
const waiting=['恢复后处理第一条。','恢复后处理第二条。']
const interrupted='保存一项派单建议后模拟主模型中断。'
const recoveryJob=jobFields=>({key:'already-saved',title:'不可重复启动',goal:'测试中断',agent:'claude-cli',
  mode:'review',scope:'只使用合成信息',deliverable:'核对',acceptance:'通过',requireApproval:true,...jobFields})
const newContext='这条属于新账号上下文。'
const original='初次证据：合计 12 件。'
const revised='修订证据：合计 15 件。'
const update='重新计算 12 加 3，并核对单位。'
const job=(key,title,goal,mode='review')=>({key,title,goal,mode,agent:'claude-cli',
  scope:'只处理当前合成样例。',deliverable:'给出数字与单位。',acceptance:'结果可独立核对。'})
const jobs=[
  job('workspace','合成工作区确认','仅检查确认界面。','workspace'),
  job('check','修订与复核','计算第一批合成件数。'),
  job('stop','等待手动停止','用于模拟成员停止。'),
]
const launches=[],prompts=[],reportCalls=[],actionLog=[],errors=[],external=[]
let accountChecks=0,accountExpired=false,modelStopped=false
const usage={input_tokens:24,output_tokens:6,cost:.001}
const completed=(text,tools=[])=>{
  const output=tools.length?tools.map(spec=>({type:'function_call',id:'item-'+spec.key,call_id:'call-'+spec.key,
    status:'completed',name:'dispatch',arguments:JSON.stringify(spec)})):
    [{type:'message',role:'assistant',content:[{type:'output_text',text}]}]
  return new Response('data: '+JSON.stringify({type:'response.completed',response:{
    id:'resp-'+randomUUID(),status:'completed',model:catalogModel,output,usage}})+'\n\n',
  {headers:{'Content-Type':'text/event-stream'}})
}
async function upstream(url,{body,signal}) {
  assert.match(url,/^https:\/\/openrouter\.ai\/api\/v1\/(key|models|responses)$/u)
  if (url.endsWith('/key')) {
    accountChecks++
    accountExpired=false
    return Response.json({data:{disabled:false}})
  }
  if (url.endsWith('/models')) return Response.json({data:[{id:catalogModel,name:'离线复核模型'}]})
  const request=JSON.parse(body)
  const last=request.input.at(-1)
  if (last.role==='user' && last.content===interrupted) return completed('',[recoveryJob()])
  // A second response reusing the call ID is rejected after step one committed.
  if (last.type==='function_call_output' && last.call_id==='call-already-saved') return completed('',[recoveryJob()])
  if (last.type==='function_call_output') return completed('三项工作已列出，均待确认。')
  if (last.role==='assistant') {
    assert.deepEqual(request.tools.map(tool=>tool.name),['inspect'])
    const evidence=JSON.parse(last.content.slice(last.content.indexOf('[',1)))
    reportCalls.push(...evidence)
    if(reportCalls.length===1) return Response.json({error:{code:'rate_limit_exceeded'}},{status:429})
    return completed('已收到成员证据。')
  }
  assert.equal(last.role,'user')
  prompts.push({text:last.content,input:request.input,model:request.model})
  if (last.content===goal) return completed('',jobs)
  if (last.content===hold) {
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>{
      modelStopped=true
      reject(signal.reason)
    },{once:true}))
  }
  if (last.content===authError) accountExpired=true
  if (accountExpired) return Response.json({error:{message:'Synthetic authorization expired'}},{status:403})
  return completed('已复核：'+last.content)
}
async function runMember(task,progress,signal) {
  assert.equal(task.path,work)
  assert.notEqual(task.execution,'workspace')
  launches.push({sessionId:task.sessionId,resume:task.resume,text:task.text,signal})
  progress('agent','正在核对合成样例。')
  if (task.text.includes(jobs[2].goal)) {
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>{
      task.onStopped()
      reject(signal.reason)
    },{once:true}))
  }
  return task.resume?revised:original
}

let app,browser,page
try {
  app=createWorkbenchServer(home,join(home,'no-codex.sock'),{dir:join(home,'registry')},
    {claudeProjects:join(home,'no-claude'),antigravityBrain:join(home,'no-antigravity')},
    runMember,async()=>{throw Error('No Antigravity member was approved')},
    (directory,options)=>createModelAccounts(directory,{...options,fetch:upstream}))
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const origin='http://127.0.0.1:'+app.server.address().port
  const state=async()=> (await (await fetch(origin+'/api/state')).json()).projects[0]
  const initial=await state()
  const setup=await fetch(origin+'/api/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({type:'editProject',requestId:randomUUID(),projectId:initial.id,path:work,name:'独立样例'})})
  assert.ok(setup.ok)
  const desktopMember=randomUUID()
  function bindDesktopFixture() {
    const fixtureStore=openWorkbench(home)
    try {
      const bind=input=>readRequest({requestId:randomUUID(),projectId:initial.id,...input})
      const {id:threadId}=fixtureStore.action(bind({type:'createThread',title:'合成 Desktop 成员'}))
      fixtureStore.action(bind({type:'bindThread',threadId,sessionId:desktopMember,provider:'antigravity'}),
        {path:work,session:{id:desktopMember,name:'合成 Desktop 成员'}})
    } finally {
      fixtureStore.close()
    }
  }
  const mail=text=>callBridgeRpc(app.antigravitySocketPath,'threads/sendToCoordinator',{
    sessionId:desktopMember,requestId:randomUUID(),text,
  })
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  page=await browser.newPage({viewport:{width:1480,height:900}})
  page.setDefaultTimeout(8000)
  page.on('pageerror',error=>errors.push(error.message))
  page.on('response',reply=>{if(reply.status()>=400) errors.push(new URL(reply.url()).pathname+' '+reply.status())})
  await page.route('**/*',route=>{
    const url=new URL(route.request().url())
    if (url.origin!==origin) {
      external.push(url.origin)
      return route.abort()
    }
    if (url.pathname==='/api/lead' && route.request().method()==='POST') actionLog.push(route.request().postDataJSON())
    return route.continue()
  })
  async function until(label,predicate) {
    const timeout=Date.now()+8000
    let project
    do {
      project=await state()
      if (predicate(project)) return project
      await wait(25)
    } while(Date.now()<timeout)
    assert.fail(label+': '+JSON.stringify({turns:project.coordination?.turns.map(t=>[t.input,t.status,t.error?.code]),
      orders:project.coordination?.orders.map(o=>[o.key,o.status,o.reason]),errors}))
  }
  const click=selector=>page.locator(selector).first().click()
  const main=page.locator('#write textarea')
  const send=async text=>{
    await main.fill(text)
    await page.getByRole('button',{name:'发送给 Coordinator',exact:true}).click()
  }
  const order=(p,key)=>p.coordination.orders.findLast(row=>row.key===key)
  const turn=(p,text)=>p.coordination.turns.find(row=>row.input===text)
  const timeline=page.locator('#timeline')
  const record=id=>timeline.locator('.lead-record[data-entry="turn-'+id+'"]')
  const command=(container,type)=>container.locator('[data-action="lead-'+type+'"]').click()
  const orderCommand=async (id,type)=>command(await showOrder(page,id),type)
  const history=async ()=> (await openOptions(page)).locator('[data-action=lead-history]').click()
  // Old clients can still record decisions against the exact receipt and
  // version. Exercise that boundary without requiring a form in the chat.
  async function legacyDecision(row,type,text,verdict,status=200) {
    const {lead}=await state()
    assert.equal(lead.conversation,row.conversation)
    const body=JSON.stringify({requestId:randomUUID(),projectId:initial.id,version:lead.version,
      type,id:row.id,messageId:row.messageId,taskVersion:row.version,text,verdict})
    const response=await fetch(origin+'/api/lead',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body})
    assert.equal(response.status,status,(await response.json()).error)
  }
  const form=page.locator('#dialog-form')
  const submit=async()=>{
    await form.locator('button[type=submit]').click()
    await page.locator('#modal').waitFor({state:'hidden'})
  }
  const settings=page.locator('.lead-setup')
  const consent=settings.locator('[name=consent]')
  async function connect(key) {
    await (await reveal(settings.locator('#lead-provider'))).selectOption('openrouter')
    await settings.locator('[data-account=add]').click()
    await settings.locator('input[type=password]').fill(key)
    await settings.locator('[data-account=connect]').click()
    await settings.getByText(/选择账号后可查看模型|账号已授权/u).waitFor()
  }
  async function saveAccount(index) {
    await settings.locator('#lead-profile').selectOption({index})
    await settings.locator('#lead-model').selectOption(model)
    await (await reveal(settings.locator('#lead-policy'))).selectOption('confirm')
    await settings.locator('[value=claude-cli]').check()
    if(await consent.isVisible()) await consent.check()
    await settings.locator('[type=submit]').click()
    await settings.waitFor({state:'detached'})
  }

  await page.goto(origin)
  await click('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible')
  await connect('sk-or-only-fixture-one')
  await saveAccount(1)
  bindDesktopFixture()
  await send(goal)
  const proposed=await until('three suggestions',p=>p.coordination?.orders.length===3 && turn(p,goal)?.status==='completed')
  const workspace=order(proposed,'workspace')
  await orderCommand(workspace.id,'approve')
  const gate=page.getByRole('dialog',{name:'确认派发'})
  await gate.getByText('合成工作区确认', {exact:true}).waitFor()
  await gate.getByText(/隔离副本写文件/u).waitFor()
  assert.equal(actionLog.filter(row=>row.type==='approve').length,0)
  assert.equal(launches.length,0)
  await page.keyboard.press('Escape')
  await gate.waitFor({state:'hidden'})
  await orderCommand(workspace.id,'cancel')
  await until('workspace proposal withdrawn without launch',p=>order(p,'workspace').status==='withdrawn')
  assert.equal(launches.length,0)

  const requestDetails=record(turn(proposed,goal).id).locator('.lead-runs')
  await (await reveal(requestDetails)).locator('summary').click()
  await requestDetails.getByText(/输入 48 · 输出 12/u).waitFor()
  assert.equal(await requestDetails.locator('code').count(),2)
  assert.ok((await requestDetails.locator('code').allTextContents()).every(id=>id.startsWith('resp-')))
  const check=order(proposed,'check')
  await orderCommand(check.id,'approve')
  const limited=await until('rate limit on report',p=>p.lead.hold && p.coordination.turns.some(t=>t.error?.code==='rate_limited'))
  const failed=limited.coordination.turns.find(t=>t.origin==='reports')
  await command(record(failed.id),'retryTurn')
  await form.getByText(/成员不会重做任务/u).waitFor()
  await submit()
  await record(failed.id).getByText('已安排重新汇总').waitFor()
  assert.equal(reportCalls.length,1)
  await click('.conversation-notice [data-action=lead-resume]')
  const first=await until('single member result',p=>order(p,'check').status==='review' &&
    p.coordination.turns.some(t=>t.status==='completed' && t.events.some(e=>e.messageId===order(p,'check').messageId)))
  assert.equal(launches.length,1)
  assert.deepEqual(reportCalls[0],reportCalls[1])
  const delivered=order(first,'check')
  assert.equal(order(first,'stop').status,'suggested')
  const report=first.messages.find(m=>m.id==='report-'+delivered.messageId)
  assert.equal(report.text,original)
  assert.equal(await timeline.locator('.exchange-entry').count(),0)
  const trace=timeline.locator('.lead-trace[data-child="'+delivered.threadId+'"][data-entry="'+report.exchange.messageId+'"]')
  await (await reveal(trace.last())).click()
  const evidence=page.locator('#workers .timeline > [data-entry="'+report.exchange.messageId+'"]')
  await evidence.getByText(original,{exact:true}).waitFor()

  const replied=await showOrder(page,check.id)
  await replied.locator('[data-status=review]').waitFor()
  assert.equal(await replied.locator('[data-action=lead-review]').count(),0)
  assert.equal(delivered.verdict,null)
  await legacyDecision(delivered,'review','需补核新增三件。','return')
  await until('review was returned',p=>order(p,'check').status==='returned')
  await legacyDecision(delivered,'revise',update)
  await until('revision superseded the earlier result',p=>order(p,'check').status==='stale' && order(p,'check').currentVersion===2)
  await replied.locator('[data-status=stale]').waitFor()
  await orderCommand(check.id,'retry')
  await form.locator('[name=text]').fill('核对修订后的数量。')
  await submit()
  const retried=await until('new attempt delivered',p=>order(p,'check').status==='review' && order(p,'check').attempt===2)
  const proof=order(retried,'check')
  assert.deepEqual([proof.version,proof.threadId,proof.taskId],[2,delivered.threadId,delivered.taskId])
  assert.notEqual(proof.messageId,delivered.messageId)
  assert.equal(launches[1].sessionId,launches[0].sessionId)
  assert.equal(launches[1].resume,true)
  assert.ok(launches[1].text.includes(update))
  assert.equal(retried.messages.find(m=>m.id==='report-'+proof.messageId).text,revised)
  await legacyDecision(delivered,'review','失效的旧版回执。','accept',409)
  assert.equal(order(await state(),'check').verdict,null)
  await legacyDecision(proof,'review','已核对 12 + 3 = 15 件。','accept')
  await until('revision accepted',p=>order(p,'check').status==='accepted')

  const stoppable=order(proposed,'stop')
  await orderCommand(stoppable.id,'approve')
  await until('member running',p=>order(p,'stop').status==='running' && launches.length===3)
  await orderCommand(stoppable.id,'cancel')
  await page.getByRole('dialog',{name:'停止任务'}).waitFor()
  assert.equal(launches[2].signal.aborted,false)
  await submit()
  await until('member stop confirmed',p=>order(p,'stop').status==='cancelled')
  assert.equal(launches[2].signal.aborted,true)

  await send(hold)
  await until('main model running',p=>turn(p,hold)?.status==='running' && prompts.some(row=>row.text===hold))
  await send(withdrawn)
  await send(next)
  const queued=await until('two ordered prompts queued',p=>[withdrawn,next].every(text=>turn(p,text)?.status==='queued'))
  await command(record(turn(queued,withdrawn).id),'stop')
  await until('queued prompt withdrawn',p=>turn(p,withdrawn)?.status==='cancelled')
  await command(record(turn(queued,hold).id),'stop')
  const stopped=await until('active prompt stopped and the next one completed',p=>turn(p,hold)?.status==='cancelled' && turn(p,next)?.status==='completed')
  assert.ok(modelStopped)
  assert.ok(!prompts.some(row=>row.text===withdrawn))

  await send(authError)
  await until('account error paused the queue',p=>!p.lead.connected && p.lead.hold && turn(p,authError)?.status==='failed')
  await page.locator('.conversation-notice').filter({hasText:'请重新连接原账号'}).waitFor()
  for (const text of waiting) await send(text)
  await until('both offline prompts queued',p=>waiting.every(text=>turn(p,text)?.status==='queued'))
  await openSettings(page)
  await (await reveal(settings.locator('[data-account=refresh]'))).click()
  await settings.getByText('账号已授权',{exact:true}).waitFor()
  await settings.getByRole('button',{name:'关闭',exact:true}).click()
  await page.locator('.conversation-notice').filter({hasText:'队列已暂停'}).waitFor()
  const paused=await state()
  assert.equal(paused.lead.profileId,stopped.lead.profileId)
  assert.equal(accountChecks,2)
  assert.ok(waiting.every(text=>turn(paused,text)?.status==='queued'))
  await click('.conversation-notice [data-action=lead-resume]')
  const resumed=await until('authorized queue drained',p=>waiting.every(text=>turn(p,text)?.status==='completed'))
  assert.deepEqual(prompts.map(call=>call.text),[goal,hold,next,authError,...waiting])
  assert.equal(resumed.lead.conversation,stopped.lead.conversation)

  const oldLetter='仅在旧会话显示的本地成员来信。'
  const oldMailSelector='.exchange-entry[data-entry="'+(await mail(oldLetter)).messageId+'"]'
  const oldReportSelector='.exchange-entry[data-entry="report-'+proof.messageId+'"]'
  const oldMail=timeline.locator(oldMailSelector)
  const oldReport=timeline.locator(oldReportSelector)
  await history()
  await oldMail.waitFor()
  await oldReport.waitFor()
  await history()
  await oldMail.waitFor({state:'detached'})
  assert.equal(await oldReport.count(),0)
  await openSettings(page)
  await connect('sk-or-only-fixture-two')
  await saveAccount(2)
  await send(newContext)
  const switched=await until('new account opened a new main context',p=>turn(p,newContext)?.status==='completed')
  assert.notEqual(switched.lead.conversation,resumed.lead.conversation)
  assert.ok(!prompts.at(-1).input.some(item=>item.role==='user' && item.content===goal))
  const promptRows=page.locator('#timeline [data-entry^="user-"]')
  const entries=p=>p.coordination.turns.filter(row=>row.input).map(row=>'user-'+row.id)
  const visibleIds=()=>promptRows.evaluateAll(rows=>rows.map(row=>row.dataset.entry))
  await promptRows.first().waitFor()
  assert.deepEqual(await visibleIds(),['user-'+turn(switched,newContext).id])
  assert.equal(await oldMail.count(),0)
  assert.equal(await oldReport.count(),0)
  assert.ok(!JSON.stringify(prompts.at(-1).input).includes(oldLetter))
  const newMailSelector='.exchange-entry[data-entry="'+(await mail('仅在新会话显示的本地成员来信。')).messageId+'"]'
  const newMail=timeline.locator(newMailSelector)
  await history()
  await newMail.waitFor()
  assert.deepEqual(await visibleIds(),entries(switched))
  assert.ok(await oldMail.isVisible())
  assert.ok(await oldReport.isVisible())
  await history()
  await newMail.waitFor({state:'detached'})
  assert.equal(await timeline.locator('.exchange-entry').count(),0)
  await page.reload()
  await promptRows.first().waitFor()
  assert.deepEqual(await visibleIds(),['user-'+turn(switched,newContext).id])
  assert.equal(await timeline.locator('.exchange-entry').count(),0)
  await history()
  await newMail.waitFor()
  assert.ok(await oldMail.isVisible())
  assert.ok(await oldReport.isVisible())
  await history()
  await newMail.waitFor({state:'detached'})
  assert.equal(reportCalls.filter(event=>event.kind==='answered').length,3)
  assert.equal(new Set(reportCalls.filter(event=>event.kind==='answered').map(e=>e.eventId)).size,2)
  assert.ok(reportCalls.every(event=>event.kind!=='notice'))
  assert.equal(launches.length,3)

  // An authorized account loses the selected model, but not its identity.
  // Queued messages can move only on explicit approval. Saving never sends.
  catalogModel='example/replacement'
  await openSettings(page)
  await (await reveal(settings.locator('[data-account=refresh]'))).click()
  await until('vanished selection is distinct from sign-out',p=>p.lead.modelMissing && !p.lead.connected)
  await settings.getByRole('button',{name:'关闭',exact:true}).click()
  await page.locator('.conversation-notice').filter({hasText:'请重新选择模型或等级'}).waitFor()
  const whenMissing='仅在确认后交给替代模型。'
  await send(whenMissing)
  const pending=await until('input waits for explicit approval',p=>p.lead.queueChange?.users===1)
  await openSettings(page)
  await settings.locator('#lead-model').selectOption(catalogModel)
  if(await consent.isVisible()) await consent.check()
  assert.ok(await settings.locator('[type=submit]').isDisabled())
  await settings.locator('[name=carryQueue]').check()
  await settings.locator('[type=submit]').click()
  await settings.waitFor({state:'detached'})
  assert.equal(actionLog.at(-1).queueStamp,pending.lead.queueChange.stamp)
  await page.locator('.conversation-notice').filter({hasText:'队列已暂停'}).waitFor()
  assert.ok(!prompts.some(p=>p.text===whenMissing))
  await click('.conversation-notice [data-action=lead-resume]')
  const moved=await until('replacement handles pending prompt',p=>turn(p,whenMissing)?.status==='completed')
  assert.equal(moved.lead.conversation,pending.lead.conversation)
  assert.deepEqual(prompts.filter(p=>p.text===whenMissing).map(p=>p.model),[catalogModel])
  const started=launches.length
  await send(interrupted)
  const interruptedProject=await until('model failed after dispatch',p=>turn(p,interrupted)?.status==='failed')
  const source=turn(interruptedProject,interrupted)
  assert.equal(source.hasEffects,1)
  const saved=order(interruptedProject,'already-saved')
  assert.equal(saved.status,'suggested')
  await page.reload()
  await record(source.id).waitFor()
  assert.equal(await record(source.id).locator('[data-action=lead-retryTurn]').count(),0)
  await command(record(source.id),'reconcileTurn')
  await form.getByText(/不会重发原问题/u).waitFor()
  await submit()
  const reviewed=await until('read-only recovery',p=>p.coordination.turns.some(t=>t.retryOf===source.id && t.status==='completed'))
  assert.equal(reportCalls.at(-1).kind,'recovery')
  assert.equal(reportCalls.at(-1).effects[0].orderId,saved.id)
  assert.equal(order(reviewed,'already-saved').id,saved.id)
  assert.equal(reviewed.coordination.orders.length,interruptedProject.coordination.orders.length)
  assert.equal(launches.length,started)
  await record(source.id).getByText('已安排只读核对').waitFor()
  await orderCommand(saved.id,'cancel')
  await until('old suggestion discarded',p=>order(p,'already-saved').status==='withdrawn')
  assert.deepEqual(errors,[])
  assert.deepEqual(external,[])
  console.log('Lead edge UI passed with offline Chromium and synthetic members.')
} catch(error) {
  if (page) console.error(JSON.stringify({errors,screen:await page.locator('body').innerText().then(text=>text.slice(-1100)).catch(()=>null)}))
  throw error
} finally {
  await browser?.close()
  if (app?.server.listening) {
    const closed=once(app.server,'close')
    app.close()
    await closed
  }
  rmSync(home,{recursive:true,force:true})
}
