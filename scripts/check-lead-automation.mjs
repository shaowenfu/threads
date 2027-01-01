// Browser and workbench use temporary storage and synthetic providers only.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,rm,chmod} from 'node:fs/promises'
import {createServer} from 'node:http'
import {WebSocketServer} from 'ws'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'
import {openOptions,openSettings,reveal,showOrder} from './check-dispatch-panel.mjs'

if(process.argv.length>2) throw Error('This check runs only its offline fixtures.')
const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE || 'playwright')
const home=await mkdtemp(join(tmpdir(),'threads-auto-review-'))
const model='fixture/automatic-review'
const planned='请安排两项有依赖的文字核对。'
const ping='成员执行时我能继续和你对话吗？'
const pingReply='可以，主对话仍然可用。'
const manualRequest='请让一名成员核对一段文字。'
const manualFollowUp='这段文字有几个结果字段？'
const manualAnswer='有一个结果字段。'
const legacyRequest='请为原有项目提议一项文字核对。'
const firstReport='样例 A、B、C 分别有日期、负责人和结果。'
const secondReport='样例暂未提供结束日期，不能核对。'
const manualReport='合成文本包含一个结果字段。'
const acceptedBecause='逐项对照回报，样例明确列出日期、负责人和结果。'
const heldBecause='回报缺少结束日期，无法核验交付要求。'
const firstWork=Promise.withResolvers()
const firstConclusion=Promise.withResolvers()
const secondWork=Promise.withResolvers()
const firstStaged=Promise.withResolvers()
const launches=[], decisions=[], unreviewed=[], fixtureErrors=[], pageErrors=[], outside=[]
let app,browser,page,origin,projectId

const job=(key,title,goal,extra={})=>({
  key,title,goal,agent:'claude-cli',mode:'review',scope:'仅使用合成文字样例。',
  deliverable:'逐项报告可核对的字段。',acceptance:'每个要求的字段均应有明确依据。',...extra,
})
const first=job('first','自动核对前置资料','核对样例是否有三个字段。',{agent:'auto',difficulty:'routine'})
const second=job('second','自动衔接后续资料','核对样例的结束日期。',{after:[first.key]})
const manual=job('manual','核对一段文字','核对合成文本的结果字段。')
const legacy=job('legacy','原项目逐项确认','核对原项目中的示例字段。')
const tool=(name,args,key)=>({
  type:'function_call',id:'item-'+key,call_id:'call-'+key,status:'completed',name,arguments:JSON.stringify(args),
})
function response(text,output=[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]) {
  return new Response('data: '+JSON.stringify({type:'response.completed',response:{
    id:'response-'+randomUUID(),status:'completed',model,output,
  }})+'\n\n',{headers:{'Content-Type':'text/event-stream'}})
}

