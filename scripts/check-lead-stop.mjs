// The Coordinator is always synthetic. Only --live-members starts one Claude Code turn.
import assert from 'node:assert/strict'
import {openDispatches} from './check-dispatch-panel.mjs'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdir,mkdtemp,readdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {parseArgs} from 'node:util'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'
import {runClaude} from '../packages/adapters/src/claude-cli.ts'

const {values}=parseArgs({options:{'live-members':{type:'boolean'}}})
const live=values['live-members']===true
const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const root=await mkdtemp(join(tmpdir(),'threads-lead-stop-'))
const home=join(root,'workbench')
const projectPath=join(root,'fixture')
const model='fixture/stop'
const key='sk-or-fixture-stop-only'
const goal='请安排一名成员独立核对一组无敏感数据的算术样例。'
const resumed='服务已恢复。请确认已停止的任务没有重新执行。'
const lateAnswer='Synthetic late success must never be recorded.'
const lateProgress='Synthetic progress after cancellation must be ignored.'
const spec={key:'review',title:'合成算术核对',agent:'claude-cli',mode:'review',
  goal:'分别计算以下整数乘积，每项写出简短验算步骤：37×19、42×33、51×27、64×18、72×29、83×36、94×22、57×34、68×47、79×53、86×44、97×21。',
  scope:'仅用文字计算这个合成示例，不调用工具，不读写文件或访问外部资料。',
  deliverable:'逐行给出算式与验算结果。',acceptance:'单位统一，算式可独立复核。'}
const calls=[],reports=[],userPrompts=[],errors=[],external=[]
let app,browser,page,origin

const complete=(text,output)=>new Response('data: '+JSON.stringify({type:'response.completed',
  response:{id:'response-'+randomUUID(),status:'completed',model,output:output??
    [{type:'message',role:'assistant',content:[{type:'output_text',text}]}]}})+'\n\n',
{headers:{'Content-Type':'text/event-stream'}})
async function upstream(url,{body}) {
  assert.match(url,/^https:\/\/openrouter\.ai\/api\/v1\/(key|models|responses)$/u)
  if(url.endsWith('/key')) return Response.json({data:{disabled:false}})
  if(url.endsWith('/models')) return Response.json({data:[{id:model,name:'离线停止演练模型'}]})
  const request=JSON.parse(body)
  assert.ok(!body.includes(lateAnswer) && !body.includes(lateProgress))
  const last=request.input.at(-1)
  if(last.type==='function_call_output') {
    assert.equal(last.call_id,'dispatch-once')
    assert.equal(JSON.parse(last.output).status,'suggested')
    return complete('已建议一名成员进行核对，等待人工启动。')
  }
  if(last.role==='assistant') {
    assert.deepEqual(request.tools.map(tool=>tool.name),['inspect'])
    const events=JSON.parse(last.content.slice(last.content.indexOf('[',1)))
    reports.push(...events)
    return complete('已收到本次执行状态，请核对停止回执。')
  }
  assert.equal(last.role,'user')
  userPrompts.push(last.content)
  if(last.content===goal) return complete('',[{type:'function_call',id:'dispatch-item',
    call_id:'dispatch-once',name:'dispatch',status:'completed',arguments:JSON.stringify(spec)}])
  assert.equal(last.content,resumed)
  return complete('已核对停止记录。原任务不会自动重发。')
}

