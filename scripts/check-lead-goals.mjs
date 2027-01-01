// Offline Chromium check. Every browser request is fulfilled by the fixture.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
const origin='http://localhost:43174'
const assets=['/style.css','/lead-goals.css','/lead-goals.js','/project-background.js','/localization.js','/locale-en.js']
const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/lead-goals.css">
<div id="goals"></div><textarea id="main-draft" aria-label="主会话草稿">另一条未发送的主会话草稿</textarea>
<script type="module">
  import {renderGoals} from '/lead-goals.js'
  import {renderBackground} from '/project-background.js'
  const empty = {version:0,goal:'',constraints:'',acceptance:'',updated:0}
  const stamp = Date.UTC(2026,0,2,8,30)
  const literal='<img src="https://fixture.invalid/no-load"> 目标'
  const oldGoal = {version:1,goal:literal,constraints:'只读',acceptance:'保留报告',updated:stamp}
  const snapshots = {
    new:{id:'new',name:'空白项目',projectBackground:true,lead:{active:true,conversation:'new-1'},coordination:{guide:empty}},
    established:{id:'established',name:'既有项目',projectBackground:true,lead:{active:true,conversation:'existing-1'},coordination:{
      guide:{version:2,goal:'核对当前库存',constraints:'不访问外部服务',acceptance:'复算总数',updated:stamp+1000},guideHistory:[oldGoal]}},
    newAccount:{id:'established',name:'既有项目',lead:{active:true,conversation:'existing-2'},coordination:{guide:empty}},
    disabled:{id:'disabled',name:'直连旧项目',lead:{active:false},coordination:{guide:empty}},
  }
  window.requests = []
  let selected
  function render() {
    renderGoals(document.querySelector('#goals'),snapshots[selected],async (project,type,data)=>{
      window.requests.push({projectId:project.id,conversation:project.lead.conversation,type,data})
      if (window.failNext) {
        window.failNext=false
        throw Error('模拟暂时无法保存。')
      }
      const snapshot=Object.values(snapshots).find(item=>item.id===project.id && item.lead.conversation===project.lead.conversation)
      const previous=snapshot.coordination.guide
      const {goal,constraints,acceptance}=data
      snapshot.coordination={guide:{version:previous.version+1,goal,constraints,acceptance,updated:stamp+4000},
        guideHistory:[previous,...(snapshot.coordination.guideHistory||[])]}
      if (snapshots[selected]===snapshot) render()
    })
    const project=snapshots[selected]
    project.coordination.turns ??= []
    renderBackground(document.querySelector('#goals'),project,()=>{})
  }
  window.snapshot = () => snapshots[selected].coordination
  window.showProject = name=>{selected=name;render()}
  window.updateGuide = updated=>{
    const snapshot=snapshots[selected]
    const previous=snapshot.coordination.guide
    snapshot.coordination={guide:{...previous,...updated},guideHistory:[previous,...(snapshot.coordination.guideHistory||[])]}
    render()
  }
  window.showProject('new')
