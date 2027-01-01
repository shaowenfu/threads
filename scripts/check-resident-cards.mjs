// Offline Chromium check for resident dispatch cards. All requests are intercepted.
import assert from 'node:assert/strict'
import {openDispatches} from './check-dispatch-panel.mjs'
import {readFile} from 'node:fs/promises'
import {after,before,test} from 'node:test'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const origin='http://localhost:43213'
const vendors={
  '/vendor/marked.js':new URL('marked.umd.js',import.meta.resolve('marked')),
  '/vendor/purify.js':new URL('purify.min.js',import.meta.resolve('dompurify')),
  '/vendor/highlight.js':new URL(import.meta.resolve('@highlightjs/cdn-assets/highlight.min.js')),
  '/vendor/katex.js':new URL('katex.min.js',import.meta.resolve('katex')),
}
let browser
before(async()=>{browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})})
after(()=>browser?.close())

const codex={id:'codex-member',title:'库存核对成员',provider:'codex-desktop',sessionId:'fixture-codex-11223344',sessionName:'合成 Codex 原会话'}
const gravity={id:'gravity-member',title:'账面复验成员',provider:'antigravity',sessionId:'fixture-gravity-22334455',sessionName:'合成 Antigravity 原会话'}
const at=Date.now()
function order(id,member,status='suggested',extra={}) {
  const waiting=['suggested','queued'].includes(status)
  return {id,key:id,turnId:'fixture-turn',conversation:'fixture',revision:1,priority:1,state:waiting?status:'sent',status,
    messageId:waiting?null:'message-'+id,threadId:waiting?null:member.id,
    delivery:waiting?null:status==='native-queued'?'queued':status==='review'?'answered':status,
    targetName:member.sessionName,targetSession:member.sessionId,
    dispatchText:'目标  '+id+'\n边界  两份合成样例\n<字面原文>\n最后一行必须显示。',
    job:{mode:'desktop',agent:member.provider,member:member.id,title:'任务 '+id,
      goal:'核对合成样例',scope:'仅样例',deliverable:'核对记录',acceptance:'写明差异',after:[]},...extra}
}
function briefTask(row,extra={}) {
  return {id:row.taskId,title:row.job.title,threadId:row.threadId,version:row.currentVersion??row.version,
    runVersion:row.version,messageId:row.messageId,attempt:row.attempt,status:row.status,updatedAt:at,...extra}
}

