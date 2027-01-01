// Optional offline Chromium checks. Both desktop clients and every state transition are synthetic.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {openDiscussionFixture} from '../tests/fixtures/discussion.mjs'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const origin='http://localhost:43174'
const vendors=new Map([
  ['/vendor/marked.js',new URL('marked.umd.js',import.meta.resolve('marked'))],
  ['/vendor/purify.js',new URL('purify.min.js',import.meta.resolve('dompurify'))],
])
const entry=(id,kind,text,fields={})=>({id,kind,text,round:1,createdAt:Date.now(),...fields})

async function fixture(t,language='zh-CN') {
  const browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:1400,height:800}})
  page.setDefaultTimeout(10_000)
  await page.addInitScript(value=>{
    localStorage.setItem('threads-interface-language',value)
    window.EventSource=class {
      constructor() {
        window.refreshDiscussionFixture=()=>this.onmessage?.(new MessageEvent('message'))
      }
    }
  },language)
  const project={
    id:'fixture',name:'合成协作',environment:'Fixture',path:'/isolated/fixture',mode:'work',
    coordinator:{id:'codex-owner',name:'原 Codex'},
    threads:[
      {id:'extra',title:'同名成员',status:'open',provider:'antigravity',sessionId:'agy-extra',sessionName:'同名成员',sessionStatus:'idle',createdAt:Date.now()},
      {id:'worker',title:'同名成员',status:'open',provider:'antigravity',sessionId:'agy-worker',sessionName:'同名成员',sessionStatus:'idle',createdAt:Date.now()},
      {id:'archived',title:'历史成员',status:'done',provider:'antigravity',sessionId:'agy-archived',sessionName:'历史成员',createdAt:Date.now()},
    ],
    messages:[
      entry('private-main','message','已有的普通主对话记录'),
      entry('private-worker','prompt','已有的成员私聊记录',{threadId:'worker',delivery:'answered'}),
    ],
    discussion:{enabled:true,executionEnabled:true,version:1,phase:'ready',round:0,queued:0,entries:[],canContinue:false,canSkip:false},
  }
  const state={version:1,antigravityConnected:true,projects:[project,{
    id:'no-agy',name:'缺少成员',environment:'Fixture',path:'/isolated/other',mode:'create',
    coordinator:{id:'other-host',name:'其他主会话'},threads:[],messages:[],
    discussion:{enabled:true,executionEnabled:true,version:1,phase:'ready',round:0,queued:0,entries:[],canContinue:false,canSkip:false},
  }]}
  const requests=[], errors=[], unexpected=[]
  let failure
  page.on('pageerror',error=>errors.push(error.message))
  t.after(()=>{
    assert.deepEqual(errors,[])
    assert.deepEqual(unexpected,[])
  })
  function update(fields) {
    Object.assign(project.discussion,fields,{version:project.discussion.version+1})
  }
  await page.route('**/*',async route=>{
    const request=route.request(), url=new URL(request.url()), pathname=url.pathname
    if (url.origin!==origin) {
      unexpected.push(url.href)
      return route.abort()
    }
    if (pathname==='/api/state') return route.fulfill({json:state})
    if (pathname==='/api/action') {
      const action=request.postDataJSON()
      requests.push(action)
      if (action.type!=='discussion') {
        unexpected.push(action.type)
        return route.fulfill({status:400,json:{error:'Unexpected action'}})
      }
      assert.equal(action.projectId,project.id)
      assert.equal(action.version,project.discussion.version)
      assert.match(action.requestId,/^[\da-f-]{36}$/u)
      if (failure) {
        const error=failure
        failure=undefined
        return route.fulfill({status:409,json:{error}})
      }
      const discussion=project.discussion
      const {ownerId,threadId,sessionId}=action
      const round=discussion.round+1
      const identity={ownerId,threadId,sessionId}
      if (action.op==='say') {
        const fresh=discussion.phase==='ready'||discussion.phase==='stopped'
        discussion.entries.push(entry('user-'+action.version,'user',action.text,{
          round:fresh?round:discussion.round+1,queued:!fresh,
        }))
        if (!fresh) update({queued:discussion.queued+1})
        else {
          if (discussion.phase==='stopped') {
            for (const row of discussion.entries.filter(row=>row.queued)) {
              row.queued=false
              row.unsent=true
            }
          }
          update({...identity,phase:'working',round,queued:0,next:'codex',canContinue:false})
        }
      } else if (action.op==='stop') {
        update({phase:'stopped',next:undefined,canSkip:false,reason:undefined})
      } else if (action.op==='skip') {
        update({phase:'ready',canContinue:true,canSkip:false,next:undefined,reason:'skipped'})
      } else if (action.op==='continue' || action.op==='resume') {
        update({phase:'working',next:'codex',round,queued:0,canContinue:false,reason:undefined})
      } else {
        unexpected.push(action.op)
      }
      return route.fulfill({json:{id:'receipt-'+action.version}})
    }
    const vendor=vendors.get(pathname)
    if (pathname.startsWith('/vendor/')) return route.fulfill({contentType:'text/javascript',body:vendor?await readFile(vendor):''})
    const asset=pathname==='/'?'/index.html':pathname
    if (!/^\/[a-z-]+\.(?:html|js|css|svg)$/u.test(asset)) return route.abort()
    const contentType=asset.endsWith('.js')?'text/javascript':asset.endsWith('.css')?'text/css':asset.endsWith('.svg')?'image/svg+xml':'text/html'
    return route.fulfill({contentType,body:await readFile(new URL('../apps/web/src'+asset,import.meta.url))})
  })
  await page.goto(origin)
  const root=page.locator('#discussion'), open=page.locator('[data-action=discussion-open]')
  const area=root.locator('textarea'), send=root.locator('button[type=submit]'), picker=root.locator('select')
  const action=type=>root.locator('[data-discussion-action="'+type+'"]')
  const phase=type=>page.locator('#discussion[data-phase="'+type+'"]').waitFor()
  const main=page.locator('#write textarea'), log=root.locator('#discussion-timeline')
  const refresh=async fields=>{
    update(fields)
    await page.evaluate(()=>window.refreshDiscussionFixture())
  }
  return {page,project,root,open,area,send,picker,action,phase,main,log,requests,refresh,failNext:error=>{failure=error}}
}