</script></html>`

try {
  const page=await browser.newPage({viewport:{width:1200,height:800}})
  const unexpected=[], errors=[]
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
  const panel=page.locator('#goals .lead-goals')
  const view=panel.getByRole('button',{name:'查看以往说明',exact:true})
  const background=panel.getByRole('button',{name:'项目背景',exact:true})
  const modal=page.getByRole('dialog',{name:'以往说明',exact:true})
  const version=modal.getByLabel('版本',{exact:true})
  const status=modal.getByRole('status')
  const clear=modal.getByRole('button',{name:'清除说明',exact:true})
  const confirm=modal.getByRole('button',{name:'确认清除',exact:true})
  const requests=()=>page.evaluate(()=>window.requests)
  const show=name=>page.evaluate(value=>window.showProject(value),name)
  const literal='<img src="https://fixture.invalid/no-load"> 目标'

  await background.waitFor()
  assert.deepEqual(await panel.getByRole('button').allTextContents(),['项目背景'])
  assert.equal(await view.isVisible(),false)
  assert.equal(await page.locator('.lead-goals-viewer').count(),0)
  assert.equal((await requests()).length,0)

  await show('established')
  await view.click()
  await modal.getByText('核对当前库存',{exact:true}).waitFor()
  await modal.getByText('不访问外部服务',{exact:true}).waitFor()
  await modal.getByText('复算总数',{exact:true}).waitFor()
  assert.equal(await modal.locator('textarea, input, [contenteditable]').count(),0)
  assert.equal(await version.inputValue(),'2')
  await version.selectOption('1')
  await modal.getByText(literal,{exact:true}).waitFor()
  assert.equal(await modal.locator('img').count(),0)
  await page.keyboard.press('Escape')
  await modal.waitFor({state:'hidden'})
  assert.equal(await view.evaluate(node=>node===document.activeElement),true)
  assert.equal((await requests()).length,0)

  await view.click()
  await show('newAccount')
  await modal.waitFor({state:'hidden'})
  assert.equal(await view.isVisible(),false)
  await show('established')
  await view.click()
  await version.selectOption('1')
  await clear.click()
  assert.equal(await version.inputValue(),'2')
  await modal.getByText('核对当前库存',{exact:true}).waitFor()
  assert.equal((await requests()).length,0)
  await page.evaluate(()=>window.updateGuide({version:3,goal:'另一标签页的新版本'}))
  await status.getByText(/说明已更新/u).waitFor()
  assert.equal(await clear.isDisabled(),true)
  assert.equal(await confirm.isVisible(),false)
  await modal.locator('form').evaluate(form=>form.requestSubmit())
  assert.equal((await requests()).length,0)
  await page.keyboard.press('Escape')
  await modal.waitFor({state:'hidden'})

  await page.setViewportSize({width:320,height:550})
  await view.click()
  await modal.getByText('另一标签页的新版本',{exact:true}).waitFor()
  assert.equal(await modal.evaluate(el=>{
    const body=el.querySelector('.lead-goals-body')
    const footer=el.querySelector('footer').getBoundingClientRect()
    const bounds=el.getBoundingClientRect()
    return bounds.left>=0 && bounds.right<=innerWidth && bounds.bottom<=innerHeight &&
      body.scrollWidth<=body.clientWidth && footer.bottom<=innerHeight && footer.right<=innerWidth
  }),true)
  await clear.click()
  const cancel=modal.getByRole('button',{name:'取消',exact:true})
  assert.equal(await cancel.evaluate(node=>node===document.activeElement),true)
  await cancel.press('Enter')
  assert.equal(await confirm.isVisible(),false)
  assert.equal((await requests()).length,0)

  await page.evaluate(()=>{window.failNext=true})
  await clear.click()
  await confirm.click()
  await modal.getByRole('alert').getByText('模拟暂时无法保存。',{exact:true}).waitFor()
  await modal.getByText('另一标签页的新版本',{exact:true}).waitFor()
  await confirm.click()
  await modal.waitFor({state:'hidden'})
  assert.deepEqual(await requests(),Array(2).fill({projectId:'established',conversation:'existing-1',
    type:'saveGuide',data:{goal:'',constraints:'',acceptance:'',guideVersion:3,confirm:true}}))
  const cleared=await page.evaluate(()=>window.snapshot())
  assert.equal(cleared.guide.version,4)
  assert.equal(cleared.guide.goal,'')
  assert.equal(cleared.guideHistory.find(item=>item.version===3).goal,'另一标签页的新版本')
  assert.equal(cleared.guideHistory.find(item=>item.version===1).goal,literal)
  await background.waitFor()
  assert.equal(await view.isVisible(),false)
  assert.equal(await page.getByLabel('主会话草稿').inputValue(),'另一条未发送的主会话草稿')
  await show('disabled')
  assert.equal(await panel.count(),0)
  assert.deepEqual(unexpected,[])
  assert.deepEqual(errors,[])
  console.log('Offline legacy instructions, version conflicts, clearing and layout checks passed.')
} finally {
  await browser.close()
}