async function fixture(t,orders,{threads=[codex,gravity],proposals=[],messages=[],reportEvents=[],tasks=[]}={}) {
  const context=await browser.newContext({viewport:{width:1420,height:860},serviceWorkers:'block'})
  const page=await context.newPage()
  page.setDefaultTimeout(6000)
  const actions=[],errors=[],unexpected=[]
  t.after(async()=>{
    await context.close()
    assert.deepEqual(errors,[])
    assert.deepEqual(unexpected,[])
  })
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(()=>{
    const NativeEventSource=window.EventSource
    window.EventSource=class extends NativeEventSource {
      constructor(...args) {
        super(...args)
        window.refreshFixture=()=>this.onmessage?.(new MessageEvent('message',{data:'change'}))
      }
    }
  })
  const turns=[{id:'fixture-turn',seq:1,conversation:'fixture',origin:'user',input:'请准备合成库存核对。',
    output:'已列出待确认任务。',status:'completed',created:at,updated:at,model:'fixture/model',provider:'openrouter',events:[],traces:[]}]
  if(reportEvents.length) turns.push({...turns[0],id:'report-turn',seq:2,origin:'reports',input:null,
    output:'已汇总合成回报。',created:at+1,updated:at+1,events:reportEvents})
  const project={id:'project',name:'桌面派单合成样例',environment:'Fixture',path:'/synthetic',mode:'create',
    coordinator:{id:'owner',name:'Coordinator'},lead:{active:true,connected:true,version:1,conversation:'fixture',
      provider:'openrouter',model:'fixture/model',effort:'default',policy:'auto',maxParallel:2},
    threads:threads.map(thread=>({...thread,status:'open',sessionStatus:'idle',createdAt:at})),messages,
    brief:{seq:1,inbox:[],tasks},coordination:{orders,turns,proposals,noticeIds:[]}}
  const state={version:1,leadRevision:1,antigravityConnected:true,projects:[project]}
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if(url.origin!==origin) {
      unexpected.push(url.origin)
      return route.abort()
    }
    if(url.pathname==='/api/state') return route.fulfill({json:state})
    if(url.pathname==='/api/events') return route.fulfill({contentType:'text/event-stream',body:': fixture\n\n'})
    if(url.pathname==='/api/lead' && route.request().method()==='POST') {
      const action=route.request().postDataJSON()
      actions.push(action)
      const row=orders.find(o=>o.id===action.id)
      if(action.type==='approve') {
        for(const id of action.ids) {
          const approved=orders.find(o=>o.id===id)
          approved.state=approved.status='queued'
        }
      } else if(action.type==='cancel' || action.type==='resolve') {
        row.status=action.type==='cancel'?'withdrawn':'cancelled'
        if(row.messageId) row.delivery=row.status
        else row.state=row.status
      } else if(action.type==='retry') {
        orders.push(order(row.id+'-retry',codex,'suggested',{key:row.key,revision:row.revision+1,supplement:action.text}))
      } else if(action.type!=='review' && action.type!=='revise') unexpected.push(action.type)
      state.version++
      state.leadRevision++
      return route.fulfill({json:{id:'fixture-receipt'}})
    }
    if(vendors[url.pathname]) return route.fulfill({contentType:'text/javascript',body:await readFile(vendors[url.pathname])})
    const file=url.pathname==='/'?'index.html':url.pathname.slice(1)
    if(!/^[-a-z]+\.(?:js|css|html|svg)$/u.test(file)) {
      unexpected.push(url.pathname)
      return route.abort()
    }
    const type={js:'text/javascript',css:'text/css',html:'text/html; charset=utf-8',svg:'image/svg+xml'}[file.split('.').at(-1)]
    return route.fulfill({contentType:type,body:await readFile(new URL('../apps/web/src/'+file,import.meta.url))})
  })
  await page.goto(origin)
  await openDispatches(page)
  const card=id=>page.locator('#brief-orders [data-order="'+id+'"]')
  const dialog=page.getByRole('dialog')
  async function refresh() {
    state.version++
    state.leadRevision++
    await page.evaluate(()=>window.refreshFixture())
  }
  return {page,card,dialog,actions,project,refresh,submit:async name=>{
    await dialog.getByRole('button',{name,exact:true}).click()
    await dialog.waitFor({state:'hidden'})
    await openDispatches(page)
  }}
}

test('single and all-desktop approvals show the complete pinned dispatch before any request',async t=>{
  const a=order('first',codex), b=order('second',gravity), c=order('third',gravity)
  const {page,card,dialog,actions,submit}=await fixture(t,[a,b,c])
  const first=card(a.id)
  await first.getByText(/Codex Desktop · 原桌面会话/u).waitFor()
  await first.getByText(/合成 Codex 原会话 · 会话尾号 11223344/u).waitFor()
  assert.ok(!(await first.textContent()).includes(codex.sessionId))
  await first.getByRole('button',{name:'启动',exact:true}).click()
  await dialog.getByRole('heading',{name:'确认派发'}).waitFor()
  assert.equal(actions.length,0)
  const disclosure=await dialog.textContent()
  assert.ok(disclosure.includes('合成 Codex 原会话 · 会话尾号 11223344'))
  assert.ok(!disclosure.includes(codex.sessionId))
  for(const text of ['唤起指定的原会话','原账号额度','回复摘录将交给主模型','原客户端权限','无独立工作副本']) {
    assert.ok(disclosure.includes(text))
  }
  assert.equal(await dialog.locator('details[open] summary').textContent(),'完整派单正文')
  assert.match(await dialog.locator('.lead-dispatch-note').textContent(),/另附系统来源和关联标识/u)
  assert.deepEqual(await dialog.locator('details[open] .lead-original').allTextContents(),[a.dispatchText])
  await submit('确认派发')
  assert.deepEqual(actions.map(action=>action.ids),[[a.id]])

  await page.getByRole('button',{name:'全部启动',exact:true}).click()
  await dialog.getByText(/Antigravity Desktop/u).first().waitFor()
  assert.equal(actions.length,1)
  assert.equal(await dialog.getByText('合成 Antigravity 原会话 · 会话尾号 22334455',{exact:false}).count(),2)
  assert.ok(!(await dialog.textContent()).includes(gravity.sessionId))
  assert.deepEqual(await dialog.locator('details[open] .lead-original').allTextContents(),[b.dispatchText,c.dispatchText])
  assert.deepEqual(await dialog.locator('details[open] summary').allTextContents(),['完整派单正文','完整派单正文'])
  assert.equal(await dialog.locator('.lead-dispatch-note').count(),2)
  await submit('确认派发')
  assert.deepEqual(actions.map(action=>action.ids),[[a.id],[b.id,c.id]])
  await first.getByRole('button',{name:'进入成员对话 ↗',exact:true}).click()
  await page.locator('#workers .detail-head').getByRole('heading',{name:codex.title}).waitFor()
})

