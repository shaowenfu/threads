// Offline browser verification. Every provider call uses a synthetic response.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdir,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'
import {closeDispatches,openDispatches} from './check-dispatch-panel.mjs'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE || 'playwright')
const home=await mkdtemp(join(tmpdir(),'threads-member-browser-'))
const source=join(home,'fixture')
const model='fixture/member-conversation'
const title='核对库存格式'
const goal='请派成员核对合成库存。'
const question='【待回复】合成订单以哪一种格式输出？'
const privateChat='这是一条独立的私聊。'
const answer='请用合成甲格式。'
const progress='**成员公开进度**\n\n'+'明细📦'.repeat(4200)+'\n\n进度末尾。'
const final='## 核对完成\n\n已按所选格式整理。\n\n```text\n'+'合成明细📦\n'.repeat(19000)+
  '<img src=x onerror=alert(1)>\n```\n\n交付正文末尾。'
const launch=[],upstream=[],outside=[],errors=[]
const release=Promise.withResolvers()
const assignment={key:'stock',title,agent:'claude-cli',mode:'review',goal:'核对合成库存。',
  scope:'仅使用合成数据。',deliverable:'给出格式和验证结果。',acceptance:'完成后等待人工验收。'}

function response(text,output=[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]) {
  return new Response('data: '+JSON.stringify({type:'response.completed',response:{
    id:'response-'+randomUUID(),status:'completed',model,output,
  }})+'\n\n',{headers:{'Content-Type':'text/event-stream'}})
}
async function fakeUpstream(url,options) {
  assert.match(url,/^https:\/\/openrouter\.ai\/api\/v1\/(key|models|responses)$/u)
  if(url.endsWith('/key')) return Response.json({data:{disabled:false}})
  if(url.endsWith('/models')) return Response.json({data:[{id:model,name:'离线库存协调模型'}]})
  upstream.push(options.body)
  const last=JSON.parse(options.body).input.at(-1)
  if(last.role==='user' && last.content===goal) {
    return response('',[{type:'function_call',id:'item-stock',call_id:'call-stock',name:'dispatch',
      status:'completed',arguments:JSON.stringify(assignment)}])
  }
  return response('已核对任务状态。')
}
async function worker(job,show) {
  launch.push({session:job.sessionId,text:job.text,resume:job.resume})
  show('agent','已确认模拟成员会话。')
  if(!job.resume) {
    show('commentary',progress,'public',true,true)
    show('tool','检查样例')
    await release.promise
    show('commentary',question,'question',true,true)
    return question
  }
  if(job.text===privateChat) return '私聊回答正文。'
  assert.equal(job.text,answer)
  assert.match(job.memberInstructions,/选定问题/u)
  show('commentary','对照格式示例。','continuation',true,true)
  show('commentary',final,'final',true,true)
  show('tool','完成格式核对')
  return final
}

let app,browser,page,origin,projectId
async function start(port=0) {
  app=createWorkbenchServer(home,join(home,'fake-codex.sock'),{dir:join(home,'no-registry')},
    {claudeProjects:join(home,'no-claude'),antigravityBrain:join(home,'no-antigravity')},
    worker,async()=>assert.fail('unexpected provider'),
    (directory,options)=>createModelAccounts(directory,{...options,fetch:fakeUpstream}))
  app.server.listen(port,'127.0.0.1')
  await once(app.server,'listening')
  origin='http://127.0.0.1:'+app.server.address().port
}
async function stop() {
  const closed=once(app.server,'close')
  app.close()
  app.server.closeAllConnections()
  await closed
  app=undefined
}
async function now() {
  return (await (await fetch(origin+'/api/state')).json()).projects[0]
}
const findOrder=p=>p.coordination?.orders.find(o=>o.key==='stock')
async function until(label,predicate) {
  const end=Date.now()+10000
  let state
  while(Date.now()<end) {
    state=await now()
    if(predicate(state)) return state
    await wait(60)
  }
  assert.fail(label+': '+findOrder(state)?.status)
}
const right=()=>page.locator('#workers')
const main=()=>page.locator('#write textarea')
const settings=()=>page.locator('.lead-setup')
const taskCard=id=>page.locator('#brief-orders .lead-task[data-order="'+id+'"]')
const memberEntry=id=>right().locator('[data-entry="'+id+'"]')
async function showMember(threadId,entryId) {
  const row=right().locator('.thread-row[data-id="'+threadId+'"]:visible')
  const entry=memberEntry(entryId)
  await row.or(entry).first().waitFor()
  if(await row.isVisible()) await row.click()
  await entry.waitFor()
}

