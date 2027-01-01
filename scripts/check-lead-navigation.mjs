// Offline Chromium regression. All requests, including approvals, are intercepted.
import assert from 'node:assert/strict'
import {openDispatches} from './check-dispatch-panel.mjs'
import {readFile} from 'node:fs/promises'
import {after,before,test} from 'node:test'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const origin='http://localhost:43199'
const vendors={
  '/vendor/marked.js':new URL('marked.umd.js',import.meta.resolve('marked')),
  '/vendor/purify.js':new URL('purify.min.js',import.meta.resolve('dompurify')),
  '/vendor/highlight.js':new URL(import.meta.resolve('@highlightjs/cdn-assets/highlight.min.js')),
  '/vendor/katex.js':new URL('katex.min.js',import.meta.resolve('katex')),
}
let browser
before(async()=>{browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})})
after(()=>browser?.close())

const threadId='member-9'
const actionId='suggestion-9'
const change='另一项建议的状态摘要已更新。'
function sample({suggestions=0,history=0,members=0}={}) {
  const at=Date.now()-86_400_000
  const text=i=>'合成消息 '+i+'。'+('窄窗口会改变换行，历史阅读位置仍应随消息而保留。'.repeat(6+i%4))
  const turns=Array.from({length:history||1},(_,i)=>({id:'fixture-'+i,seq:i+1,conversation:'fixture',
    origin:'user',status:'completed',input:text(i),output:text(i+1),created:at+i*1000,updated:at+i*1000+500,
    provider:'openrouter',model:'fixture/model',events:[],traces:[]}))
  const orders=Array.from({length:suggestions},(_,i)=>({id:'suggestion-'+i,key:'job-'+i,turnId:'fixture-0',
    conversation:'fixture',status:'suggested',state:'suggested',revision:1,priority:1,
    job:{title:'建议 '+(i+1),agent:'claude-cli',mode:'review',goal:'核对合成样例',after:[]}}))
  const threads=Array.from({length:members},(_,i)=>({id:'member-'+i,title:'合成子会话 '+i,status:'open',
    provider:'claude-cli',sessionId:'session-'+i,model:'sonnet',effort:'medium',execution:'review',
    lifecycle:'idle',confirmed:true,lastDelivery:'answered',createdAt:at+i}))
  const messages=members?Array.from({length:history||1},(_,i)=>({id:'member-history-'+i,threadId,kind:i%2?'reply':'prompt',
    source:'member-chat',provider:'claude-cli',delivery:'answered',text:text(i),createdAt:at+i*1000})):[]
  return {version:1,leadRevision:1,projects:[{id:'project',name:'合成长历史工作台',environment:'Fixture',mode:'create',
    path:'/synthetic',coordinator:{id:'owner',name:'Coordinator'},lead:{active:true,connected:true,version:1,
      conversation:'fixture',provider:'openrouter',model:'fixture/model',effort:'default',policy:'confirm',maxParallel:2},
    brief:{seq:1,inbox:[],tasks:[]},threads,messages,coordination:{turns,orders,proposals:[],noticeIds:[]}}]}
}

async function pageWith(t,state) {
  const context=await browser.newContext({viewport:{width:1480,height:850}})
  const page=await context.newPage()
  page.setDefaultTimeout(7000)
  const errors=[],approvals=[],outside=[]
  t.after(async()=>{
    await context.close()
    assert.deepEqual(errors,[])
    assert.deepEqual(outside,[])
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
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if(url.origin!==origin) {
      outside.push(url.origin)
      return route.abort()
    }
    if(url.pathname==='/api/state') return route.fulfill({json:state})
    if(url.pathname==='/api/events') return route.fulfill({contentType:'text/event-stream',body:': fixture\n\n'})
    if(url.pathname==='/api/lead' && route.request().method()==='POST') {
      const action=route.request().postDataJSON()
      if(action.type==='approve') approvals.push(action.ids)
      return route.fulfill({json:{id:'synthetic-receipt'}})
    }
    if(vendors[url.pathname]) return route.fulfill({contentType:'text/javascript',body:await readFile(vendors[url.pathname])})
    const file=url.pathname==='/'?'index.html':url.pathname.slice(1)
    const type={js:'text/javascript',css:'text/css',html:'text/html; charset=utf-8',svg:'image/svg+xml'}[file.split('.').at(-1)]
    if(!/^[-a-z]+\.(?:js|css|html|svg)$/u.test(file)) return route.abort()
    return route.fulfill({contentType:type,body:await readFile(new URL('../apps/web/src/'+file,import.meta.url))})
  })
  async function refresh() {
    state.version++
    state.leadRevision++
    await page.evaluate(()=>window.refreshFixture())
  }
  await page.goto(origin)
  return {page,refresh,approvals}
}