test('shared rounds use the chosen Antigravity session, preserve private drafts, and expose stop, resume and late replies',async t=>{
  const f=await fixture(t)
  const {page,open,root,area,picker,send,action,main,log,requests,phase,refresh}=f
  await main.fill('普通主对话草稿')
  await page.locator('#workers .thread-row[data-id=worker]').click()
  const child=page.locator('#workers .child-write textarea')
  await child.fill('右栏私聊草稿')
  await open.click()
  await phase('ready')
  await root.getByText('Codex Desktop → Antigravity',{exact:true}).waitFor()
  assert.equal(await area.getAttribute('readonly'),'')
  assert.equal(await send.isEnabled(),false)
  assert.equal(await picker.locator('option').count(),3)
  await picker.selectOption('worker:agy-worker')
  assert.equal(await area.isEditable(),true)
  assert.equal(await area.inputValue(),'')
  assert.equal(await log.getByText('已有的普通主对话记录').count(),0)
  assert.equal(await child.inputValue(),'右栏私聊草稿')
  await area.evaluate(input=>{
    const files=new DataTransfer()
    files.items.add(new File(['fixture'],'private.png',{type:'image/png'}))
    input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:files,bubbles:true,cancelable:true}))
  })
  await page.getByText('一起讨论只发送文字。附件未添加。',{exact:true}).waitFor()
  await area.press('Enter')
  assert.deepEqual(requests,[])
  await area.fill('公开讨论的问题')
  await area.press('Enter')
  await phase('working')
  const {...first}=requests[0]
  delete first.requestId
  assert.deepEqual(first,{
    type:'discussion',op:'say',projectId:'fixture',ownerId:'codex-owner',threadId:'worker',
    sessionId:'agy-worker',version:1,text:'公开讨论的问题',
  })
  await log.locator('[data-entry-kind=user]').getByText('公开讨论的问题',{exact:true}).waitFor()
  assert.equal(await picker.isEnabled(),false)
  await refresh({phase:'paused',next:'antigravity',canSkip:true,reason:'offline',entries:[
    ...f.project.discussion.entries,entry('opinion','codex','**建议先核对数量。**',{stage:'opinion'}),
  ]})
  await phase('paused')
  await log.locator('[data-entry=opinion] strong').getByText('建议先核对数量。',{exact:true}).waitFor()
  await root.locator('#discussion-status').filter({hasText:/原会话未连接/u}).waitFor()
  await action('skip').click()
  await phase('ready')
  assert.equal(requests.at(-1).op,'skip')
  await action('continue').click()
  await phase('working')
  assert.equal(requests.at(-1).op,'continue')
  assert.equal('text' in requests.at(-1),false)
  await area.fill('排队等下一轮')
  await send.click()
  await log.getByText('排队等下一轮',{exact:true}).waitFor()
  await root.locator('#discussion-status').filter({hasText:/1 条补充排队/u}).waitFor()
  await action('stop').click()
  await phase('stopped')
  await refresh({entries:[...f.project.discussion.entries,
    entry('late','antigravity','迟到的核对意见',{late:true,stage:'check',round:2})]})
  await log.locator('[data-entry=late]').getByText('迟到回执 · 仅供参考',{exact:true}).waitFor()
  await action('resume').click()
  await phase('working')
  assert.equal(requests.at(-1).op,'resume')
  assert.equal('text' in requests.at(-1),false)

  await area.fill('暂未发送的讨论草稿')
  await action('exit').click()
  assert.equal(await root.isVisible(),false)
  assert.equal(await main.inputValue(),'普通主对话草稿')
  assert.equal(await child.inputValue(),'右栏私聊草稿')
  await open.click()
  assert.equal(await area.inputValue(),'暂未发送的讨论草稿')
  await page.getByRole('button',{name:'缺少成员',exact:true}).click()
  assert.equal(await root.isVisible(),false)
  await open.click()
  await page.getByRole('dialog').getByText('请先邀请一条未归档的 Antigravity 会话。',{exact:true}).waitFor()
  assert.equal(requests.filter(request=>request.op==='say').length,2)
})

