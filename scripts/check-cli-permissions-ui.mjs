// Real browser and workbench with synthetic models and disposable storage.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdir,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'
import {openDispatches,closeDispatches} from './check-dispatch-panel.mjs'

if(process.argv.some(arg=>arg==='--live' || arg==='--live-members')) throw Error('This check uses only synthetic sessions.')
const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE || 'playwright')
const home=await mkdtemp(join(tmpdir(),'threads-cli-permissions-'))
const source=join(home,'example')
const model='fixture/cli-permissions'
const first='先建议核对合成订单。'
const follow='续接已恢复的成员。'
const pause='让成员核对一份可以停止的样例。'
const ping='你忙时我能继续使用主对话吗？'
const requestTest='申请运行示例项目测试。'
const finalReport='合成订单中的四个字段已逐项核对。'
const pingReply='可以，主对话仍然可用。'
const release=Promise.withResolvers()
const calls=[],launches=[],errors=[],outside=[]
let app,browser,page,origin,memberId

const spec=(key,title,goal,extra={})=>({
  key,title,goal,agent:'claude-cli',mode:'review',
  scope:'只处理合成样例。',deliverable:'一条核对结果。',acceptance:'说明核对内容。',...extra,
})
function completion(text,output=[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]) {
  return new Response('data: '+JSON.stringify({type:'response.completed',response:{
    id:'response-'+randomUUID(),status:'completed',model,output,
  }})+'\n\n',{headers:{'Content-Type':'text/event-stream'}})
}
async function upstream(url,settings) {
  assert.match(url,/^https:\/\/openrouter\.ai\/api\/v1\/(key|models|responses)$/u)
  if(url.endsWith('/key')) return Response.json({data:{disabled:false}})
  if(url.endsWith('/models')) return Response.json({data:[{id:model,name:'合成权限协调模型'}]})
  const request=JSON.parse(settings.body)
  const last=request.input.at(-1)
  calls.push(last)
  if(last.type==='function_call_output') return completion('已记录派单结果。')
  if(last.role==='assistant') {
    assert.deepEqual(request.tools.map(t=>t.name),['inspect'])
    return completion('已收到成员回报。')
  }
  if(last.content===ping) return completion(pingReply)
  const job=last.content===first ? spec('check','核对合成订单','核对合成订单的四个字段。',{requireApproval:true})
    : last.content===follow ? spec('follow','续接复核','在原会话复核已交付字段。',{member:memberId})
    : last.content===pause ? spec('stop','停止样例','保持这一轮运行，等待用户手动停止。')
    : last.content===requestTest ? spec('tests','项目测试需先确认','申请运行 node 测试。',{mode:'workspace',projectTest:'node'})
    : assert.fail('Unexpected model input')
  return completion('',[{type:'function_call',id:'item-'+job.key,call_id:'call-'+job.key,
    status:'completed',name:'dispatch',arguments:JSON.stringify(job)}])
}
async function worker(job,show,signal) {
  launches.push({session:job.sessionId,resume:job.resume,text:job.text})
  show('agent','模拟成员已确认身份')
  if(job.text.includes('四个字段')) {
    await release.promise
    return finalReport
  }
  if(job.text.includes('手动停止')) {
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    job.onStopped?.()
    throw Error('fixture stop confirmed')
  }
  assert.ok(job.resume)
  assert.match(job.text,/复核已交付字段/u)
  return '原会话已复核。'
}
async function project() {
  return (await (await fetch(origin+'/api/state')).json()).projects[0]
}
const order=(p,key)=>p.coordination?.orders.find(o=>o.key===key)
async function until(label,predicate) {
  const end=Date.now()+10000
  let p
  while(Date.now()<end) {
    p=await project()
    if(predicate(p)) return p
    await wait(50)
  }
  assert.fail(label+': '+JSON.stringify(p.coordination?.orders.map(o=>[o.key,o.status,o.error??o.reason])))
}
const card=id=>page.locator('#brief-orders .lead-task[data-order="'+id+'"]')
const section=()=>page.locator('#workers')
const member=id=>section().locator('.member-list-item').filter({has:page.locator('.thread-row[data-id="'+id+'"]')})
const action=id=>member(id).locator('[data-action=member-status]')
async function send(text) {
  const input=page.locator('#write textarea')
  await input.fill(text)
  await input.press('Enter')
}
async function submit(title,label) {
  const dialog=page.getByRole('dialog',{name:title,exact:true})
  await dialog.getByRole('button',{name:label,exact:true}).click()
  await dialog.waitFor({state:'hidden'})
}
async function assertCleanChat() {
  assert.equal(await page.locator('#timeline .lead-task, #timeline .lead-record, #timeline .exchange-entry').count(),0)
}