test('resident actions distinguish local withdrawal, native delivery, uncertainty and explicit review',async t=>{
  const suggested=order('suggested',codex), queued=order('waiting',codex,'queued')
  const scheduled=order('scheduled',codex,'scheduled'), sending=order('sending',gravity,'sending')
  const native=order('native',gravity,'native-queued'), running=order('running',codex,'running')
  const unknown=order('unknown',gravity,'stale',{delivery:'unknown',targetSession:'fixture-disconnected-session'})
  const review=order('review',codex,'review',{taskId:'review-task',version:1,currentVersion:1,replyId:'reply-original'})
  const failed=order('failed',codex,'failed')
  const revised={attempt:1,currentAttempt:1,version:1,currentVersion:2}
  const staleSent=order('stale-sent',codex,'stale',{...revised,delivery:'sending'})
  const staleAnswered=order('stale-answered',codex,'stale',{...revised,delivery:'answered'})
  const reply={id:review.replyId,threadId:codex.id,kind:'reply',provider:codex.provider,createdAt:at,text:'原会话合成证据。'}
  const proposals=[{id:'advice',turnId:native.turnId,orderId:native.id,action:'cancel',reason:'是否还可撤回？',status:'suggested'}]
  const {page,card,dialog,actions,submit}=await fixture(t,[suggested,queued,scheduled,sending,native,running,unknown,review,failed,staleSent,staleAnswered],
    {messages:[reply],proposals})
  await card(staleAnswered.id).getByRole('button',{name:'按 v2 重派'}).waitFor()
  assert.equal(await card(staleSent.id).locator('[data-action=lead-retry]').count(),0)
  for(const row of [sending,native,running]) {
    await card(row.id).getByText('请到原软件核对投递或执行状态。',{exact:true}).waitFor()
    assert.equal(await card(row.id).locator('[data-action=lead-cancel]').count(),0)
  }
  await card(native.id).getByText('原会话已排队',{exact:true}).waitFor()
  assert.equal(await page.locator('.lead-suggestion [data-action=lead-cancel]').count(),0)
  assert.equal(await page.locator('.lead-task').locator('[data-action=lead-archive],[data-action=lead-state],[data-action=lead-replace]').count(),0)
  for(const row of [suggested,queued]) {
    await card(row.id).getByRole('button',{name:'撤回',exact:true}).click()
    await card(row.id).getByText('已撤回',{exact:true}).waitFor()
    assert.equal(actions.at(-1).messageId,null)
  }
  await card(scheduled.id).getByRole('button',{name:'撤回',exact:true}).click()
  await dialog.getByRole('heading',{name:'撤回桌面派单'}).waitFor()
  assert.equal(actions.length,2)
  await submit('确认撤回')
  assert.deepEqual([actions.at(-1).type,actions.at(-1).id,actions.at(-1).messageId,actions.at(-1).confirm],
    ['cancel',scheduled.id,scheduled.messageId,true])

  await card(unknown.id).getByText('已过期',{exact:true}).waitFor()
  assert.equal(await card(unknown.id).locator('[data-action=thread]').count(),0)
  await card(unknown.id).getByRole('button',{name:'核对中断'}).click()
  await dialog.getByText(/只记录已人工核对/u).waitFor()
  await submit('确认核对')
  assert.deepEqual([actions.at(-1).type,actions.at(-1).messageId,actions.at(-1).confirm],['resolve',unknown.messageId,true])

  await card(review.id).getByRole('button',{name:'核验交付'}).click()
  await dialog.getByText('成员原始回报').click()
  await dialog.getByText(reply.text,{exact:true}).waitFor()
  await dialog.getByLabel('结论').selectOption('accept')
  await dialog.getByLabel('核对依据').fill('合成证据已核对。')
  await submit('记录结论')
  assert.deepEqual([actions.at(-1).type,actions.at(-1).messageId,actions.at(-1).verdict],['review',review.messageId,'accept'])
  await card(review.id).getByRole('button',{name:'修订要求'}).click()
  await dialog.getByLabel('完整新要求').fill('再核对合成样例的第二行。')
  await submit('保存版本')
  assert.deepEqual([actions.at(-1).type,actions.at(-1).taskVersion],['revise',1])

  await card(failed.id).getByRole('button',{name:'重试',exact:true}).click()
  await dialog.getByText(/生成一项待确认的桌面派单/u).waitFor()
  await submit('确认重试')
  assert.deepEqual([actions.at(-1).type,actions.at(-1).messageId,actions.at(-1).newMember],['retry',failed.messageId,false])
  await card(failed.id+'-retry').getByText('待确认',{exact:true}).waitFor()
  assert.equal(actions.some(action=>action.type==='approve'),false)
})