try {
  await mkdir(source)
  await start()
  projectId=(await now()).id
  const edited=await fetch(origin+'/api/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({type:'editProject',requestId:randomUUID(),projectId,path:source,name:'合成成员对话'})})
  assert.ok(edited.ok)
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM,args:['--no-sandbox']})
  page=await browser.newPage({viewport:{width:1460,height:900},permissions:['clipboard-read','clipboard-write']})
  page.setDefaultTimeout(10000)
  page.on('pageerror',error=>errors.push(error.message))
  page.on('dialog',dialog=>{errors.push('unexpected browser dialog');void dialog.dismiss()})
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin===origin) return route.continue()
    outside.push(route.request().url())
    return route.abort()
  })
  await page.goto(origin)
  await page.locator('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible').first().click()
  await settings().locator('#lead-provider').selectOption('openrouter')
  await settings().locator('[data-account=add]').click()
  await settings().locator('input[type=password]').fill('sk-or-fixture-member-only')
  await settings().locator('[data-account=connect]').click()
  await settings().getByText(/选择账号后可查看模型|账号已授权/u).waitFor()
  await settings().locator('#lead-profile').selectOption({index:1})
  await settings().locator('#lead-model').selectOption(model)
  await settings().locator('#lead-policy').selectOption('confirm')
  await settings().locator('[value=claude-cli]').check()
  await settings().locator('[name=consent]').check()
  await settings().locator('[type=submit]').click()
  await settings().waitFor({state:'detached'})
  await main().fill(goal)
  await main().press('Enter')
  const suggested=findOrder(await until('suggested',p=>findOrder(p)?.status==='suggested'))
  assert.equal(await page.locator('#timeline .lead-task').count(),0)
  await openDispatches(page)
  await taskCard(suggested.id).locator('[data-action=lead-approve]').click()
  await closeDispatches(page)
  const running=findOrder(await until('running',p=>findOrder(p)?.status==='running'))
  await right().locator('.thread-row[data-id="'+running.threadId+'"]').click()
  const dispatch=memberEntry(running.messageId)
  const folded=dispatch.locator('.exchange-toggle')
  assert.equal(await folded.getAttribute('aria-expanded'),'false')
  await folded.click()
  await dispatch.getByText(/核对合成库存/u).waitFor()
  await folded.click()
  await right().getByText('成员公开进度',{exact:true}).waitFor()
  await right().getByText(/进度末尾/u).waitFor()
  release.resolve()
  let waiting=await until('waiting for user',p=>findOrder(p)?.status==='waiting_user')
  const questionId=waiting.messages.find(m=>m.questionOpen)?.id
  assert.ok(questionId)
  await memberEntry(questionId).getByText(question).waitFor()
  await openDispatches(page)
  assert.equal(await taskCard(running.id).getByText('等你回复').count(),1)
  await closeDispatches(page)
  assert.ok(!JSON.stringify(waiting.brief).includes(question))
  assert.ok(!JSON.stringify(waiting.coordination).includes(question))
  await page.reload()
  await showMember(running.threadId,questionId)
  await memberEntry(questionId).getByText(question).waitFor()
  const child=right().locator('.child-write textarea')
  await child.fill(privateChat)
  await child.press('Enter')
  await right().getByText('私聊回答正文。',{exact:true}).waitFor()
  waiting=await now()
  assert.equal(findOrder(waiting).status,'waiting_user')
  assert.equal(waiting.messages.find(m=>m.id===questionId)?.questionOpen,true)
  await memberEntry(questionId).getByRole('button',{name:'回复此问题'}).click()
  const replyDialog=page.getByRole('dialog',{name:'回复成员问题'})
  await replyDialog.getByRole('textbox').fill(answer)
  await replyDialog.getByRole('button',{name:'发送回复',exact:true}).click()
  const delivered=await until('reviewable',p=>findOrder(p)?.status==='review' &&
    p.coordination.turns.some(t=>t.status==='completed' && t.events.some(e=>e.kind==='answered')))
  const finalId=delivered.messages.find(m=>m.originRunId===running.messageId)?.id
  assert.ok(finalId)
  const full=memberEntry(finalId)
  await full.getByText('交付正文末尾。',{exact:true}).waitFor()
  assert.equal(await right().getByText('交付正文末尾。',{exact:true}).count(),1)
  assert.match(await full.locator('pre code').textContent(),/<img src=x onerror=alert\(1\)>/u)
  assert.equal(await full.locator('img').count(),0)
  await full.getByRole('button',{name:'复制原文'}).click()
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),final)
  assert.deepEqual(launch.map(l=>[l.session,l.resume]),[[launch[0].session,false],[launch[0].session,true],[launch[0].session,true]])
  assert.equal(findOrder(delivered).messageId,running.messageId)
  assert.equal(delivered.brief.tasks.length,1)
  assert.equal(delivered.coordination.turns.flatMap(t=>t.events).filter(e=>e.kind==='waiting_user').length,1)
  assert.equal(delivered.coordination.turns.flatMap(t=>t.events).filter(e=>e.kind==='answered').length,1)
  for(const text of [question,privateChat,answer,'私聊回答正文。','交付正文末尾。'])
    assert.ok(!upstream.some(raw=>raw.includes(text)),'a private exchange reached the coordinator')
  const port=app.server.address().port
  await page.goto('about:blank')
  await stop()
  await start(port)
  await page.goto(origin)
  await showMember(running.threadId,finalId)
  await memberEntry(finalId).getByText('交付正文末尾。',{exact:true}).waitFor()
  assert.equal(findOrder(await now()).status,'review')
  assert.deepEqual(outside,[])
  assert.deepEqual(errors,[])
  console.log('PASS: task, full live progress, explicit private reply, original-session continuation, single delivery, clipboard and restart')
} finally {
  release.resolve()
  await browser?.close()
  if(app) await stop()
  await rm(home,{recursive:true,force:true})
}