test('English work shortcuts fill a draft, failed sends preserve it, and stopped rounds allow a fresh question',async t=>{
  const f=await fixture(t,'en')
  const {page,project,root,open,picker,area,action,send,requests,phase,refresh}=f
  await page.setViewportSize({width:390,height:740})
  await open.click()
  assert.equal(await root.evaluate(el=>el.scrollWidth>el.clientWidth),false)
  await picker.selectOption('extra:agy-extra')
  const helpers=root.getByRole('button',{name:'Allow temporary assistants',exact:true})
  const execute=root.getByRole('button',{name:'Execute the agreed plan',exact:true})
  assert.equal(await execute.isVisible(),false)
  await refresh({round:1,canContinue:true,ownerId:'codex-owner',threadId:'extra',sessionId:'agy-extra'})
  await execute.waitFor()
  await picker.selectOption('worker:agy-worker')
  assert.equal(await execute.isVisible(),false)
  await picker.selectOption('extra:agy-extra')
  await area.fill('Execute the agreed plan')
  await helpers.click()
  assert.equal(await area.inputValue(),'Execute the agreed plan, Allow temporary assistants')
  assert.equal(await helpers.isVisible(),false)
  assert.deepEqual(requests,[])

  await area.fill('Scope: confirm two rows.')
  assert.equal(await helpers.isVisible(),false)
  await root.getByRole('button',{name:'Execute the agreed plan',exact:true}).click()
  await root.locator('#discussion-error').filter({hasText:/by itself/u}).waitFor()
  assert.equal(await area.inputValue(),'Scope: confirm two rows.')
  await root.getByRole('button',{name:'Discuss once, then execute',exact:true}).click()
  await helpers.click()
  const optedIn='Scope: confirm two rows.\nDiscuss once, then execute, Allow temporary assistants'
  assert.equal(await area.inputValue(),optedIn)
  assert.deepEqual(requests,[])
  f.failNext('Original session changed')
  await send.click()
  await root.locator('#discussion-error').filter({hasText:/Original session changed/u}).waitFor()
  assert.equal(await area.inputValue(),optedIn)
  await send.click()
  await phase('working')
  assert.equal(requests.at(-1).text,optedIn)
  assert.equal(await helpers.isVisible(),false)
  await area.fill('Queued follow-up kept for reference')
  await send.click()
  await root.locator('#discussion-status').filter({hasText:/Queued follow-ups: 1/u}).waitFor()
  assert.equal(requests.at(-1).text,'Queued follow-up kept for reference')
  await action('stop').click()
  await phase('stopped')
  await action('resume').waitFor()
  await area.fill('Fresh question, no queued follow-up')
  await send.click()
  await phase('working')
  assert.equal(requests.at(-1).text,'Fresh question, no queued follow-up')
  assert.equal(requests.at(-1).threadId,'extra')
  assert.equal(await action('resume').isVisible(),false)
  await root.getByText('Unsent · saved',{exact:true}).waitFor()
  assert.equal(await page.locator('#discussion-error').textContent(),'')
  project.coordinator={id:'replacement-owner',name:'Replacement Codex'}
  await refresh({phase:'stopped',next:undefined,reason:'changed'})
  await root.locator('#discussion-status').filter({hasText:/Coordinator changed/u}).waitFor()
  assert.equal(await area.isEditable(),false)
  await picker.selectOption('extra:agy-extra')
  await area.fill('Explicit question for the new Coordinator')
  await send.click()
  await phase('working')
  assert.equal(requests.at(-1).ownerId,'replacement-owner')
})

