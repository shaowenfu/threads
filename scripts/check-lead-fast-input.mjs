// Offline workbench UI test. Every API request, including message delivery, is intercepted.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {after,before,test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const origin='http://localhost:43198'
const vendors={
  '/vendor/marked.js':new URL('marked.umd.js',import.meta.resolve('marked')),
  '/vendor/purify.js':new URL('purify.min.js',import.meta.resolve('dompurify')),
  '/vendor/highlight.js':new URL(import.meta.resolve('@highlightjs/cdn-assets/highlight.min.js')),
  '/vendor/katex.js':new URL('katex.min.js',import.meta.resolve('katex')),
}
let browser
before(async()=>{browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})})
after(()=>browser?.close())

function example(id,title) {
  return {id,name:title,environment:'Fixture',path:'/synthetic',mode:'create',
    coordinator:{id:'owner-'+id,name:'Coordinator'},lead:{active:true,connected:true,version:1,
      conversation:'lead-'+id,provider:'openrouter',model:'fixture/model',effort:'default',policy:'confirm',maxParallel:2},
    coordination:{turns:[],orders:[],proposals:[],noticeIds:[]},brief:{seq:1,tasks:[],inbox:[]},messages:[],
    threads:[{id:'worker-'+id,title:'合成成员 '+id,status:'open',provider:'claude-cli',sessionId:'session-'+id,
      confirmed:true,model:'sonnet',effort:'medium',execution:'review',lifecycle:'working',lastDelivery:'running',createdAt:Date.now()}]}
}

async function fixture(t) {
  const context=await browser.newContext({viewport:{width:1400,height:850}})
  const page=await context.newPage()
  page.setDefaultTimeout(7000)
  const state={version:1,leadRevision:1,projects:[example('first','第一个项目'),example('second','第二个项目')]}
  state.antigravityConnected=true
  state.projects[0].threads.push({id:'desktop-first',title:'合成 Desktop 成员',status:'open',
    provider:'antigravity',sessionId:'desktop-session',sessionStatus:'idle',createdAt:Date.now()})
  const errors=[],unexpected=[],calls=[]
  let stateGate
  t.after(async()=>{
    stateGate?.resolve()
    for (const call of calls) call.reply(200)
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
        window.fixtureRefresh=()=>this.onmessage?.(new MessageEvent('message',{data:'change'}))
      }
    }
  })
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if(url.origin!==origin) {
      unexpected.push(url.origin)
      return route.abort()
    }
    if(url.pathname==='/api/state') {
      if(stateGate) await stateGate.promise
      return route.fulfill({json:state})
    }
    if(url.pathname==='/api/events') return route.fulfill({contentType:'text/event-stream',body:': fixture\n\n'})
    if(['/api/lead','/api/action','/api/action/images'].includes(url.pathname) && route.request().method()==='POST') {
      const gate=Promise.withResolvers()
      const action=route.request().postDataJSON()
      calls.push({action,path:url.pathname,reply:gate.resolve})
      const code=await gate.promise
      if (code==='network') return route.abort('failed')
      return route.fulfill({status:code,json:code===200?{id:'accepted-'+action.requestId}:{error:'合成拒绝'}})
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
  const primary=()=>page.getByRole('textbox',{name:'Coordinator 消息'})
  const child=()=>page.getByRole('textbox',{name:'子会话消息'})
  const note=area=>area.locator('..').locator('[data-outbox-note]')
  const send=async(area,text)=>{await area.fill(text);await area.press('Enter')}
  async function count(n) {
    const end=Date.now()+4000
    while(calls.length<n && Date.now()<end) await wait(10)
    assert.equal(calls.length,n)
  }
  const holdRefresh=()=>{
    stateGate=Promise.withResolvers()
    return ()=>{stateGate.resolve();stateGate=undefined}
  }
  const refresh=async()=>{
    state.version++
    state.leadRevision++
    await page.evaluate(()=>window.fixtureRefresh())
  }
  const openMember=()=>page.locator('#workers .thread-row[data-id="worker-first"]').click()
  return {page,state,calls,primary,child,note,send,count,holdRefresh,refresh,openMember}
}

for (const cli of [false,true]) {
  test((cli?'CLI member':'self-hosted lead')+' accepts a second Enter during a delayed receipt and refresh',async t=>{
    const f=await fixture(t)
    if (cli) await f.openMember()
    const area=cli?f.child():f.primary()
    if (cli) {
      await area.fill('同文可重新发送。')
      await f.page.locator('#workers .composer .send').click()
      assert.equal(await area.evaluate(input=>document.activeElement===input),true)
    } else await f.send(area,'同文可重新发送。')
    await f.count(1)
    assert.equal(await area.inputValue(),'')
    await area.press('Enter')
    await area.press('Enter')
    assert.equal(f.calls.length,1)
    await f.send(area,'同文可重新发送。')
    await f.note(area).getByText(/1 条本机待发/u).waitFor()
    assert.equal(await area.inputValue(),'')
    await area.fill('还没有提交的下一条草稿。')
    const unblock=f.holdRefresh()
    f.calls[0].reply(200)
    await f.count(2)
    assert.equal(f.calls[0].action.text,f.calls[1].action.text)
    assert.notEqual(f.calls[0].action.requestId,f.calls[1].action.requestId)
    assert.ok(f.calls.every(({path,action})=>path===(cli?'/api/action':'/api/lead') &&
      action.type===(cli?'sendMemberChat':'send') && action.projectId==='first' &&
      (cli?action.threadId==='worker-first' && action.sessionId==='session-first':action.version===1)))
    f.calls[1].reply(200)
    await f.note(area).waitFor({state:'hidden'})
    unblock()
    assert.equal(await area.inputValue(),'还没有提交的下一条草稿。')
  })
}