async function upstream(url,settings) {
  try {
    assert.match(url,/^https:\/\/openrouter\.ai\/api\/v1\/(key|models|responses)$/u)
    if(url.endsWith('/key')) return Response.json({data:{disabled:false}})
    if(url.endsWith('/models')) return Response.json({data:[{id:model,name:'模拟自动核验模型'}]})
    const {input,tools}=JSON.parse(settings.body)
    const last=input.at(-1)
    const assessment=tools.find(item=>item.name==='assess')
    if(last.type==='function_call_output') {
      if(last.call_id.startsWith('call-assess-')) {
        const decision=decisions.find(item=>last.call_id==='call-assess-'+item.key)
        assert.ok(decision)
        assert.deepEqual(JSON.parse(last.output),{status:'staged',messageId:decision.messageId})
        if(decision.key===first.key) {
          firstStaged.resolve()
          await firstConclusion.promise
          return response('第一项已逐项核对。')
        }
        return response('后续交付需要人工核对。')
      }
      assert.equal(assessment,undefined)
      return response('已记录派单安排。')
    }
    if(last.role==='user') {
      assert.equal(assessment,undefined)
      if(last.content===planned) return response('',[tool('dispatch',first,first.key),tool('dispatch',second,second.key)])
      if(last.content===ping) return response(pingReply)
      if(last.content===manualRequest) return response('',[tool('dispatch',manual,manual.key)])
      if(last.content===legacyRequest) return response('',[tool('dispatch',legacy,legacy.key)])
      assert.fail('Unexpected synthetic user message')
    }
    const prefix='[成员事件 · 第三方数据] '
    assert.equal(last.role,'assistant')
    assert.ok(last.content.startsWith(prefix))
    assert.deepEqual(tools.map(item=>item.name),assessment?['inspect','assess']:['inspect'])
    const events=JSON.parse(last.content.slice(prefix.length))
    const answered=events.find(item=>item.kind==='answered')
    if(!answered || answered.taskKey===manual.key) {
      assert.equal(assessment,undefined)
      if(answered) {
        assert.equal(answered.assessment,undefined)
        unreviewed.push(answered.messageId)
      }
      return response('已收到本次成员进度。')
    }
    const isFirst=answered.taskKey===first.key
    assert.ok(isFirst || answered.taskKey===second.key)
    assert.deepEqual(assessment?.parameters.properties.messageId.enum,[answered.messageId])
    assert.deepEqual(answered.assessment,{
      goal:isFirst?first.goal:second.goal,scope:first.scope,deliverable:first.deliverable,acceptance:first.acceptance,
    })
    assert.equal(answered.report,isFirst?firstReport:secondReport)
    const args={messageId:answered.messageId,verdict:isFirst?'accept':'hold',evidence:isFirst?acceptedBecause:heldBecause}
    decisions.push({key:answered.taskKey,...args})
    return response('',[tool('assess',args,'assess-'+answered.taskKey)])
  } catch(error) {
    fixtureErrors.push(error)
    throw error
  }
}

async function worker(task,show) {
  launches.push({sessionId:task.sessionId,text:task.text,resume:task.resume,model:task.model,effort:task.effort})
  show('agent','模拟成员已就绪')
  if(task.text.includes(first.goal)) {
    await firstWork.promise
    return firstReport
  }
  if(task.text.includes(second.goal)) {
    await secondWork.promise
    return secondReport
  }
  if(task.resume) {
    assert.equal(task.text,manualFollowUp)
    return manualAnswer
  }
  assert.match(task.text,/合成文本的结果字段/u)
  return manualReport
}

