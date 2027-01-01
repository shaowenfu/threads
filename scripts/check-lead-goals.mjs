// Offline Chromium check. Every browser request is fulfilled by the fixture.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
const origin='http://localhost:43174'
const assets=['/style.css','/lead-goals.css','/lead-goals.js','/localization.js','/locale-en.js']
const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/lead-goals.css">
<div id="goals"></div><textarea id="main-draft" aria-label="主会话草稿">另一条未发送的主会话草稿</textarea>
<script type="module">
  import {renderGoals} from '/lead-goals.js'
  const empty = {version:0,goal:'',constraints:'',acceptance:'',updated:0}
  const stamp = Date.UTC(2026,0,2,8,30)
  const oldGoal = {version:1,goal:'先核对一个样例',constraints:'只读',acceptance:'保留报告',updated:stamp}
  const snapshots = {
    new:{id:'new',name:'空白项目',lead:{active:true,conversation:'new-1'},coordination:{guide:empty}},
    established:{id:'established',name:'既有项目',lead:{active:true,conversation:'existing-1'},coordination:{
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
  }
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
  const panel=page.getByRole('region',{name:'项目要求'})
  const modal=page.getByRole('dialog',{name:'固定项目要求'})
  const goal=modal.getByLabel('目标',{exact:true})
  const constraints=modal.getByLabel('不得违反的约束',{exact:true})
  const acceptance=modal.getByLabel('验收条件',{exact:true})
  const save=modal.getByRole('button',{name:'保存要求'})
  const version=modal.getByLabel('载入版本')
  const load=modal.getByRole('button',{name:'载入草稿'})
  const status=modal.getByRole('status')
  const summary=panel.locator('summary')
  const requests=()=>page.evaluate(()=>window.requests)
  const show=name=>page.evaluate(value=>window.showProject(value),name)
  const open=()=>panel.getByRole('button',{name:/^(设置|编辑)要求$/u}).click()

  await summary.getByText('未设置',{exact:true}).waitFor()
  await summary.focus()
  await summary.press('Enter')
  await panel.getByText('暂无固定要求',{exact:true}).waitFor()
  await open()
  assert.equal(await goal.evaluate(node=>node===document.activeElement),true)
  assert.equal(await save.isDisabled(),true)
  assert.deepEqual(await Promise.all([goal,constraints,acceptance].map(field=>field.getAttribute('maxlength'))),['600','1600','800'])
  await modal.getByText(/从下一轮起，当前项目的当前主模型对话会收到/u).waitFor()
  await modal.getByText(/在途成员会继续执行/u).waitFor()

  const literal='<img src="https://fixture.invalid/no-load"> 目标'
  const longGoal='😀'.repeat(300)
  await goal.fill(longGoal)
  assert.equal((await goal.inputValue()).length,600)
  // Scripted input can exceed maxlength, so the save handler must guard too.
  await goal.evaluate(el=>{
    el.value+='😀'
    el.dispatchEvent(new Event('input',{bubbles:true}))
  })
  assert.equal(await save.isDisabled(),true)
  await goal.fill(literal)
  await constraints.fill('保留原格式\n逐项核对')
  await acceptance.fill('比对两组结果')
  await page.keyboard.press('Escape')
  await modal.waitFor({state:'hidden'})
  assert.equal(await panel.getByRole('button',{name:'设置要求'}).evaluate(node=>node===document.activeElement),true)
  await open()
  assert.equal(await goal.inputValue(),literal)
  await save.click()
  await modal.waitFor({state:'hidden'})
  assert.deepEqual(await requests(),[{projectId:'new',conversation:'new-1',type:'saveGuide',data:{
    goal:literal,constraints:'保留原格式\n逐项核对',acceptance:'比对两组结果',guideVersion:0,confirm:true,
  }}])
  assert.equal(await panel.locator('details').evaluate(el=>el.open),true)
  await panel.getByText(literal,{exact:true}).waitFor()
  assert.equal(await panel.locator('img').count(),0)
  assert.equal(await page.getByLabel('主会话草稿').inputValue(),'另一条未发送的主会话草稿')

  await show('established')
  await open()
  await goal.fill('既有项目未保存的草稿')
  await show('newAccount')
  await modal.waitFor({state:'hidden'})
  await open()
  assert.equal(await goal.inputValue(),'')
  await goal.fill('新账号的独立草稿')
  await show('established')
  await modal.waitFor({state:'hidden'})
  await open()
  assert.equal(await goal.inputValue(),'既有项目未保存的草稿')
  await page.evaluate(()=>window.updateGuide({version:3,goal:'另一标签页的新版本'}))
  await status.getByText(/当前要求已更新/u).waitFor()
  assert.equal(await goal.inputValue(),'既有项目未保存的草稿')
  assert.equal(await save.isDisabled(),true)
  await version.selectOption('3')
  await load.press('Enter')
  assert.equal(await goal.inputValue(),'另一标签页的新版本')
  await version.selectOption('1')
  await load.click()
  assert.equal(await goal.inputValue(),'先核对一个样例')
  assert.equal(await constraints.inputValue(),'只读')
  await status.getByText(/已载入 v1/u).waitFor()
  assert.equal((await requests()).length,1)

  await page.evaluate(()=>{window.failNext=true})
  await save.click()
  await modal.getByRole('alert').getByText('模拟暂时无法保存。',{exact:true}).waitFor()
  assert.equal(await goal.inputValue(),'先核对一个样例')
  await save.click()
  await modal.waitFor({state:'hidden'})
  assert.deepEqual((await requests()).slice(-2).map(row=>row.data),Array(2).fill({
    goal:'先核对一个样例',constraints:'只读',acceptance:'保留报告',guideVersion:3,confirm:true,
  }))

  await page.setViewportSize({width:320,height:550})
  await open()
  const fit=await modal.evaluate(el=>{
    const body=el.querySelector('.lead-goals-body')
    const footer=el.querySelector('footer').getBoundingClientRect()
    const bounds=el.getBoundingClientRect()
    return {modal:bounds.left>=0 && bounds.right<=innerWidth && bounds.bottom<=innerHeight,
      scrollBody:body.scrollHeight>body.clientHeight,bodyFits:body.scrollWidth<=body.clientWidth,
      footer:footer.bottom<=innerHeight && footer.right<=innerWidth}
  })
  assert.deepEqual(fit,{modal:true,scrollBody:true,bodyFits:true,footer:true})
  await goal.fill('')
  await constraints.fill('')
  await acceptance.fill('   ')
  await save.click()
  const keep=modal.getByRole('button',{name:'继续编辑'})
  const clear=modal.getByRole('button',{name:'确认清空'})
  assert.equal((await requests()).length,3)
  assert.equal(await keep.evaluate(node=>node===document.activeElement),true)
  await keep.press('Enter')
  assert.equal(await clear.isVisible(),false)
  assert.equal((await requests()).length,3)
  await save.click()
  await clear.click()
  await modal.waitFor({state:'hidden'})
  assert.deepEqual((await requests()).at(-1),{projectId:'established',conversation:'existing-1',
    type:'saveGuide',data:{goal:'',constraints:'',acceptance:'',guideVersion:4,confirm:true}})

  await show('newAccount')
  await open()
  assert.equal(await goal.inputValue(),'新账号的独立草稿')
  await show('disabled')
  await modal.waitFor({state:'hidden'})
  assert.equal(await panel.count(),0)
  assert.deepEqual(unexpected,[])
  assert.deepEqual(errors,[])
  console.log('Offline project requirements, draft isolation, version history, clearing and layout checks passed.')
} finally {
  await browser.close()
}