test('the card never substitutes another binding or approves an incomplete preview',async t=>{
  const moved=order('moved',codex), incomplete=order('incomplete',gravity,'suggested',{dispatchText:null})
  const replacement={...codex,title:'不同的 Codex 会话',sessionId:'fixture-codex-99887766'}
  const sameSessionOtherMember={...codex,id:'different-member'}
  const {page,card,actions}=await fixture(t,[moved,incomplete],{threads:[replacement,sameSessionOtherMember,gravity]})
  const stale=card(moved.id)
  await stale.getByText(/成员绑定已变更/u).waitFor()
  assert.equal(await stale.locator('[data-action=thread],[data-action=lead-approve]').count(),0)
  assert.ok(!(await stale.textContent()).includes(codex.sessionName))
  assert.ok(!(await stale.textContent()).includes(replacement.title))
  await card(incomplete.id).getByText('派单文字待核对，请刷新。',{exact:true}).waitFor()
  assert.equal(await card(incomplete.id).locator('[data-action=lead-approve]').count(),0)
  assert.equal(await page.getByRole('button',{name:'全部启动',exact:true}).count(),0)
  assert.deepEqual(actions,[])
})

test('desktop report evidence highlights the original reply even without a mirrored report',async t=>{
  const reused={...codex,title:'11 月盘点成员',sessionName:'11 月盘点原会话'}
  const november=order('november-evidence',reused,'review',{replyId:'november-reply'})
  const december=order('december-evidence',reused,'review',{replyId:'december-reply'})
  november.job.title='11 月库存核对'
  december.job.title='12 月库存核对'
  const rows=[november,december,
    order('gravity-evidence',gravity,'review',{replyId:'gravity-reply'})]
  const messages=rows.flatMap(row=>[
    {id:row.messageId,threadId:row.threadId,provider:row.job.agent,kind:'prompt',text:'这条是派单正文。',createdAt:at},
    {id:row.replyId,threadId:row.threadId,provider:row.job.agent,kind:'reply',text:'这条是原始回报。',createdAt:at+1},
  ])
  const reportEvents=rows.map(row=>({kind:'answered',eventId:'event-'+row.id,messageId:row.messageId,orderId:row.id,
    threadId:row.threadId,taskKey:row.key}))
  const {page,actions}=await fixture(t,rows,{threads:[reused,gravity],messages,reportEvents})
  const report=page.locator('#brief-orders [data-entry="turn-report-turn"]')
  const log=page.locator('#workers .timeline')
  for(const row of rows) {
    await openDispatches(page)
    const link=report.getByRole('button',{name:row.job.title+' ↗',exact:true})
    await link.locator('..').getByText(new RegExp(row.targetName,'u')).waitFor()
    assert.equal(await link.getAttribute('data-entry'),row.replyId)
    await link.click()
    await log.locator(`[data-entry="${row.replyId}"].highlight`).waitFor()
    assert.equal(await log.locator(`[data-entry="${row.messageId}"].highlight`).count(),0)
  }
  assert.deepEqual(actions,[])
})