async function worker(task,progress,signal) {
  assert.equal(task.path,projectPath)
  assert.notEqual(task.execution,'workspace')
  const call={sessionId:task.sessionId,resume:task.resume,started:performance.now(),signal}
  calls.push(call)
  const observe=(kind,text)=>{
    if(kind==='agent' && (text==='Claude Code 已接收任务'||text==='已恢复原会话')) call.readyAt=performance.now()
    progress(kind,text)
  }
  const confirmStop=()=>{
    call.confirmedAt=performance.now()
    task.onStopped()
  }
  signal.addEventListener('abort',()=>{call.abortedAt=performance.now()},{once:true})
  try {
    if(live) return await runClaude({...task,onStopped:confirmStop},observe,signal)
    const gate=Promise.withResolvers()
    call.release=gate.resolve
    observe('agent',task.resume?'已恢复原会话':'Claude Code 已接收任务')
    await gate.promise
    // A stopped provider can return late output. The first fixture confirms
    // termination; the resumed fixture deliberately provides no such proof.
    if(!task.resume && signal.aborted) confirmStop()
    observe('commentary',lateProgress)
    task.onUsage({model:'late-usage-canary',output:11})
    return lateAnswer
  } finally {
    call.finishedAt=performance.now()
  }
}

async function start() {
  app=createWorkbenchServer(home,join(home,'unused-codex.sock'),{dir:join(home,'registry')},
    {claudeProjects:join(home,'unused-claude'),antigravityBrain:join(home,'unused-agy')},
    worker,async()=>{throw Error('Only one approved Claude member is permitted.')},
    (directory,options)=>createModelAccounts(directory,{...options,fetch:upstream}))
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  origin='http://127.0.0.1:'+app.server.address().port
}

async function openPage() {
  page=await browser.newPage({viewport:{width:1450,height:900}})
  page.setDefaultTimeout(live?25000:8000)
  page.on('pageerror',error=>errors.push(error.message))
  page.on('response',response=>{if(response.status()>=400) errors.push(new URL(response.url()).pathname+' '+response.status())})
  await page.route('**/*',route=>{
    const url=new URL(route.request().url())
    if(url.origin===origin) return route.continue()
    external.push(url.origin)
    return route.abort()
  })
  await page.goto(origin)
}

async function closeServer() {
  if(!app?.server.listening) return
  const closed=once(app.server,'close')
  app.close()
  await closed
  app=undefined
}

const state=async()=> (await (await fetch(origin+'/api/state')).json()).projects[0]
const order=p=>p.coordination?.orders.findLast(row=>row.key===spec.key)
const eventRows=p=>p.coordination.turns.flatMap(t=>t.events)
const card=id=>page.locator('#brief-orders .lead-task[data-order="'+id+'"]')
const settings=()=>page.locator('.lead-setup')
const click=selector=>page.locator(selector).first().click()
const main=()=>page.getByRole('textbox',{name:'Coordinator 消息'})
async function until(label,condition) {
  const deadline=performance.now()+(live?50000:8000)
  let p
  do {
    p=await state()
    if(condition(p)) return p
    const current=order(p)
    const fault=p.coordination?.turns.find(t=>t.error)
    if(fault || (current && ['failed','review','accepted'].includes(current.status))) break
    await wait(20)
  } while(performance.now()<deadline)
  assert.fail(label+': '+JSON.stringify({order:order(p)?.status,reason:order(p)?.reason??order(p)?.error,
    memberStarted:calls.map(call=>call.readyAt!==undefined),turnErrors:p.coordination?.turns.flatMap(t=>t.error?[t.error.code]:[])}))
}
async function connectAccount() {
  await settings().locator('#lead-provider').selectOption('openrouter')
  await settings().locator('[data-account=add]').click()
  await settings().locator('input[type=password]').fill(key)
  await settings().locator('[data-account=connect]').click()
  await settings().getByText(/选择账号后可查看模型|账号已授权/u).waitFor()
}
async function send(text) {
  await main().fill(text)
  await page.getByRole('button',{name:'发送给 Coordinator',exact:true}).click()
}
async function stopMember(id) {
  await openDispatches(page)
  await card(id).locator('[data-action=lead-cancel]').click()
  const confirmation=page.getByRole('dialog',{name:'停止任务'})
  await confirmation.waitFor()
  assert.equal(calls.at(-1).signal.aborted,false)
  await confirmation.getByRole('button',{name:'确认',exact:true}).click()
  await confirmation.waitFor({state:'hidden'})
}
function assertNoLateWrites(p) {
  assert.ok(!p.messages.some(m=>m.kind==='reply' && m.threadId))
  for(const marker of [lateAnswer,lateProgress,'late-usage-canary']) {
    assert.ok(!JSON.stringify(p.messages).includes(marker))
    assert.ok(!JSON.stringify(p.threads).includes(marker))
  }
  const ids=eventRows(p).map(event=>event.eventId)
  assert.equal(new Set(ids).size,ids.length)
  assert.ok(eventRows(p).every(event=>event.kind!=='answered'))
}