test('a browser round travels through the isolated workbench and two original synthetic sessions', {timeout:40_000}, async t=>{
  const f=await openDiscussionFixture()
  let browser
  t.after(async()=>{
    await browser?.close()
    await f.close()
  })
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  const page=await browser.newPage({viewport:{width:1280,height:800}})
  const unexpected=[], errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',route=>{
    if (new URL(route.request().url()).origin===f.origin) return route.continue()
    unexpected.push(route.request().url())
    return route.abort()
  })
  f.privateCodex('PRIVATE-NATIVE-PROMPT','PRIVATE-NATIVE-REPLY')
  await page.goto(f.origin)
  await page.getByRole('button',{name:'Synthetic discussion',exact:true}).click()
  await page.locator('[data-action=discussion-open]').click()
  const room=page.locator('#discussion'), area=room.locator('textarea'), log=room.locator('#discussion-timeline')
  await room.waitFor()
  for(const width of [390,1280]) {
    await page.setViewportSize({width,height:800})
    const layout = await room.evaluate(el => {
      const rect = selector => el.querySelector(selector).getBoundingClientRect()
      return rect('.discussion-participants').top >= rect('.discussion-heading').bottom &&
        rect('.discussion-heading button').height < 47 && el.scrollWidth <= el.clientWidth + 1
    })
    assert.ok(layout,'Discussion header must stay readable at width '+width)
  }
  assert.equal(await area.isEditable(),true)
  await area.fill('What is the next synthetic checkpoint?')
  await area.press('Enter')
  await f.until('No browser submission to original Codex',()=>f.codexSends.length===1)
  f.answerCodex('**Reconcile the totals.**',{commentary:'PRIVATE-COMMENTARY'})
  await f.until('No direct handoff to original Antigravity',()=>f.gravitySends.length===1)
  await f.answerGravity('Then record the result independently.',{tool:'PRIVATE-TOOL'})
  await log.locator('[data-entry-kind=codex] .bubble strong').getByText('Reconcile the totals.',{exact:true}).waitFor()
  await log.locator('[data-entry-kind=antigravity]').getByText('Then record the result independently.',{exact:true}).waitFor()
  assert.doesNotMatch(await log.innerText(),/PRIVATE-/u)
  await room.locator('[data-discussion-action=continue]').click()
  await f.until('No user-authorized follow-up to Codex',()=>f.codexSends.length===2)
  await room.locator('[data-discussion-action=stop]').click()
  await page.locator('#discussion[data-phase=stopped]').waitFor()
  f.answerCodex('A late reply from the original session.')
  await log.getByText('迟到回执 · 仅供参考',{exact:true}).waitFor()
  await room.locator('[data-discussion-action=exit]').click()
  assert.doesNotMatch(await page.locator('#timeline').innerText(),/synthetic checkpoint|Reconcile the totals|Then record the result/u)
  assert.deepEqual(f.counts(),{codex:2,antigravity:1})

  const unbind=await f.action({type:'bindThread',threadId:f.threadId,sessionId:null,expectedSessionId:f.sessionId,expectedProvider:'antigravity'})
  assert.equal(unbind.status,200,unbind.body.error)
  await page.locator('[data-action=discussion-open]').click()
  await log.getByText('Then record the result independently.',{exact:true}).waitFor()
  assert.equal(await area.isEditable(),false)
  assert.equal(await room.locator('button[type=submit]').isEnabled(),false)
  assert.deepEqual(unexpected,[])
  assert.deepEqual(errors,[])
})