test('review displays second-version requirements for desktop and CLI without showing first-version acceptance',async t=>{
  const claude={id:'fixture-cli',title:'CLI 验收成员',provider:'claude-cli',sessionId:'fixture-claude-33445566',
    model:'sonnet',effort:'medium',execution:'review',confirmed:true,lastDelivery:'answered'}
  const desktopText='第 2 版桌面派单要求\n<只核对最终库存。>'
  const cliText='第 2 版 CLI 派单要求\n核对出库记录。'
  const briefText='项目简报中的第 2 版验收要求。'
  const previous='第 1 版已过期验收要求。'
  const secondVersion={version:2,currentVersion:2}
  const desktop=order('desktop-v2',codex,'review',{...secondVersion,dispatchText:desktopText})
  const cli=order('cli-v2',claude,'review',{...secondVersion,dispatchText:null})
  const fromBrief=order('cli-brief-v2',claude,'review',{...secondVersion,dispatchText:null,taskId:'fixture-task'})
  const missing=order('cli-missing-v2',claude,'review',{...secondVersion,dispatchText:null})
  for(const row of [desktop,cli,fromBrief,missing]) row.job.acceptance=previous
  for(const row of [cli,fromBrief,missing]) row.job.mode='review'
  const messages=[{id:cli.messageId,threadId:claude.id,provider:claude.provider,kind:'prompt',text:cliText,createdAt:at}]
  const tasks=[briefTask(fromBrief,{title:'合成简报任务',requirement:briefText})]
  const {page,card,dialog,actions}=await fixture(t,[desktop,cli,fromBrief,missing],{threads:[codex,claude],messages,tasks})
  for(const [row,text] of [[desktop,desktopText],[cli,cliText],[fromBrief,briefText],
    [missing,'暂无本次派单的要求，请在项目简报核对。']]) {
    await openDispatches(page)
    await card(row.id).getByRole('button',{name:'核验交付'}).click()
    await dialog.getByText('本次派单要求 · 第 2 版',{exact:true}).waitFor()
    assert.equal(await dialog.locator('details[open] .lead-original').textContent(),text)
    assert.ok(!(await dialog.textContent()).includes(previous))
    await dialog.getByRole('button',{name:'关闭',exact:true}).click()
  }
  assert.deepEqual(actions,[])
})