try {
  await mkdir(source)
  app=createWorkbenchServer(home,join(home,'no-codex.sock'),{dir:join(home,'no-claude-registry')},
    {claudeProjects:join(home,'no-claude'),antigravityBrain:join(home,'no-antigravity')},
    worker,async()=>assert.fail('unexpected executable'),
    (directory,options)=>createModelAccounts(directory,{...options,fetch:upstream}))
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  origin='http://127.0.0.1:'+app.server.address().port
  const edited=await fetch(origin+'/api/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({type:'editProject',requestId:randomUUID(),projectId:(await project()).id,path:source,name:'合成派单权限验证'})})
  assert.ok(edited.ok)
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  page=await browser.newPage({viewport:{width:1440,height:900}})
  page.setDefaultTimeout(10000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin===origin) return route.continue()
    outside.push(route.request().url())
    return route.abort()
  })
  await page.goto(origin)
  await page.locator('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible').first().click()
  const settings=page.locator('.lead-setup')
  await settings.locator('#lead-provider').selectOption('openrouter')
  await settings.locator('[data-account=add]').click()
  await settings.locator('input[type=password]').fill('sk-or-cli-permissions-fixture')
  await settings.locator('[data-account=connect]').click()
  await settings.getByText(/选择账号后可查看模型|账号已授权/u).waitFor()
  await settings.locator('#lead-profile').selectOption({index:1})
  await settings.locator('#lead-model').selectOption(model)
  await settings.locator('#lead-policy').selectOption('cli')
  await settings.locator('[value=claude-cli]').check()
  assert.equal(await settings.locator('[type=submit]').isDisabled(),true)
  await settings.getByText(/共享附件、未授权的项目测试和常驻成员派单仍需确认/u).waitFor()
  assert.equal(await settings.locator('[name=autoTest]').inputValue(),'')
  assert.equal(await settings.locator('[name=autoReview]').isChecked(),false)
  await settings.locator('[name=consent]').check()
  await settings.locator('[type=submit]').click()
  await settings.waitFor({state:'hidden'})
  assert.equal((await project()).lead.policy,'cli')
  await send(first)
  const suggested=order(await until('explicit confirmation',p=>order(p,'check')?.status==='suggested'),'check')
  assert.equal(launches.length,0)
  await assertCleanChat()
  await page.locator('main [data-action=dispatches]').first().click()
  await card(suggested.id).getByRole('button',{name:'启动',exact:true}).click()
  await closeDispatches(page)
  const running=order(await until('started',p=>order(p,'check')?.status==='running'),'check')
  memberId=running.threadId
  await member(memberId).getByText('执行中或有消息排队',{exact:true}).waitFor()
  assert.equal(await action(memberId).isDisabled(),true)
  await send(ping)
  await page.locator('#timeline').getByText(pingReply,{exact:true}).waitFor()
  assert.equal(order(await project(),'check').status,'running')
  release.resolve()
  await until('reviewable',p=>order(p,'check')?.status==='review')
  await member(memberId).getByText('请先处理未完成任务或验收交付',{exact:true}).waitFor()
  assert.equal(await action(memberId).isDisabled(),true)
  await assertCleanChat()
  await section().getByRole('button',{name:'派单详情',exact:true}).click()
  await card(running.id).getByRole('button',{name:'核验交付',exact:true}).click()
  const review=page.getByRole('dialog',{name:'核验交付',exact:true})
  await review.locator('[name=verdict]').selectOption('accept')
  await review.locator('[name=text]').fill('已人工核对四个字段。')
  await submit('核验交付','记录结论')
  const accepted=await until('accepted',p=>order(p,'check')?.status==='accepted')
  const sessionId=accepted.threads.find(t=>t.id===memberId).sessionId
  await member(memberId).locator('.thread-row').click()
  await section().locator('.detail-head .cli-choice').waitFor()
  await section().locator('.member-controls [data-action=member-status]').click()
  await submit('归档子会话','归档')
  await until('archived',p=>p.threads.find(t=>t.id===memberId)?.status==='done')
  await section().getByRole('button',{name:/^已归档/u}).click()
  await action(memberId).click()
  await submit('恢复子会话','恢复')
  const reopened=await until('restored',p=>p.threads.find(t=>t.id===memberId)?.status==='open')
  assert.equal(reopened.threads.find(t=>t.id===memberId).sessionId,sessionId)
  assert.equal(launches.length,1)
  await send(follow)
  const same=order(await until('automatic follow-up',p=>order(p,'follow')?.status==='review'),'follow')
  assert.equal(same.threadId,memberId)
  assert.deepEqual(launches.map(({session,resume})=>({session,resume})),
    [{session:sessionId,resume:false},{session:sessionId,resume:true}])
  await openDispatches(page)
  await card(same.id).getByRole('button',{name:'设置状态',exact:true}).click()
  const stateDialog=page.getByRole('dialog',{name:'成员状态',exact:true})
  await stateDialog.locator('[name=state]').selectOption('blocked')
  await stateDialog.locator('[name=reason]').fill('缺少合成输入。')
  await submit('成员状态','保存')
  await section().locator('[data-action=filter][data-id=all]').click()
  await member(memberId).getByText('受阻',{exact:true}).waitFor()
  await member(memberId).locator('.member-status-reason').getByText('缺少合成输入。',{exact:true}).waitFor()
  assert.equal(await action(memberId).isDisabled(),true)
  await send(pause)
  const stopping=order(await until('stoppable task',p=>order(p,'stop')?.status==='running'),'stop')
  await openDispatches(page)
  await card(stopping.id).getByRole('button',{name:'停止',exact:true}).click()
  await submit('停止任务','确认')
  await until('confirmed stop',p=>order(p,'stop')?.status==='cancelled')
  await send(requestTest)
  const guarded=order(await until('test remains gated',p=>order(p,'tests')?.status==='suggested'),'tests')
  assert.equal(launches.length,3)
  await openDispatches(page)
  await card(guarded.id).getByRole('button',{name:'启动',exact:true}).click()
  await page.getByRole('dialog',{name:'确认派发',exact:true}).getByText(/项目回放.*node --test/u).waitFor()
  await page.keyboard.press('Escape')
  await assertCleanChat()
  assert.deepEqual(calls.filter(item=>item.role==='user').map(item=>item.content),[first,ping,follow,pause,requestTest])
  assert.deepEqual(outside,[])
  assert.deepEqual(errors,[])
  console.log('PASS: compact chat, dispatch approval, live chat during work, manual acceptance and stop, archive and restore, same-session reuse and separate test permission')
} finally {
  release.resolve()
  await browser?.close()
  if(app?.server.listening) {
    const closed=once(app.server,'close')
    app.close()
    await closed
  }
  await rm(home,{recursive:true,force:true})
}
