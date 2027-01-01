// Offline Chromium fixture. All browser requests are intercepted locally.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {openOptions} from './check-dispatch-panel.mjs'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
const origin='http://localhost:43176'
const assets=['/style.css','/lead-work.css','/lead-work.js','/localization.js','/locale-en.js']
const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/lead-work.css">
<details id="conversation-options">
  <summary>对话选项</summary><div class="coordinator-options"><div id="lead-work"></div></div>
</details>
<textarea aria-label="右栏私聊">一段独立私聊草稿</textarea>
<script type="module">
  import {renderWork} from '/lead-work.js'
  const projects={
    current:{id:'current',name:'工作项目',lead:{active:true,connected:true,conversation:'lead-main'},coordination:{}},
    create:{id:'create',name:'刚新建的项目',lead:{active:true,conversation:'lead-create'},coordination:{}},
    native:{id:'native',name:'原生主会话',lead:{active:false,conversation:'lead-native'},coordination:{}},
  }
  let selected=projects.current
  window.calls=[]
  const container=document.querySelector('#lead-work')
  const menu=container.closest('details')
  menu.addEventListener('click',event=>{if(event.target.closest('button')) menu.open=false})
  function render() {
    renderWork(container,selected,async (project,type,data)=>{
      window.calls.push({project:project.id,conversation:project.lead.conversation,type,data})
      if(window.failNext) {
        window.failNext=false
        throw Error('模拟保存失败，请重试。')
      }
      if(type==='holdProject') {
        project.coordination.projectPause={since:1700000000000,stamp:null,settling:true,users:0,reports:0,
          approved:1,scheduled:2,suggestions:3}
      } else if(type==='continueProject') {
        delete project.coordination.projectPause
      } else throw Error('Unexpected action '+type)
      render()
    })
  }
  window.choose=(id)=>{selected=projects[id];menu.open=false;render()}
  window.settle=()=>{Object.assign(selected.coordination.projectPause,{stamp:'queue-initial',settling:false,users:4,reports:5});render()}
  window.changePause=()=>{Object.assign(selected.coordination.projectPause,{stamp:'queue-updated',users:6});render()}
  window.pauseAccount=()=>{selected.lead.hold='请核对账号';selected.lead.connected=false;render()}
  window.accountHold=()=>selected.lead.hold
  render()
</script></html>`

try {
  const page=await browser.newPage({viewport:{width:1280,height:800}})
  const unexpected=[],errors=[]
  page.setDefaultTimeout(10_000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if(url.origin===origin && !url.search) {
      if (url.pathname==='/') return route.fulfill({contentType:'text/html',body:html})
      if (assets.includes(url.pathname)) return route.fulfill({
        contentType:url.pathname.endsWith('.js')?'text/javascript':'text/css',
        body:await readFile(new URL('../apps/web/src'+url.pathname,import.meta.url)),
      })
    }
    unexpected.push(url.href)
    return route.abort()
  })
  await page.goto(origin)
  const panel=page.locator('#lead-work')
  const pause=panel.getByRole('button',{name:'暂停项目',exact:true})
  const resume=panel.getByRole('button',{name:'恢复项目',exact:true})
  const dialog=page.getByRole('dialog',{name:'核对并继续项目'})
  const confirm=dialog.getByRole('button',{name:'确认继续',exact:true})
  const calls=()=>page.evaluate(()=>window.calls)
  const choose=id=>page.evaluate(value=>window.choose(value),id)
  const pick=async item=>{await openOptions(page);await item.click()}

  await openOptions(page)
  assert.equal(await panel.getByRole('button').count(),1)
  assert.equal(await panel.locator('progress, summary, [data-action=dispatches]').count(),0)
  await page.evaluate(()=>{window.failNext=true})
  await pick(pause)
  await openOptions(page)
  await panel.getByRole('alert').getByText('模拟保存失败，请重试。',{exact:true}).waitFor()
  await pick(pause)
  await openOptions(page)
  await panel.getByText(/等待当前主请求落定/u).waitFor()
  assert.equal(await resume.isDisabled(),true)
  assert.equal(await dialog.isVisible(),false)
  assert.deepEqual(await calls(),Array(2).fill({project:'current',conversation:'lead-main',type:'holdProject',data:{}}))
  assert.equal(await page.getByLabel('右栏私聊').inputValue(),'一段独立私聊草稿')

  await page.evaluate(()=>window.settle())
  await pick(resume)
  assert.equal(await dialog.getByRole('button',{name:'取消'}).evaluate(el=>el===document.activeElement),true)
  const dialogCounts=()=>dialog.locator('dl > div').evaluateAll(pairs=>pairs.map(row=>[...row.children].map(el=>el.textContent)))
  assert.deepEqual(await dialogCounts(),[
    ['待处理用户消息','4'],['待汇总事件','5'],['已确认待派单','1'],['待投递派单','2'],['待确认建议','3'],
  ])
  await page.evaluate(()=>window.changePause())
  await dialog.getByText(/待处理内容已变化/u).waitFor()
  assert.equal(await confirm.isDisabled(),true)
  await dialog.locator('form').evaluate(form=>form.requestSubmit())
  assert.equal((await calls()).length,2)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await page.evaluate(()=>window.pauseAccount())
  await pick(resume)
  assert.deepEqual((await dialogCounts())[0],['待处理用户消息','6'])
  await dialog.getByText(/主账号的暂停和连接状态仍生效/u).waitFor()
  await confirm.click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(await page.evaluate(()=>window.accountHold()),'请核对账号')
  assert.deepEqual((await calls()).at(-1),{project:'current',conversation:'lead-main',
    type:'continueProject',data:{stamp:'queue-updated',confirm:true}})

  await choose('create')
  await pick(pause)
  await page.evaluate(()=>window.settle())
  await pick(resume)
  const before=(await calls()).length
  await choose('native')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await panel.isVisible(),false)
  assert.equal((await calls()).length,before)

  await choose('current')
  await page.setViewportSize({width:320,height:550})
  await openOptions(page)
  assert.equal(await panel.evaluate(el=>el.getBoundingClientRect().width<=innerWidth && el.getBoundingClientRect().height<52),true)
  await pick(pause)
  await page.evaluate(()=>window.settle())
  await pick(resume)
  assert.equal(await dialog.evaluate(el=>{
    const rect=el.getBoundingClientRect()
    return rect.left>=0 && rect.right<=innerWidth && rect.bottom<=innerHeight
  }),true)
  assert.deepEqual(unexpected,[])
  assert.deepEqual(errors,[])
  console.log('Offline work menu, queue confirmation and narrow layout checks passed.')
} finally {
  await browser.close()
}