test('dispatch details distinguish the current revised requirements and the original run',async t=>{
  const firstVersion='第 1 版原派单正文，仅核对 11 月。'
  const secondVersion='第 2 版当前要求，改为核对 12 月。'
  const previousAcceptance='已过期的初次验收条件。'
  const revision={version:1,currentVersion:2,attempt:1,currentAttempt:1,dispatchText:firstVersion}
  const awaiting=order('awaiting-v2',codex,'stale',{...revision,taskId:'awaiting',delivery:'answered',supplement:'第 1 版补充说明。'})
  const unmatched=order('missing-v2',gravity,'stale',{...revision,taskId:'missing',delivery:'answered'})
  const original=order('original-v1',codex,'stale',{...revision,taskId:'retried',delivery:'answered'})
  const rerun=order('dispatched-v2',codex,'accepted',{key:original.key,revision:2,taskId:original.taskId,
    version:2,currentVersion:2,attempt:2,currentAttempt:2,dispatchText:secondVersion})
  for(const row of [awaiting,unmatched,original,rerun]) row.job.acceptance=previousAcceptance
  const tasks=[briefTask(awaiting,{requirement:secondVersion,evidence:'仅第 1 版旧结果的依据。'}),
    briefTask(unmatched,{version:1,requirement:firstVersion}),briefTask(rerun,{requirement:secondVersion})]
  const {card,actions}=await fixture(t,[awaiting,unmatched,original,rerun],{tasks})
  for(const row of [awaiting,unmatched,original,rerun]) await card(row.id).getByText('派单详情',{exact:true}).click()

  const current=card(awaiting.id)
  await current.getByText('当前任务要求 · 第 2 版',{exact:true}).waitFor()
  assert.equal(await current.locator('.lead-task-requirements .lead-original').textContent(),secondVersion)
  await current.getByText('原派单补充说明',{exact:true}).waitFor()
  assert.equal(await current.getByText(firstVersion,{exact:true}).isVisible(),false)
  await current.getByText('原派单正文 · 第 1 版',{exact:true}).click()
  await current.getByText(firstVersion,{exact:true}).waitFor()
  assert.equal(await current.getByText('验收依据',{exact:true}).count(),0)

  const missing=card(unmatched.id).locator('.lead-task-requirements')
  await missing.getByText('当前任务要求 · 第 2 版',{exact:true}).waitFor()
  await missing.getByText('暂无当前版本的任务要求，请在项目简报核对。',{exact:true}).waitFor()
  assert.ok(!(await missing.textContent()).includes(firstVersion))
  const old=card(original.id).locator('.lead-task-requirements')
  await old.getByText('完整派单正文 · 第 1 版',{exact:true}).waitFor()
  await old.getByText(firstVersion,{exact:true}).waitFor()
  const currentRun=card(rerun.id).locator('.lead-task-requirements')
  await currentRun.getByText('完整派单正文 · 第 2 版',{exact:true}).waitFor()
  await currentRun.getByText(secondVersion,{exact:true}).waitFor()
  assert.ok(!(await currentRun.textContent()).includes(previousAcceptance))
  assert.deepEqual(actions,[])
})

test('accepted dispatch details show only the review note for the exact task version, delivery and attempt',async t=>{
  const makeRow=id=>order(id,codex,'accepted',{taskId:'task-'+id,version:2,currentVersion:2,attempt:3,currentAttempt:3})
  const current=makeRow('review-match')
  const sameIdOtherAttempt=makeRow('different-attempt')
  const sameIdOtherMessage=makeRow('different-message')
  const sameIdOtherVersion=makeRow('different-version')
  const sameIdOtherRun=makeRow('different-run-version')
  const anotherTask=makeRow('different-task')
  const variants=[[sameIdOtherAttempt,{attempt:4}],[sameIdOtherMessage,{messageId:'other-message'}],
    [sameIdOtherVersion,{version:3}],[sameIdOtherRun,{runVersion:1}],[anotherTask,{id:'other-task'}]]
  const evidence='已用 12 月原始账单逐项核对。\n<保留字面文字>。'
  const borrowed='来自其他运行的依据不得显示。'
  const tasks=[briefTask(current,{evidence}),...variants.map(([row,extras])=>briefTask(row,{evidence:borrowed,...extras}))]
  const {card,actions}=await fixture(t,[current,...variants.map(([row])=>row)],{tasks})
  const matching=card(current.id)
  await matching.getByText('派单详情',{exact:true}).click()
  const review=matching.locator('.lead-task-reference').filter({hasText:'验收依据'})
  assert.equal(await review.locator('.lead-original').isVisible(),false)
  await review.getByText('验收依据',{exact:true}).click()
  assert.equal(await review.locator('.lead-original').textContent(),evidence)
  for(const [row] of variants) {
    await card(row.id).getByText('派单详情',{exact:true}).click()
    assert.equal(await card(row.id).getByText('验收依据',{exact:true}).count(),0)
    assert.ok(!(await card(row.id).textContent()).includes(borrowed))
  }
  assert.deepEqual(actions,[])
})