try {
  await mkdir(home,{mode:0o700})
  await mkdir(projectPath,{mode:0o700})
  await start()
  const initial=await state()
  const edited=await fetch(origin+'/api/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({type:'editProject',requestId:randomUUID(),projectId:initial.id,path:projectPath,name:'合成停止验证'})})
  assert.ok(edited.ok)
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  await openPage()
  await click('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible')
  await connectAccount()
  await settings().locator('#lead-profile').selectOption({index:1})
  await settings().locator('#lead-model').selectOption(model)
  await settings().locator('#lead-policy').selectOption('confirm')
  await settings().locator('[name=maxParallel]').fill('1')
  await settings().locator('[value=claude-cli]').check()
  await settings().locator('[name=consent]').check()
  await settings().locator('[type=submit]').click()
  await settings().waitFor({state:'detached'})
  await send(goal)
  const suggested=await until('single proposal',p=>order(p)?.status==='suggested')
  const firstId=order(suggested).id
  assert.equal(calls.length,0)
  await openDispatches(page)
  await card(firstId).locator('[data-action=lead-approve]').click()
  const running=await until('initial member was confirmed running',p=>order(p)?.status==='running' &&
    order(p).confirmed && calls[0]?.readyAt!==undefined)
  const initialOrder=order(running)
  await stopMember(firstId)
  if(!live) {
    const intermediate=await until('pending stop was tracked',p=>order(p)?.status==='cancelling' && calls[0].signal.aborted)
    assertNoLateWrites(intermediate)
    await openDispatches(page)
    await card(firstId).getByText('停止中',{exact:true}).waitFor()
    calls[0].release()
  }
  const stopped=await until('confirmed stop and exactly one report',p=>order(p)?.status==='cancelled' &&
    p.coordination.turns.some(t=>t.status==='completed' && t.events.some(e=>e.messageId===initialOrder.messageId)))
  const first=order(stopped)
  assert.equal(first.messageId,initialOrder.messageId)
  assert.equal(first.threadId,initialOrder.threadId)
  assert.ok(calls[0].abortedAt>=calls[0].readyAt)
  assert.ok(calls[0].confirmedAt>=calls[0].abortedAt)
  assert.ok(calls[0].finishedAt>=calls[0].confirmedAt)
  assert.deepEqual(eventRows(stopped).map(e=>e.kind),['cancelled'])
  assert.deepEqual(reports.map(e=>e.kind),['cancelled'])
  assertNoLateWrites(stopped)
  await openDispatches(page)
  await card(first.id).getByText('已取消',{exact:true}).waitFor()
  await page.locator('#workers .thread-row .brief-status').filter({hasText:'任务 · 已取消'}).waitFor()
  await page.locator('#brief-orders .exchange-status').filter({hasText:'已取消'}).first().waitFor()
  if(live && process.env.THREADS_UI_SCREENSHOTS) await page.screenshot({path:join(process.env.THREADS_UI_SCREENSHOTS,'stop-live-confirmed.png')})
  await page.reload()
  await openDispatches(page)
  await card(first.id).getByText('已取消',{exact:true}).waitFor()

  await page.close()
  await closeServer()
  await start()
  await openPage()
  const restored=await state()
  assert.equal(restored.lead.connected,false)
  assert.equal(order(restored).messageId,first.messageId)
  assert.equal(order(restored).status,'cancelled')
  assert.equal(restored.threads.find(t=>t.id===first.threadId).sessionId,calls[0].sessionId)
  assert.deepEqual(eventRows(restored),eventRows(stopped))
  assertNoLateWrites(restored)
  await click('[data-action=lead-setup]')
  await connectAccount()
  await settings().getByRole('button',{name:'关闭',exact:true}).click()
  await send(resumed)
  await until('Coordinator reconnected without resending',p=>p.coordination.turns.some(t=>t.input===resumed && t.status==='completed'))
  assert.equal(calls.length,1)
  assert.deepEqual(reports.map(e=>e.kind),['cancelled'])

  if(!live) {
    // Explicitly retry on the original member, then simulate an unconfirmed
    // stop. Recovery requires the user to confirm the interruption.
    await openDispatches(page)
    await card(first.id).locator('[data-action=lead-retry]').click()
    const retry=page.getByRole('dialog',{name:'重新派发'})
    await retry.locator('[name=text]').fill('请从头复核同一组算术，不改变任务范围。')
    await retry.getByRole('button',{name:'确认重试',exact:true}).click()
    await retry.waitFor({state:'hidden'})
    const next=await until('same session manually retried',p=>order(p)?.attempt===2 && order(p)?.status==='running' &&
      calls[1]?.readyAt!==undefined)
    assert.equal(calls[1].sessionId,calls[0].sessionId)
    assert.equal(calls[1].resume,true)
    assert.equal(order(next).threadId,first.threadId)
    const second=order(next)
    await stopMember(second.id)
    await until('resumed member received the stop request',p=>order(p)?.status==='cancelling' && calls[1].signal.aborted)
    calls[1].release()
    await until('stop without native acknowledgment requires review',p=>order(p)?.status==='unknown' &&
      p.coordination.turns.some(t=>t.status==='completed' && t.events.some(e=>e.messageId===second.messageId && e.kind==='unknown')))
    assert.equal(calls[1].confirmedAt,undefined)
    await page.reload()
    await openDispatches(page)
    await card(second.id).getByText('待核对',{exact:true}).waitFor()
    await card(second.id).locator('[data-action=lead-resolve]').click()
    const resolve=page.getByRole('dialog',{name:'核对中断'})
    await resolve.getByRole('button',{name:'确认',exact:true}).click()
    await resolve.waitFor({state:'hidden'})
    const resolved=await until('manual resolution recorded once',p=>order(p)?.status==='cancelled' &&
      p.coordination.turns.some(t=>t.status==='completed' && t.events.some(e=>e.messageId===second.messageId && e.kind==='cancelled')))
    assert.deepEqual(eventRows(resolved).map(e=>e.kind),['cancelled','unknown','cancelled'])
    assert.deepEqual(reports.map(e=>e.kind),['cancelled','unknown','cancelled'])
    assert.equal(calls.length,2)
    assertNoLateWrites(resolved)
  }
  assert.deepEqual(await readdir(projectPath),[])
  assert.deepEqual(userPrompts,[goal,resumed])
  assert.deepEqual(errors,[])
  assert.deepEqual(external,[])
  console.log(JSON.stringify({liveMembers:live,memberLaunches:calls.length,
    initBeforeStop:true,stopConfirmed:true,noLateWrites:true,recovered:true,
    reports:reports.map(e=>e.kind),...(live?{}:{unconfirmedStopResolved:true})}))
} catch(error) {
  if(page && !page.isClosed()) console.error(JSON.stringify({errors,
    screen:await page.locator('body').innerText().then(text=>text.slice(-850)).catch(()=>null)}))
  throw error
} finally {
  await browser?.close()
  await closeServer()
  for(const call of calls) call.release?.()
  await rm(root,{recursive:true,force:true})
}
