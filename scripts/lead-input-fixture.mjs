// Offline workbench UI test. Every API request, including message delivery, is intercepted.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {after,before} from 'node:test'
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

export async function fixture(t) {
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
    if(['/api/lead','/api/lead/images','/api/action','/api/action/images'].includes(url.pathname) && route.request().method()==='POST') {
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