test('a background update keeps the selected approval button, with the same task ID',async t=>{
  const state=sample({suggestions:12})
  const {page,refresh,approvals}=await pageWith(t,state)
  await openDispatches(page)
  const button=page.locator('[data-action=lead-approve][data-id="'+actionId+'"]')
  await button.focus()
  state.projects[0].coordination.orders[0].reason=change
  await refresh()
  await page.getByText(change,{exact:true}).waitFor()
  const request=page.waitForResponse(response=>response.url()===origin+'/api/lead')
  await page.keyboard.press('Enter')
  await request
  assert.deepEqual(approvals,[[actionId]],'Enter must approve the same suggestion that held focus before the update')
})

test('a removed approval button does not transfer Enter to another task',async t=>{
  const state=sample({suggestions:12})
  const {page,refresh,approvals}=await pageWith(t,state)
  await openDispatches(page)
  const button=page.locator('[data-action=lead-approve][data-id="'+actionId+'"]')
  await button.focus()
  const changed=state.projects[0].coordination.orders[9]
  changed.state=changed.status='running'
  await refresh()
  await button.waitFor({state:'detached'})
  const unexpected=page.waitForRequest(request=>request.url()===origin+'/api/lead',{timeout:350}).catch(()=>undefined)
  await page.keyboard.press('Enter')
  assert.equal(await unexpected,undefined,'Enter must not act on another task when the old control disappears')
  assert.deepEqual(approvals,[])
})

test('returning from a member preserves the scrolled list position',async t=>{
  const {page}=await pageWith(t,sample({members:72}))
  const list=page.locator('#workers .thread-list')
  const member=list.locator('.thread-row[data-id="'+threadId+'"]')
  await member.scrollIntoViewIfNeeded()
  const before=await list.evaluate(el=>el.scrollTop)
  assert.ok(before>500,'the fixture member starts well below the first screen')
  await member.click()
  await page.getByRole('button',{name:'返回子会话列表'}).click()
  const after=await list.evaluate(el=>el.scrollTop)
  assert.ok(Math.abs(after-before)<=2,'member list scroll offset changed from '+before+' to '+after)
})

async function twoFrames(page) {
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
}
async function position(log) {
  return log.evaluate(el=>{
    const bounds=el.getBoundingClientRect()
    if(!bounds.width || !bounds.height) throw Error('The timeline must be visible to measure its first row')
    const rows=Array.from(el.querySelectorAll(':scope > .note, :scope > .exchange-entry'))
    const index=rows.findIndex(row=>{
      const rect=row.getBoundingClientRect()
      return rect.height>0 && rect.bottom>bounds.top+1 && rect.top<bounds.bottom
    })
    if(index<0) throw Error('No visible timeline message')
    return {index,id:rows[index].dataset.entry}
  })
}
for (const side of ['Coordinator','member']) {
  test('narrowing the window keeps the first visible '+side+' message',async t=>{
    const member=side==='member'
    const {page}=await pageWith(t,sample({members:member?12:0,history:104}))
    if(member) await page.locator('#workers .thread-row[data-id="'+threadId+'"]').click()
    const log=page.locator(member?'#workers .timeline':'#timeline')
    const anchor=member?'member-history-76':'user-fixture-76'
    const row=log.locator('[data-entry="'+anchor+'"]')
    await row.evaluate(item=>{
      const parent=item.parentElement
      parent.scrollTop+=item.getBoundingClientRect().top-parent.getBoundingClientRect().top-4
    })
    await twoFrames(page)
    const before=await position(log)
    assert.equal(before.id,anchor)
    await page.setViewportSize({width:member?320:390,height:520})
    await twoFrames(page)
    const after=await position(log)
    assert.ok(Math.abs(after.index-before.index)<=1,'first visible row changed from '+before.id+' to '+after.id)
  })
}