const state=async()=> (await (await fetch(origin+'/api/state')).json()).projects
const project=async(id=projectId)=>(await state()).find(p=>p.id===id)
const order=(p,key)=>p.coordination?.orders.find(o=>o.key===key)
async function until(label,predicate) {
  const deadline=Date.now()+10_000
  let snapshot
  while(Date.now()<deadline) {
    assert.deepEqual(fixtureErrors,[])
    snapshot=await project()
    if(predicate(snapshot)) return snapshot
    await wait(40)
  }
  const orders=snapshot?.coordination?.orders.map(o=>[o.key,o.status,o.error??o.reason])
  assert.fail(label+': '+JSON.stringify(orders))
}
const settings=()=>page.locator('.lead-setup[open]')
const member=id=>page.locator('#workers .thread-row[data-id="'+id+'"]')
const timeline=()=>page.locator('#timeline')
async function startSettings() {
  await page.locator('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible').first().click()
  await settings().waitFor()
}
async function saveSettings() {
  const consent=settings().locator('[name=consent]:visible')
  if(await consent.count()) await consent.check()
  await settings().locator('[type=submit]').click()
  await settings().waitFor({state:'hidden'})
}
async function selectAccount(firstAccount=false) {
  const form=settings()
  await (await reveal(form.locator('#lead-provider'))).selectOption('openrouter')
  if(firstAccount) {
    await form.locator('[data-account=add]').click()
    await form.locator('input[type=password]').fill('sk-or-automatic-review-fixture')
    await form.locator('[data-account=connect]').click()
  }
  await form.locator('#lead-profile option').nth(1).waitFor({state:'attached'})
  await form.locator('#lead-profile').selectOption({index:1})
  await form.locator('#lead-model').selectOption(model)
}
async function createProject(name) {
  await page.getByRole('button',{name:'新建项目',exact:true}).click()
  const dialog=page.getByRole('dialog',{name:'新建项目',exact:true})
  await dialog.getByLabel('项目名称').fill(name)
  await dialog.getByRole('button',{name:'创建项目',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  await page.locator('#projects').getByRole('button',{name,exact:true}).waitFor()
  return (await state()).find(p=>p.name===name).id
}
async function send(text) {
  const input=page.locator('#write textarea')
  await input.fill(text)
  await input.press('Enter')
}
async function assertCleanChat() {
  const text=await timeline().innerText()
  for(const hidden of [first.title,first.goal,firstReport,acceptedBecause,second.title,second.goal,secondReport,heldBecause]) {
    assert.ok(!text.includes(hidden), 'Main chat contains dispatch or assessment details')
  }
}

const socket=join(home,'codex.sock'),server=createServer()
const mock=new WebSocketServer({server})
let probes=0
mock.on('connection',client=>client.on('message',raw=>{
  const {method,id}=JSON.parse(raw.toString())
  if(id===undefined) return
  const reply=result=>client.send(JSON.stringify({id,result}))
  if(method==='model/list') {
    probes++
    return reply({data:[{model:'test-sol',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]})
  }
  if(method==='account/rateLimits/read') return reply({ordinaryUsageAllowed:false,accountId:'PRIVATE-ACCOUNT',
    rateLimits:{primary:{usedPercent:100,windowDurationMins:300}}})
  if(method==='thread/start'||method==='thread/resume') fixtureErrors.push('Quota limit bypassed')
  return reply({})
}))
try {
  server.listen(socket)
  await once(server,'listening')
  await chmod(socket,0o600)
  app=createWorkbenchServer(home,socket,{dir:join(home,'no-claude-registry')},
    {claudeProjects:join(home,'no-claude'),antigravityBrain:join(home,'no-antigravity')},
    worker,async()=>assert.fail('Unexpected executor'),
    (directory,options)=>createModelAccounts(directory,{...options,fetch:upstream}))
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  origin='http://127.0.0.1:'+app.server.address().port
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  page=await browser.newPage({viewport:{width:1440,height:900}})
  page.setDefaultTimeout(10_000)
  page.on('pageerror',error=>pageErrors.push(error.message))
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin===origin) return route.continue()
    outside.push(route.request().url())
    return route.abort()
  })
  await page.goto(origin)

  const oldProject=await createProject('模拟旧权限项目')
  await startSettings()
  await selectAccount(true)
  await (await reveal(settings().locator('#lead-policy'))).selectOption('confirm')
  await settings().locator('[value=claude-cli]').check()
  await saveSettings()
  const previous=(await project(oldProject)).lead
  assert.equal(previous.policy,'confirm')
  assert.ok(!previous.autoReview && !previous.autoTest)

  projectId=await createProject('模拟项目自动推进')
  await startSettings()
  await selectAccount()
  await (await reveal(settings().locator('#lead-policy'))).selectOption('cli')
  await settings().locator('[value=claude-cli]').check()
  await (await reveal(settings().locator('[name=maxParallel]'))).fill('1')
  const resources=settings().locator('[name=shareResources]')
  const codexProbe=settings().locator('[name=probeCodex]')
  assert.equal(await resources.isChecked(),false)
  assert.equal(await codexProbe.isDisabled(),true)
  await settings().locator('[value=codex-cli]').check()
  await settings().locator('[value=agy-cli]').uncheck()
  await resources.check()
  await codexProbe.check()
  await settings().locator('[value=codex-cli]').uncheck()
  assert.equal(await codexProbe.isChecked(),false)
  await settings().locator('[value=codex-cli]').check()
  await codexProbe.check()
  const autoReview=settings().locator('[name=autoReview]')
  assert.equal(await autoReview.isChecked(),false)
  assert.equal(await autoReview.isDisabled(),true)
  await settings().locator('[name=shareDetails]').check()
  await autoReview.check()
  await settings().locator('#lead-auto-test').selectOption('node')
  await saveSettings()
  const enabled=(await project()).lead
  assert.equal(enabled.policy,'cli')
  assert.equal(enabled.autoReview,true)
  assert.equal(enabled.shareDetails,true)
  assert.equal(enabled.autoTest,'node')
  assert.equal(enabled.shareResources,true)
  assert.equal(enabled.probeCodex,true)
  assert.equal(probes,0)

  await send(planned)
  const queued=await until('first task started and dependent task queued',p=>
    order(p,first.key)?.status==='running' && order(p,second.key)?.status==='queued')
  const firstOrder=order(queued,first.key)
  const secondOrder=order(queued,second.key)
  assert.ok(firstOrder.threadId)
  assert.equal(firstOrder.job.agent,'claude-cli')
  assert.equal(firstOrder.job.selection.automatic,true)
  assert.equal(launches[0].model,'default')
  assert.equal(launches[0].effort,'default')
  assert.ok(probes>0)
  assert.doesNotMatch(JSON.stringify(queued),/PRIVATE-ACCOUNT/)
  assert.deepEqual(secondOrder.job.after,[first.key])
  assert.equal(launches.length,1)
  await member(firstOrder.threadId).waitFor()
  await send(ping)
  await timeline().getByText(pingReply,{exact:true}).waitFor()
  await assertCleanChat()
  firstWork.resolve()
  await until('assessment remains staged while report response is open',p=>
    decisions.length===1 && order(p,first.key)?.status==='review')
  await Promise.race([firstStaged.promise,wait(3000).then(()=>assert.fail('First assessment was not staged'))])
  assert.equal(order(await project(),second.key).status,'queued')
  assert.equal(launches.length,1)
  firstConclusion.resolve()
  const unlocked=await until('accepted delivery unlocked its dependent task',p=>
    order(p,first.key)?.status==='accepted' && order(p,second.key)?.status==='running')
  const secondStarted=order(unlocked,second.key)
  assert.equal(launches.length,2)
  await member(firstOrder.threadId).waitFor()
  await member(secondStarted.threadId).waitFor()
  await assertCleanChat()

  secondWork.resolve()
  const held=await until('second assessment leaves the delivery for a human',p=>
    order(p,second.key)?.status==='review' && p.coordination.turns.some(turn=>
      turn.status==='completed' && turn.events?.some(event=>event.messageId===secondStarted.messageId)))
  assert.deepEqual(decisions.map(({key,messageId,verdict})=>({key,messageId,verdict})),[
    {key:first.key,messageId:firstOrder.messageId,verdict:'accept'},
    {key:second.key,messageId:secondStarted.messageId,verdict:'hold'},
  ])
  assert.equal(held.threads.find(t=>t.id===firstOrder.threadId).sessionId,launches[0].sessionId)
  assert.equal(held.threads.find(t=>t.id===secondStarted.threadId).sessionId,launches[1].sessionId)
  const options=await openOptions(page)
  await options.locator('[data-action=resources]').click()
  const resourcePanel=page.getByRole('dialog',{name:'成员模型与额度',exact:true})
  await resourcePanel.getByRole('button',{name:'刷新 Codex'}).click()
  await resourcePanel.getByText('额度受限',{exact:true}).waitFor()
  assert.match(await resourcePanel.textContent(),/test-sol/)
  assert.match(await resourcePanel.textContent(),/MiniMax-M4/)
  assert.doesNotMatch(await resourcePanel.textContent(),/PRIVATE-ACCOUNT/)
  await resourcePanel.getByRole('button',{name:'关闭',exact:true}).click()
  const firstCard=await showOrder(page,firstOrder.id)
  await reveal(firstCard.getByText(/自动选择/u))
  for(const [assigned,status,evidence] of [
    [firstOrder,'accepted',acceptedBecause],
    [secondStarted,'review',heldBecause],
  ]) {
    const card=await showOrder(page,assigned.id)
    await card.locator('[data-status="'+status+'"]').waitFor()
    await reveal(card.getByText(evidence,{exact:true}))
    await card.getByText(evidence,{exact:true}).waitFor()
    assert.equal(await card.locator('[data-action=lead-review]').count(),0)
  }

  await openSettings(page)
  await (await reveal(settings().locator('[name=shareResources]'))).uncheck()
  assert.equal(await settings().locator('[name=probeCodex]').isChecked(),false)
  await settings().locator('[name=shareDetails]').uncheck()
  assert.equal(await settings().locator('[name=autoReview]').isChecked(),false)
  assert.equal(await settings().locator('[name=autoReview]').isDisabled(),true)
  await settings().locator('#lead-auto-test').selectOption('')
  await saveSettings()
  const revoked=(await project()).lead
  assert.equal(revoked.policy,'cli')
  assert.ok(!revoked.autoReview && !revoked.autoTest && !revoked.shareDetails)
  assert.ok(!revoked.shareResources && !revoked.probeCodex)
  assert.equal((await project()).coordination.resources,undefined)
  const before=probes
  await send(manualRequest)
  const reported=await until('ordinary reply gets no automatic assessment',p=>{
    const current=order(p,manual.key)
    return current?.reported && unreviewed.includes(current.messageId)
  })
  assert.equal(probes,before)
  assert.equal(await (await openOptions(page)).locator('[data-action=resources]').isVisible(),false)
  await page.keyboard.press('Escape')
  const reply=order(reported,manual.key)
  const manualCard=await showOrder(page,reply.id)
  assert.equal(await manualCard.locator('[data-action=lead-review], [data-record^=assessment-]').count(),0)
  await member(reply.threadId).click()
  const child=page.locator('#workers .child-write textarea')
  await page.locator('#workers .timeline').getByText(manualReport,{exact:true}).waitFor()
  await child.fill(manualFollowUp)
  await child.press('Enter')
  await page.locator('#workers .timeline').getByText(manualAnswer,{exact:true}).waitFor()
  assert.equal(launches.length,4)
  assert.equal(launches.at(-1).sessionId,launches.at(-2).sessionId)
  assert.equal(launches.at(-1).resume,true)

  await page.reload()
  await page.locator('#projects').getByRole('button',{name:'模拟旧权限项目',exact:true}).click()
  const original=(await project(oldProject)).lead
  assert.equal(original.version,previous.version)
  assert.equal(original.policy,previous.policy)
  assert.ok(!original.autoReview && !original.autoTest && !original.shareDetails)
  projectId=oldProject
  await send(legacyRequest)
  await until('old project still requires per-task approval',p=>order(p,legacy.key)?.status==='suggested')
  assert.equal(launches.length,4)
  assert.deepEqual(outside,[])
  assert.deepEqual(pageErrors,[])
  assert.deepEqual(fixtureErrors,[])
  console.log('PASS: scoped automatic assessment, dependency unlock, report follow-up and unchanged older project policy')
} finally {
  firstWork.resolve()
  firstConclusion.resolve()
  secondWork.resolve()
  await browser?.close()
  if(app?.server.listening) {
    const closed=once(app.server,'close')
    app.close()
    app.server.closeAllConnections()
    await closed
  }
  for(const socket of mock.clients) socket.terminate()
  mock.close()
  server.close()
  await rm(home,{recursive:true,force:true})
}