test('detached and same-name rebound residents keep their historical verdicts and original evidence',async t=>{
  const accepted={verdict:'accepted',delivery:'answered',version:1,currentVersion:1,attempt:1,currentAttempt:1}
  const old=[order('old-codex',codex,'accepted',{...accepted,taskId:'old-codex-task',replyId:'old-codex-reply'}),
    order('old-gravity',gravity,'accepted',{...accepted,taskId:'old-gravity-task',replyId:'old-gravity-reply'})]
  const rows=[...old]
  const initialReplies=old.map(row=>({id:row.replyId,threadId:row.threadId,provider:row.job.agent,kind:'reply',
    text:'保留原始回报：'+row.id+'\n<保持字面原文>',createdAt:at}))
  const tasks=old.map(row=>briefTask(row,{evidence:'核对原回执：'+row.messageId}))
  const {card,actions,project,refresh}=await fixture(t,rows,{messages:initialReplies,tasks})
  for(const row of old) {
    await card(row.id).getByText('已验收',{exact:true}).waitFor()
    assert.equal(await card(row.id).locator('[data-status=accepted]').textContent(),'已验收')
    assert.equal(await card(row.id).locator('[data-verdict]').count(),0)
  }

  project.threads[0]={id:codex.id,title:codex.title,status:'open',createdAt:at}
  const rebound={...gravity,sessionId:'fixture-other-gravity-87654321'}
  project.threads[1].sessionId=rebound.sessionId
  const current=order('new-gravity',rebound,'review',{taskId:'new-gravity-task',replyId:'new-gravity-reply'})
  rows.push(current)
  project.messages.push({id:current.replyId,threadId:current.threadId,provider:rebound.provider,kind:'reply',
    text:'新会话的新回报，不属于旧派单。',createdAt:at+1})
  for(const row of old) Object.assign(row,{status:'stale',stale:1,confirmed:0})
  await refresh()

  for(const [i,row] of old.entries()) {
    const oldCard=card(row.id)
    await oldCard.getByText('历史验收通过 · 第 1 版',{exact:true}).waitFor()
    assert.equal(await oldCard.locator('[data-status=stale]').textContent(),'已过期')
    assert.equal((await oldCard.locator('[data-verdict=accepted]').textContent()).trim(),'历史验收通过 · 第 1 版')
    assert.equal(await oldCard.locator('[data-status=accepted],[data-action=thread],[data-action=lead-review]').count(),0)
    await oldCard.getByText('派单详情',{exact:true}).click()
    const report=oldCard.locator('.lead-task-reference').filter({hasText:'原始回报'})
    await report.getByText('原始回报 · 第 1 版',{exact:true}).click()
    assert.equal(await report.locator('.lead-original').textContent(),initialReplies[i].text)
    const review=oldCard.locator('.lead-task-reference').filter({hasText:'历史验收依据'})
    await review.getByText('历史验收依据 · 第 1 版',{exact:true}).click()
    assert.equal(await review.locator('.lead-original').textContent(),tasks[i].evidence)
    assert.ok(!(await oldCard.textContent()).includes('新会话的新回报'))
  }
  const currentCard=card(current.id)
  await currentCard.getByRole('button',{name:'核验交付'}).waitFor()
  assert.equal(await currentCard.locator('[data-status=accepted],[data-verdict]').count(),0)
  assert.deepEqual(actions,[])
})