for (const outcome of [409,'network']) {
  test('a failed first send keeps separate drafts without resending: '+outcome,async t=>{
    const f=await fixture(t)
    const area=f.primary()
    await f.send(area,'第一条。')
    await f.count(1)
    await f.send(area,'第二条。')
    await area.fill('仍在编辑的第三条。')
    f.calls[0].reply(outcome)
    const note=f.note(area)
    await note.getByText(outcome==='network'?/1 条发送结果待核对/u:/2 条草稿待取回/u).waitFor()
    assert.equal(await area.inputValue(),'仍在编辑的第三条。')
    await note.getByRole('button',{name:outcome==='network'?'取回待核对原文':'取回草稿'}).click()
    assert.equal(await area.inputValue(),'第一条。')
    await note.getByRole('button',{name:'取回草稿'}).click()
    assert.equal(await area.inputValue(),'第二条。')
    await note.getByRole('button',{name:'取回草稿'}).click()
    assert.equal(await area.inputValue(),'仍在编辑的第三条。')
    assert.equal(f.calls.length,1)
  })
}

test('reloading retains queued text and a pending receipt for manual recovery',async t=>{
  const f=await fixture(t)
  await f.send(f.primary(),'等待回执的第一条。')
  await f.count(1)
  await f.send(f.primary(),'尚未发送的第二条。')
  await f.primary().fill('刚开始写的第三条。')
  await f.page.reload()
  const note=f.note(f.primary())
  await note.getByText(/1 条发送结果待核对 · 1 条草稿待取回/u).waitFor()
  assert.equal(await f.primary().inputValue(),'刚开始写的第三条。')
  assert.equal(f.calls.length,1)
  await note.getByRole('button',{name:'取回待核对原文'}).click()
  assert.equal(await f.primary().inputValue(),'等待回执的第一条。')
  await note.getByRole('button',{name:'取回草稿'}).click()
  assert.equal(await f.primary().inputValue(),'尚未发送的第二条。')
  assert.equal(f.calls.length,1)
})

test('a connected Desktop child still pastes and sends images through its existing route',async t=>{
  const f=await fixture(t)
  await f.page.locator('#workers .thread-row[data-id="desktop-first"]').click()
  const area=f.child()
  const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFz0AAAAASUVORK5CYII='
  await area.evaluate((input,base64)=>{
    const data=new DataTransfer()
    const bytes=Uint8Array.from(atob(base64),char=>char.charCodeAt(0))
    data.items.add(new File([bytes],'fixture.png',{type:'image/png'}))
    input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}))
  },image)
  const picture=f.page.locator('#workers .draft-images img')
  await picture.waitFor()
  await f.send(area,'附图文字。')
  await f.count(1)
  assert.equal(f.calls[0].path,'/api/action/images')
  assert.deepEqual(f.calls[0].action.pictures,[image])
  assert.equal(f.calls[0].action.sessionId,'desktop-session')
  assert.equal(f.calls[0].action.text,'附图文字。')
  assert.equal(await area.inputValue(),'附图文字。')
  f.calls[0].reply(200)
  await picture.waitFor({state:'detached'})
  assert.equal(await area.inputValue(),'')
})

test('changing projects does not redirect submitted text to the other project',async t=>{
  const f=await fixture(t)
  await f.send(f.primary(),'甲的第一条。')
  await f.count(1)
  await f.send(f.primary(),'甲的第二条。')
  await f.page.getByRole('button',{name:'第二个项目',exact:true}).click()
  await f.send(f.primary(),'乙自己的消息。')
  await f.count(2)
  assert.equal(f.calls[1].action.projectId,'second')
  f.calls[1].reply(200)
  f.calls[0].reply(200)
  await f.count(3)
  assert.deepEqual(f.calls.map(({action})=>[action.projectId,action.text]),[
    ['first','甲的第一条。'],['second','乙自己的消息。'],['first','甲的第二条。'],
  ])
})

for (const cli of [false,true]) {
  test('a binding or version change stops pending sends and preserves unsubmitted text: '+(cli?'CLI':'lead'),async t=>{
    const f=await fixture(t)
    if(cli) await f.openMember()
    const area=cli?f.child():f.primary()
    await f.send(area,'绑定变更前已发出的第一条。')
    await f.count(1)
    await f.send(area,'绑定变更前等待送达的第二条。')
    await area.fill('绑定变更前未提交的第三条。')
    const project=f.state.projects[0]
    if(cli) project.threads[0].sessionId='replacement-session'
    else project.lead.version++
    await f.refresh()
    await f.note(area).getByText(/1 条草稿待取回/u).waitFor()
    assert.equal(await area.inputValue(),'')
    f.calls[0].reply(200)
    await f.note(area).getByText(/2 条草稿待取回/u).waitFor()
    assert.equal(f.calls.length,1)
    const recovered=[]
    for(let i=0;i<2;i++) {
      await area.fill('')
      await f.note(area).getByRole('button',{name:'取回草稿'}).click()
      recovered.push(await area.inputValue())
    }
    assert.deepEqual(recovered.sort(),['绑定变更前等待送达的第二条。','绑定变更前未提交的第三条。'].sort())
    await f.send(area,'明确提交到新绑定。')
    await f.count(2)
    assert.equal(cli?f.calls[1].action.sessionId:f.calls[1].action.version,cli?'replacement-session':2)
  })
}