test('a browser-confirmed plan displays readable execution and keeps temporary assistant replies private', {timeout:60_000}, async t=>{
  const f=await openDiscussionFixture({assistants:true})
  let browser
  t.after(async()=>{
    await browser?.close()
    await f.close()
  })
  const mode=await f.action({type:'setMode',mode:'work'})
  assert.equal(mode.status,200,mode.body.error)
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  const page=await browser.newPage({viewport:{width:1280,height:800}})
  const unexpected=[], errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin===f.origin) return route.continue()
    unexpected.push(route.request().url())
    return route.abort()
  })
  await page.goto(f.origin)
  await page.getByRole('button',{name:'Synthetic discussion',exact:true}).click()
  await page.locator('[data-action=discussion-open]').click()
  const room=page.locator('#discussion'), area=room.locator('textarea'), log=room.locator('#discussion-timeline')
  const bubble=(kind,stage)=>log.locator('[data-entry-kind="'+kind+'"]').filter({
    has:page.locator('.entry-meta').getByText(stage,{exact:true}),
  }).locator('.bubble')

  await area.fill('怎样独立检查两条示例的数字？')
  await area.press('Enter')
  await f.until('No browser discussion request to Codex',()=>f.codexSends.length===1)
  f.answerCodex('第一条示例用加法核对。')
  await f.until('No opinion request to Antigravity',()=>f.gravitySends.length===1)
  await f.answerGravity('第二条示例单独核对乘法。')
  await log.getByText('第一条示例用加法核对。',{exact:true}).waitFor()
  await log.getByText('第二条示例单独核对乘法。',{exact:true}).waitFor()
  await room.locator('[data-discussion-action=continue]').waitFor()

  await area.fill('按刚才方案做')
  await room.getByRole('button',{name:'允许临时助手',exact:true}).click()
  const confirmation='按刚才方案做，允许临时助手'
  assert.equal(await area.inputValue(),confirmation)
  assert.deepEqual(f.counts(),{codex:1,antigravity:1})
  await area.press('Enter')
  await f.until('No decision request to Codex',p=>p.discussion?.stage==='decision' && f.codexSends.length===2)
  assert.ok(f.codexSends[1].text.includes(confirmation))
  const plan={
    summary:'分别核对两条示例',
    codex:{task:'核对第一条示例中的加法',files:[]},
    antigravity:{task:'核对第二条示例中的乘法',files:[]},
  }
  f.answerCodex(JSON.stringify(plan))
  const decision=bubble('codex','决定')
  await decision.getByText(plan.summary,{exact:true}).waitFor()
  assert.equal(await decision.locator('li').count(),2)
  assert.match(await decision.innerText(),/Codex.*核对第一条示例中的加法/u)
  assert.match(await decision.innerText(),/Antigravity.*核对第二条示例中的乘法/u)
  assert.doesNotMatch(await decision.innerText(),/\{|"summary"|"files"/u)

  await f.until('Both original members must receive the plan',()=>f.codexSends.length===3 && f.gravitySends.length===2)
  const privateAnswer='PRIVATE-HELPER-BROWSER-RESULT: 43'
  const assistantQuestion='What is 17 plus 26?'
  f.answerCodex(JSON.stringify({assistant:assistantQuestion}))
  const publicWork='已独立核对第二条乘法示例。'
  await f.answerGravity(publicWork)
  await bubble('antigravity','执行').getByText(publicWork,{exact:true}).waitFor()
  await f.until('A temporary isolated assistant was not started',()=>f.assistantSends.length===1)
  assert.equal(f.assistantSends[0].question,assistantQuestion)
  f.answerAssistant(privateAnswer)
  await f.until('The requesting member did not receive its private answer',()=>f.codexSends.length===4)
  assert.ok(f.codexSends[3].text.includes(privateAnswer))
  f.answerCodex('已独立核对第一条加法示例。')
  await bubble('codex','助手核对').getByText('已独立核对第一条加法示例。',{exact:true}).waitFor()
  await f.until('The cross-check was not sent',p=>p.discussion?.stage==='check' && f.gravitySends.length===3)
  const checked='复核完成，两条计算均可复算。'
  await f.answerGravity(checked)
  await bubble('antigravity','交叉复核').getByText(checked,{exact:true}).waitFor()
  await f.until('The final summary was not sent',p=>p.discussion?.stage==='summary' && f.codexSends.length===5)
  const summary='两条示例分别完成了独立核对。'
  f.answerCodex(summary)
  await bubble('codex','最终结论').getByText(summary,{exact:true}).waitFor()
  await page.locator('#discussion[data-phase=ready]').waitFor()

  assert.doesNotMatch(await log.innerText(),/PRIVATE-HELPER-BROWSER-RESULT|"assistant"|What is 17 plus 26\?/u)
  assert.ok(f.gravitySends.every(row=>!row.text.includes(privateAnswer)))
  assert.ok(!f.codexSends[4].text.includes(privateAnswer))
  assert.equal(await room.locator('[data-discussion-action=continue]').isVisible(),false)
  assert.deepEqual(f.counts(),{codex:5,antigravity:3})
  assert.deepEqual(unexpected,[])
  assert.deepEqual(errors,[])
})