test('revised requirements and inactive coordination distinguish the prior review from a current verdict',async t=>{
  const previous=order('before-revision',codex,'stale',{verdict:'accepted',delivery:'answered',stale:1,
    taskId:'versioned-task',version:1,currentVersion:2,attempt:1,currentAttempt:1,replyId:'version-one-reply'})
  const unchanged=order('same-version',gravity,'accepted',{verdict:'accepted',delivery:'answered',
    taskId:'completed-task',version:3,currentVersion:3,attempt:2,currentAttempt:2,replyId:'completed-reply'})
  const rows=[previous,unchanged]
  const oldEvidence='仅第 1 版的核对依据。'
  const tasks=[briefTask(previous,{requirement:'当前第 2 版的任务要求。',evidence:oldEvidence}),
    briefTask(unchanged,{evidence:'退出前的核对依据。'})]
  const messages=[{id:previous.replyId,threadId:previous.threadId,provider:codex.provider,kind:'reply',text:'原版回报。',createdAt:at},
    {id:unchanged.replyId,threadId:unchanged.threadId,provider:gravity.provider,kind:'reply',text:'退出前的原回报。',createdAt:at}]
  const {card,actions,project,refresh}=await fixture(t,rows,{messages,tasks})
  const revised=card(previous.id)
  await revised.getByText('历史验收通过 · 第 1 版',{exact:true}).waitFor()
  assert.equal(await revised.locator('[data-status=stale]').textContent(),'已过期')
  assert.equal(await revised.locator('[data-status=accepted],[data-action=lead-review]').count(),0)
  await revised.getByText('派单详情',{exact:true}).click()
  await revised.locator('.lead-task-requirements').getByText('当前第 2 版的任务要求。',{exact:true}).waitFor()
  const review=revised.locator('.lead-task-reference').filter({hasText:'历史验收依据'})
  await review.getByText('历史验收依据 · 第 1 版',{exact:true}).click()
  assert.equal(await review.locator('.lead-original').textContent(),oldEvidence)

  const current=order('current-version',codex,'review',{key:previous.key,revision:2,taskId:previous.taskId,
    version:2,currentVersion:2,attempt:2,currentAttempt:2})
  rows.push(current)
  tasks[0]=briefTask(current)
  await refresh()
  await card(current.id).getByRole('button',{name:'核验交付'}).waitFor()
  assert.equal(await card(current.id).locator('[data-status=accepted],[data-verdict]').count(),0)
  assert.equal(await revised.getByText('历史验收依据 · 第 1 版',{exact:true}).count(),0)
  await revised.getByText('原始回报 · 第 1 版',{exact:true}).click()
  await revised.getByText('原版回报。',{exact:true}).waitFor()

  project.lead.active=false
  project.mode='work'
  await refresh()
  const exited=card(unchanged.id)
  await exited.getByText('历史验收通过 · 第 3 版',{exact:true}).waitFor()
  assert.equal(await exited.locator('[data-status=historical]').textContent(),'历史记录')
  assert.equal((await exited.locator('[data-verdict=accepted]').textContent()).trim(),'历史验收通过 · 第 3 版')
  assert.equal(await exited.locator('[data-status=accepted],[data-action=lead-review]').count(),0)
  assert.deepEqual(actions,[])
})

test('a stale CLI order still supports resolving its own missing receipt and stopping a running job',async t=>{
  const member={id:'synthetic',title:'CLI 数据核对',provider:'claude-cli',sessionId:'synthetic-cli',
    model:'sonnet',effort:'medium',execution:'review',confirmed:true,lastDelivery:'unknown'}
  const running={...member,id:'synthetic-b',sessionId:'synthetic-cli-b',lastDelivery:'running'}
  const stale=(m,delivery)=>{
    const item=order('cli-'+delivery,m,'stale',{delivery,confirmed:true,dispatchText:null,stale:true,taskId:m.id,
      version:1,currentVersion:1,attempt:1,currentAttempt:1})
    item.job.mode='review'
    return item
  }
  const unknown=stale(member,'unknown'),inFlight=stale(running,'running')
  const {card,actions,submit}=await fixture(t,[unknown,inFlight],{threads:[member,running]})
  const box=card(unknown.id)
  await box.getByText('已过期',{exact:true}).waitFor()
  await box.getByText('回执待核对',{exact:true}).waitFor()
  assert.equal(await box.locator('[data-action=lead-retry],[data-action=lead-state]').count(),0)
  await box.getByRole('button',{name:'核对中断'}).click()
  await submit('确认')
  await card(inFlight.id).getByRole('button',{name:'停止',exact:true}).click()
  await submit('确认')
  assert.deepEqual(actions.map(({type,messageId,confirm})=>[type,messageId,confirm]),
    [['resolve',unknown.messageId,true],['cancel',inFlight.messageId,true]])
})
