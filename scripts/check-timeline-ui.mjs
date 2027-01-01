// Optional offline Chromium check. All workbench requests are handled by fixtures.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const playwright = process.env.THREADS_UI_PLAYWRIGHT_MODULE || 'playwright'
const {chromium} = await import(playwright)
const origin = 'http://localhost:43172'
const vendors = {
  '/vendor/marked.js':new URL('marked.umd.js',import.meta.resolve('marked')),
  '/vendor/purify.js':new URL('purify.min.js',import.meta.resolve('dompurify')),
  '/vendor/highlight.js':new URL(import.meta.resolve('@highlightjs/cdn-assets/highlight.min.js')),
  '/vendor/katex.js':new URL('katex.min.js',import.meta.resolve('katex')),
}
const browser = await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
try {
  const context = await browser.newContext({viewport:{width:1280,height:800},permissions:['clipboard-read','clipboard-write']})
  const page = await context.newPage()
  const errors = []
  const actions = []
  page.on('pageerror',error=>errors.push(error.message))
  page.on('dialog',dialog=>dialog.dismiss())
  await page.addInitScript(()=>{
    const NativeEventSource = window.EventSource
    window.EventSource = class extends NativeEventSource {
      constructor(...args) {
        super(...args)
        window.fixtureRefresh = () => this.onmessage?.(new MessageEvent('message',{data:'changed'}))
      }
    }
  })

  const timestamp = Date.now()
  const entry = (id,text,fields={})=>({id,text,kind:'message',createdAt:timestamp,...fields})
  const exchange = (kind,messageId,fields={})=>({
    // Force a genuine overflow even with narrower fallback fonts on Linux CI.
    kind,from:'Coordinator',to:'Codex · Monthly inventory verification, reconciliation and independent review 成员',
    threadId:'worker',messageId,runId:'child-assignment',
    taskId:'task',version:1,attempt:2,status:'running',...fields,
  })
  const note = '【成员交流 · 提问】\n这仍是用户正文，不是内信。\n**说明：**纯文本'
  const answer = [
    '**已核对**', '', '- 原文必须保留。', '- 结论可以复制。', '',
    '**净入库：**312 + 126 = **438 件**', '**期末账面：**886', '**说明：**中文紧接', '',
    '`**代码：**原样`', '\\*\\*转义：**原样', '',
    '```text', '**围栏：**原样', '```', '',
    '[**链接：**原样](https://example.test/)', '[无效链接](javascript:alert%281%29)',
    '<img src=x onerror=alert(1)>', '', '公式 $x^2+y^2$ 与文本。',
  ].join('\n')
  const mirror = entry('center-report',answer,{kind:'report',provider:'codex-cli',reportStatus:'answered',
    exchange:exchange('report','child-answer',{from:'合成库存十一月入库、出库与期末账面独立核对成员',to:'Coordinator',status:'answered'})})
  const notice = entry('center-notice','请核对示例范围。',{kind:'prompt',sender:'antigravity',delivery:'waiting',
    exchange:exchange('notice','center-notice',{from:'Antigravity 成员',to:'Coordinator',threadId:'desktop',runId:'center-notice',status:'waiting'})})
  const noticeReply = entry('center-notice-reply','已收到核对请求。',{kind:'reply',
    exchange:exchange('response','center-notice-reply',{from:'Coordinator',to:'Antigravity 成员',threadId:'desktop',runId:'center-notice',status:'answered'})})
  const nativeActivity = id=>({id:'activity-'+id,kind:'activity',text:'执行过程',createdAt:timestamp,
    activity:{status:'running',startedAt:timestamp,steps:[{kind:'tool',text:'检查来源'}]}})
  const history = (prefix,threadId)=>Array.from({length:26},(_,index)=>
    entry(prefix+'-'+index,`历史第 ${index} 项\n在后台事件到来时应保留读取位置。\n继续核对示例上下文。`,{threadId}))
  const project = {
    id:'project',name:'示例项目',environment:'Fixture',path:'/fixture',
    coordinator:{id:'lead',name:'Coordinator',managed:true},
    threads:[
      {id:'worker',title:'托管成员',status:'open',provider:'codex-cli',model:'default',effort:'default',
        lastDelivery:'running',lifecycle:'working',createdAt:timestamp},
      {id:'desktop',title:'接入成员',status:'open',provider:'antigravity',sessionId:'desktop-native',
        sessionName:'Antigravity 成员',createdAt:timestamp},
    ],
    brief:{seq:1,inbox:[],tasks:[{id:'task',title:'验收任务',owner:'Codex 成员',threadId:'worker',version:1,
      attempt:1,runVersion:1,messageId:'child-assignment',status:'review',updatedAt:timestamp}]},
    messages:[
      ...history('center'),
      entry('spoof',note),
      mirror,notice,noticeReply,
      {...nativeActivity('center-notice'),exchange:notice.exchange},
      ...history('worker','worker'),
      entry('child-assignment','读取说明后开展验收。',{kind:'prompt',threadId:'worker',sender:'coordinator',
        provider:'codex-cli',delivery:'running',exchange:exchange('assignment','child-assignment')}),
      {...nativeActivity('child-assignment'),threadId:'worker',exchange:exchange('assignment','child-assignment')},
      entry('child-answer',answer,{kind:'reply',threadId:'worker',provider:'codex-cli',exchange:mirror.exchange}),
      entry('child-failed','另一个派发待复核。',{kind:'prompt',threadId:'worker',sender:'coordinator',
        provider:'codex-cli',delivery:'failed',error:'模拟交付失败详情。',
        exchange:exchange('assignment','child-failed',{runId:'child-failed',status:'failed'})}),
      ...history('desktop','desktop'),
      entry('desktop-user','这是用户直接发给接入成员的消息。',{kind:'prompt',threadId:'desktop',provider:'antigravity',delivery:'answered'}),
    ],
  }
  const state = {version:1,antigravityConnected:true,projects:[project]}
  await page.route('**/*',async route=>{
    const url = new URL(route.request().url())
    if (url.origin!==origin) return route.abort()
    if (url.pathname==='/api/state') return route.fulfill({json:state})
    if (url.pathname==='/api/events') return route.fulfill({contentType:'text/event-stream',body:': fixture\n\n'})
    if (url.pathname==='/api/codex-capabilities') return route.fulfill({json:{models:[],available:true,windows:[]}})
    if (url.pathname==='/api/action' || url.pathname==='/api/send') {
      const action = route.request().postDataJSON()
      actions.push(action)
      if (action.type==='cancelCoordinator') {
        assert.equal(action.messageId,notice.id)
        notice.delivery = notice.exchange.status = 'cancelled'
      } else if (action.type==='cliSettings') {
        const thread = project.threads.find(thread=>thread.id===action.threadId)
        assert.ok(thread)
        Object.assign(thread,{model:action.model,effort:action.effort})
      } else if (action.type==='sendCoordinator') {
        project.messages.push(entry('web-send',action.text,{kind:'prompt',delivery:'answered'}))
      } else throw Error('Unexpected browser action: ' + action.type)
      state.version++
      return route.fulfill({json:{id:'fixture-receipt'}})
    }
    const vendor = vendors[url.pathname]
    if (vendor) return route.fulfill({contentType:'text/javascript',body:await readFile(vendor)})
    const asset = url.pathname==='/' ? '/index.html' : url.pathname
    if (!/^\/[a-z-]+\.(?:html|js|css|svg)$/.test(asset)) return route.abort()
    const contentType = asset.endsWith('.js')?'text/javascript':asset.endsWith('.css')?'text/css':
      asset.endsWith('.svg')?'image/svg+xml':'text/html'
    return route.fulfill({contentType,body:await readFile(new URL('../apps/web/src'+asset,import.meta.url))})
  })

  const center = page.locator('#timeline')
  const workers = page.locator('#workers')
  const child = workers.locator('.timeline')
  const row = (log,id)=>log.locator(`:scope > [data-entry="${id}"]`)
  const bottom = log=>log.locator('..').getByRole('button',{name:'回到底部'})
  const show = async (log,id)=>{
    await row(log,id).evaluate(item=>{
      const viewport=item.parentElement
      viewport.scrollTop += item.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    })
    await bottom(log).waitFor()
  }
  const offset = (log,id)=>row(log,id).evaluate(item=>item.getBoundingClientRect().top-item.parentElement.getBoundingClientRect().top)
  const distance = log=>log.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight)
  const refresh = async ()=>{
    state.version++
    await page.evaluate(()=>window.fixtureRefresh())
  }

  await page.goto(origin)
  const spoof = row(center,'spoof')
  await spoof.waitFor()
  assert.equal(await spoof.locator('.exchange-toggle').count(),0)
  assert.equal(await spoof.locator('.message-plain').textContent(),note)
  const centerReport = row(center,'center-report')
  assert.equal(await centerReport.locator('.exchange-body').isVisible(),false)
  assert.equal(await row(center,'activity-center-notice').locator('details').getAttribute('open'),null)

  await centerReport.locator('.exchange-toggle').click()
  await centerReport.getByText('已核对',{exact:true}).waitFor()
  const rich = centerReport.locator('.rich-message')
  assert.deepEqual(await rich.locator('strong').allTextContents(),['已核对','净入库：','438 件','期末账面：','说明：'])
  assert.equal(await rich.locator('p > code').textContent(),'**代码：**原样')
  assert.equal((await rich.locator('pre > code').textContent()).trimEnd(),'**围栏：**原样')
  const richText = await rich.textContent()
  assert.ok(richText.includes('**转义：**原样'))
  assert.ok(richText.includes('<img src=x onerror=alert(1)>'))
  assert.equal(await rich.locator('math msup').count(),2)
  assert.equal(await rich.locator('[onerror], a[href^="javascript:"]').count(),0)
  assert.equal(await rich.locator('img').count(),0)
  assert.deepEqual(await rich.locator('a').allTextContents(),['**链接：**原样'])
  assert.equal(await rich.locator('a').getAttribute('href'),'https://example.test/')
  await centerReport.getByText('第 2 次派发',{exact:true}).waitFor()
  await centerReport.getByRole('button',{name:'复制原文'}).click()
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),answer)
  await centerReport.getByRole('button',{name:'查看任务与交付'}).click()
  await page.getByRole('dialog').getByText('验收任务',{exact:true}).waitFor()
  await page.getByRole('dialog').getByRole('button',{name:'关闭',exact:true}).click()
  await centerReport.getByRole('button',{name:'在子会话中定位'}).click()
  await row(child,'child-answer').filter({visible:true}).waitFor()
  await child.locator(':scope > [data-entry="child-answer"].highlight').waitFor()
  // The worker's answer is public in its own conversation. Only the
  // Coordinator assignment stays collapsed there.
  assert.equal(await row(child,'child-answer').locator('.exchange-toggle').count(),0)
  assert.equal(await row(child,'child-answer').getByText('已核对',{exact:true}).isVisible(),true)
  const summary = row(child,'child-assignment').locator('.exchange-toggle')
  assert.equal(await summary.getAttribute('aria-expanded'),'false')
  assert.ok(await summary.locator('.exchange-status').textContent())
  assert.deepEqual(await summary.evaluate(toggle => {
    const direction = toggle.querySelector('.truncate')
    const status = toggle.querySelector('.exchange-status')
    return {truncatedTitle:direction.scrollWidth>direction.clientWidth,
      fullStatus:status.scrollWidth<=status.clientWidth}
  }),{truncatedTitle:true,fullStatus:true})
  assert.equal(await row(child,'activity-child-assignment').locator('details').getAttribute('open'),'')
  const failed = row(child,'child-failed')
  await failed.getByText('发送或执行失败',{exact:true}).waitFor()
  assert.equal(await failed.getByText('模拟交付失败详情。',{exact:true}).isVisible(),false)
  await failed.locator('.exchange-toggle').click()
  await failed.getByText('模拟交付失败详情。',{exact:true}).waitFor()
  await row(child,'child-assignment').locator('.exchange-toggle').click()

  await show(center,'center-7')
  await show(child,'worker-7')
  const centerOffset = await offset(center,'center-7')
  const childOffset = await offset(child,'worker-7')
  const composer = page.locator('#write textarea')
  await composer.fill('还在整理的中栏草稿')
  await page.evaluate(()=>{window.oldChildTimeline=document.querySelector('#workers .timeline')})
  project.threads[0].lastDelivery = 'answered'
  project.threads[0].lifecycle = 'idle'
  project.messages.find(message=>message.id==='child-assignment').cancelling = true
  project.messages.unshift(entry('late-import','回补的早期消息。'),entry('late-child-import','回补的成员消息。',{threadId:'worker'}))
  project.messages.push(entry('live-center','中栏新到记录。'),entry('live-child','成员新到记录。',{threadId:'worker'}))
  await refresh()
  await row(child,'live-child').waitFor({state:'attached'})
  assert.equal(await child.evaluate(el=>el===window.oldChildTimeline),true)
  assert.ok(Math.abs(await offset(center,'center-7')-centerOffset)<2)
  assert.ok(Math.abs(await offset(child,'worker-7')-childOffset)<2)
  assert.equal(await composer.inputValue(),'还在整理的中栏草稿')
  assert.equal(await composer.evaluate(el=>document.activeElement===el),true)
  assert.equal(await row(child,'child-assignment').locator('.exchange-toggle').getAttribute('aria-expanded'),'true')
  await row(child,'child-assignment').getByText('停止中',{exact:true}).waitFor()
  assert.equal(await centerReport.locator('.exchange-toggle').getAttribute('aria-expanded'),'true')

  await composer.press('Enter')
  await row(center,'web-send').waitFor({state:'attached'})
  assert.ok(Math.abs(await offset(center,'center-7')-centerOffset)<2)

  await workers.getByRole('button',{name:'默认模型 · 默认等级'}).click()
  await page.getByRole('dialog').getByLabel('模型',{exact:true}).fill('gpt-fixture')
  await page.getByRole('dialog').getByRole('button',{name:'保存',exact:true}).click()
  await workers.getByRole('button',{name:/gpt-fixture/}).waitFor()
  assert.ok(Math.abs(await offset(child,'worker-7')-childOffset)<2)

  await page.reload()
  await row(child,'worker-7').waitFor()
  assert.ok(Math.abs(await offset(child,'worker-7')-childOffset)<2)
  assert.equal(await row(child,'child-assignment').locator('.exchange-toggle').getAttribute('aria-expanded'),'true')
  assert.equal(await centerReport.locator('.exchange-toggle').getAttribute('aria-expanded'),'true')

  await bottom(center).click()
  await bottom(child).click()
  assert.ok(await distance(center)<=3)
  assert.ok(await distance(child)<=3)
  project.messages.push(entry('last-center','追随中栏。'),entry('last-child','追随成员。',{threadId:'worker'}))
  await refresh()
  await row(center,'last-center').waitFor()
  await row(child,'last-child').waitFor()
  assert.ok(await distance(center)<=3)
  assert.ok(await distance(child)<=3)

  await row(center,'center-notice').getByRole('button',{name:'在子会话中定位'}).click()
  const projectedNotice = row(child,'center-notice')
  await projectedNotice.waitFor()
  await child.locator(':scope > [data-entry="center-notice"].highlight').waitFor()
  assert.equal(await projectedNotice.getByRole('button',{name:'撤回',exact:true}).count(),0)
  const projectedResponse = row(child,'center-notice-reply')
  assert.equal(await projectedResponse.locator('.exchange-body').isVisible(),false)
  await projectedResponse.getByRole('button',{name:'在中栏定位原文'}).click()
  await center.locator(':scope > [data-entry="center-notice-reply"].highlight').waitFor()
  await projectedResponse.waitFor()
  await row(center,'center-notice').getByRole('button',{name:'撤回',exact:true}).click()
  await projectedNotice.getByText('已撤回',{exact:true}).waitFor()
  assert.equal(actions.at(-1).messageId,notice.id)
  assert.equal(await row(child,'desktop-user').locator('.exchange-toggle').count(),0)
  await show(child,'desktop-8')
  const desktopOffset = await offset(child,'desktop-8')
  const childComposer = workers.locator('.child-write textarea')
  await childComposer.fill('右栏草稿')
  project.threads[1].lifecycle = 'waiting_user'
  project.threads[1].lifecycleReason = '等待用户检查接入'
  await refresh()
  await workers.locator('.member-reason').filter({hasText:/^等待用户检查接入$/u}).waitFor()
  assert.equal(await workers.locator('.member-controls [data-action=member-status]').isDisabled(),true)
  assert.equal(await workers.getByText('等待用户检查接入',{exact:true}).count(),1)
  assert.ok(Math.abs(await offset(child,'desktop-8')-desktopOffset)<2)
  assert.equal(await childComposer.inputValue(),'右栏草稿')
  assert.equal(await childComposer.evaluate(el=>document.activeElement===el),true)
  await childComposer.evaluate(el=>el.setSelectionRange(2,2))
  await page.reload()
  await childComposer.waitFor()
  assert.equal(await childComposer.inputValue(),'右栏草稿')
  assert.deepEqual(await childComposer.evaluate(el=>[document.activeElement===el,el.selectionStart,el.selectionEnd]),[true,2,2])
  assert.ok(Math.abs(await offset(child,'desktop-8')-desktopOffset)<2)
  await page.setViewportSize({width:390,height:640})
  await page.getByRole('button',{name:'子会话面板',exact:true}).click()
  await show(child,'desktop-8')
  assert.equal(await bottom(child).evaluate(button=>button.getBoundingClientRect().right <= innerWidth),true)
  await bottom(child).click()
  assert.ok(await distance(child)<=3)
  assert.deepEqual(errors,[])
  console.log('Offline exchange cards, history position, copy, native activity and draft focus passed.')
} finally {
  await browser.close()
}
