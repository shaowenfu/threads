// Offline Chromium fixture. All browser requests are intercepted locally.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
const origin='http://localhost:43176'
const assets=['/style.css','/lead-work.css','/lead-work.js','/localization.js','/locale-en.js']
const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/lead-work.css">
<div id="lead-goals"></div><div id="lead-work"></div>
<section id="fixture-dispatch" hidden>
  <details class="brief-steps"><summary>任务进度与依赖</summary>
    <p class="lead-work-next" hidden></p>
    <ol class="lead-work-steps" aria-label="任务进度清单"></ol>
  </details>
</section>
<textarea aria-label="右栏私聊">一段独立私聊草稿</textarea>
<script type="module">
  import {renderBriefSteps,renderWork} from '/lead-work.js'
  const makeStep=(key,status,stage,after=[],blockedBy)=>({id:'id-'+key,key,status,stage,after,blockedBy,turnId:'id-'+key})
  const steps=[
    makeStep('inventory','accepted','accepted'),
    makeStep('review','accepted','attention'),
    makeStep('delivery','queued','waiting',['review'],'review'),
    makeStep('cancelled','cancelled','closed'),
    ...Array.from({length:20},(_,i)=>makeStep('slot-'+i,i===0?'queued':'running','active')),
  ]
  const empty={total:0,accepted:0,active:0,attention:0,waiting:0,closed:0,steps:[]}
  const projects={
    current:{id:'current',name:'工作项目',mode:'work',lead:{active:true,connected:true,conversation:'lead-main'},
      coordination:{work:{total:24,accepted:1,active:20,attention:1,waiting:1,closed:1,steps,
        next:{key:'review',action:'复核前置交付及本次结果'}},
        orders:steps.map((step,i)=>({id:step.id,key:step.key,turnId:step.turnId,
          job:{title:['库存核对','复核候选','交付补丁','已关闭样例','第一项排队任务'][i]||'合成工作 '+i},
          ...(i===1?{basisChanged:true,reason:'前置样例已修改'}:{})}))}},
    create:{id:'create',name:'刚新建的项目',mode:'create',lead:{active:true,conversation:'lead-create'},
      coordination:{work:empty,orders:[]}},
    closed:{id:'closed',name:'全已关闭的项目',mode:'create',lead:{active:true,conversation:'lead-closed'},
      coordination:{work:{...empty,total:1,closed:1,steps:[steps[3]]},orders:[]}},
    native:{id:'native',name:'原生主会话',mode:'work',lead:{active:false,conversation:'lead-native'},
      coordination:{work:empty,orders:[]}},
  }
  let selected=projects.current
  window.calls=[]
  window.jumps=[]
  const container=document.querySelector('#lead-work')
  const dispatch=document.querySelector('#fixture-dispatch')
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
    renderBriefSteps(dispatch.firstElementChild,selected)
  }
  window.choose=(id)=>{selected=projects[id];dispatch.hidden=true;dispatch.firstElementChild.open=false;render()}
  window.showProgress=()=>{selected.mode='work';render()}
  window.settle=()=>{Object.assign(selected.coordination.projectPause,{stamp:'queue-initial',settling:false,users:4,reports:5});render()}
  window.changePause=()=>{Object.assign(selected.coordination.projectPause,{stamp:'queue-updated',users:6});render()}
  window.pauseAccount=()=>{selected.lead.hold='请核对账号';selected.lead.connected=false;render()}
  window.accountHold=()=>selected.lead.hold
  window.addWork=()=>{
    const step=makeStep('new-slot','queued','active')
    selected.coordination.work={...selected.coordination.work,total:25,active:21,steps:[step,...steps]}
    selected.coordination.orders.push({id:step.id,key:step.key,turnId:step.turnId,job:{title:'新增排队任务'}})
    render()
  }
  container.addEventListener('click',event=>{
    if(event.target.closest('[data-action=dispatches]')) dispatch.hidden=false
  })
  dispatch.addEventListener('click',event=>{
    const jump=event.target.closest('[data-action=result]')
    if(jump) window.jumps.push({id:jump.dataset.id,entry:jump.dataset.entry})
  })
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
  const panel=page.getByRole('region',{name:'工作进度',exact:true})
  const progress=panel.getByRole('progressbar',{name:'任务验收进度'})
  const summary=panel.locator('summary')
  const dispatch=page.locator('#fixture-dispatch')
  const list=dispatch.getByRole('list',{name:'任务进度清单'})
  const showSteps=async()=>{
    await panel.getByRole('button',{name:'查看派单详情',exact:true}).click()
    await dispatch.getByText('任务进度与依赖',{exact:true}).click()
  }
  const pause=panel.getByRole('button',{name:'暂停项目',exact:true})
  const review=panel.getByRole('button',{name:'核对并继续',exact:true})
  const dialog=page.getByRole('dialog',{name:'核对并继续项目'})
  const confirm=dialog.getByRole('button',{name:'确认继续',exact:true})
  const calls=()=>page.evaluate(()=>window.calls)
  const choose=id=>page.evaluate(value=>window.choose(value),id)

  await summary.getByText('已验收 1 / 24',{exact:true}).waitFor()
  assert.equal(await progress.getAttribute('value'),'1')
  assert.equal(await progress.getAttribute('max'),'24')
  assert.equal(await list.isVisible(),false)
  await summary.focus()
  await summary.press('Enter')
  await panel.getByText('已安排 20 · 需处理 1 · 等待依赖 1 · 已关闭 1',{exact:true}).waitFor()
  await showSteps()
  await dispatch.getByText('下一步 · 复核候选 · 复核前置交付及本次结果',{exact:true}).waitFor()
  const invalid=list.locator('[data-step="id-review"]')
  assert.match(await invalid.innerText(),/需处理.*前置交付已变化.*前置样例已修改/su)
  await list.locator('[data-step="id-delivery"]').getByText(/受阻于 复核候选.*依赖 复核候选/u).waitFor()
  await list.locator('[data-step="id-slot-0"]').getByText('排队中',{exact:true}).waitFor()
  await invalid.getByRole('button',{name:'查看原派单 · 复核候选'}).click()
  assert.deepEqual(await page.evaluate(()=>window.jumps),[{id:'current',entry:'turn-id-review'}])

  const jump=list.getByRole('button',{name:'查看原派单 · 合成工作 16'})
  await jump.focus()
  await list.evaluate(el=>{
    const row=el.querySelector('[data-step=id-slot-12]')
    el.scrollTop += row.getBoundingClientRect().top-el.getBoundingClientRect().top+1
  })
  const firstVisible=()=>list.evaluate(el=>{
    const top=el.getBoundingClientRect().top
    return [...el.children].find(row=>row.getBoundingClientRect().bottom>top)?.dataset.step
  })
  const anchor=await firstVisible()
  assert.equal(anchor,'id-slot-12')
  await page.evaluate(()=>window.addWork())
  assert.equal(await firstVisible(),anchor)
  assert.equal(await jump.evaluate(el=>el===document.activeElement),true)

  await page.evaluate(()=>{window.failNext=true})
  await pause.click()
  await panel.getByRole('alert').getByText('模拟保存失败，请重试。',{exact:true}).waitFor()
  await pause.click()
  await panel.getByText(/等待当前主请求落定/u).waitFor()
  assert.equal(await review.isDisabled(),true)
  assert.equal(await dialog.isVisible(),false)
  assert.deepEqual(await calls(),Array(2).fill({project:'current',conversation:'lead-main',type:'holdProject',data:{}}))
  assert.equal(await page.getByLabel('右栏私聊').inputValue(),'一段独立私聊草稿')

  await page.evaluate(()=>window.settle())
  await review.click()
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
  await review.click()
  assert.deepEqual((await dialogCounts())[0],['待处理用户消息','6'])
  await dialog.getByText(/主账号的暂停和连接状态仍生效/u).waitFor()
  await confirm.click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(await page.evaluate(()=>window.accountHold()),'请核对账号')
  assert.deepEqual((await calls()).at(-1),{project:'current',conversation:'lead-main',
    type:'continueProject',data:{stamp:'queue-updated',confirm:true}})

  await choose('closed')
  await summary.getByText('已验收 0 / 1',{exact:true}).waitFor()
  assert.equal(await progress.getAttribute('value'),'0')
  await choose('create')
  assert.equal(await panel.isVisible(),false)
  await page.evaluate(()=>window.showProgress())
  await summary.getByText('暂无任务',{exact:true}).waitFor()
  await pause.click()
  await page.evaluate(()=>window.settle())
  await review.click()
  const before=(await calls()).length
  await choose('native')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await panel.isVisible(),false)
  assert.equal((await calls()).length,before)

  await choose('current')
  await page.setViewportSize({width:320,height:550})
  assert.equal(await panel.evaluate(el=>el.getBoundingClientRect().width<=innerWidth && el.getBoundingClientRect().height<52),true)
  await summary.click()
  await showSteps()
  assert.equal(await list.evaluate(el=>el.clientHeight<=110 && el.scrollHeight>el.clientHeight),true)
  await pause.click()
  await page.evaluate(()=>window.settle())
  await review.click()
  assert.equal(await dialog.evaluate(el=>{
    const rect=el.getBoundingClientRect()
    return rect.left>=0 && rect.right<=innerWidth && rect.bottom<=innerHeight
  }),true)
  assert.deepEqual(unexpected,[])
  assert.deepEqual(errors,[])
  console.log('Offline work progress, queue confirmation and narrow layout checks passed.')
} finally {
  await browser.close()
}
