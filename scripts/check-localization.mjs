// Runs the real web UI against offline, in-memory responses.
import assert from 'node:assert/strict'
import {openOptions,openSettings} from './check-dispatch-panel.mjs'
import {readFile} from 'node:fs/promises'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
const origin='http://localhost:43173'
const assets=new URL('../apps/web/src/',import.meta.url)
const vendors={
  '/vendor/marked.js':new URL('marked.umd.js',import.meta.resolve('marked')),
  '/vendor/purify.js':new URL('purify.min.js',import.meta.resolve('dompurify')),
  '/vendor/highlight.js':new URL(import.meta.resolve('@highlightjs/cdn-assets/highlight.min.js')),
  '/vendor/katex.js':new URL('katex.min.js',import.meta.resolve('katex')),
}
const projectName='搜索 <合成项目>'
const memberName='复制原文'
const body='保存设置\n\n`/sample/原文.ts`'
const now=Date.now()
const project={id:'example',name:projectName,path:'/sample/合成项目',environment:'Fixture',mode:'create',
  threads:[{id:'worker',title:memberName,status:'open',provider:'claude-cli',sessionId:'fixture-session',
    confirmed:true,userSettings:false,model:'default',effort:'default',execution:'review',lifecycle:'working',lastDelivery:'running',createdAt:now}],
  messages:[
    {id:'direct',threadId:'worker',kind:'prompt',text:'正在恢复原会话',source:'member-chat',provider:'claude-cli',
      sessionName:'MiniMax-M4 · 默认等级',createdAt:now,delivery:'running'},
    {id:'activity-direct',threadId:'worker',kind:'activity',createdAt:now+1,
      activity:{status:'running',startedAt:now,steps:[{kind:'agent',text:'正在恢复原会话'}]}},
  ],
  coordinationVersion:5,lead:{active:true,connected:true,version:1,agents:['codex-cli'],shareResources:true,probeCodex:true,
    conversation:'lead-fixture',provider:'openrouter',profileId:'fixture-profile',model:'fixture/model',effort:'default',policy:'cli',maxParallel:2},
  coordination:{turns:[{id:'note',conversation:'lead-fixture',model:'fixture/model',status:'completed',input:body,created:now,updated:now}],orders:[],proposals:[],noticeIds:[],
    resources:{asOf:now,agents:{'codex-cli':{agent:'codex-cli',availability:'available',modelSource:'app-server',
      models:[{id:'fixture-model',kind:'listed',efforts:['medium']}],
      quota:{status:'known',scope:'account',windows:[{scope:'primary',usedPercent:55}]}}}}},
  brief:{seq:1,tasks:[],inbox:[]}}
const state={version:1,leadRevision:1,projects:[],
  claudeCli:{profile:false,models:['default','sonnet'],efforts:['default','medium']}}
const calls=[],errors=[],unexpected=[]
try {
  const page=await browser.newPage({viewport:{width:1280,height:850}})
  page.setDefaultTimeout(5000)
  await page.addInitScript(()=>{
    window.EventSource=class {}
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.clipboardFixture=value}}})
  })
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if(url.origin!==origin) {
      unexpected.push(url.href)
      return route.abort()
    }
    if(url.pathname==='/api/state') return route.fulfill({json:state})
    if(url.pathname==='/api/lead/accounts') {
      return route.fulfill({json:{accounts:[{profileId:'fixture-profile',provider:'openrouter',
        canInfer:true,models:[{id:'fixture/model',efforts:['medium']}]}]}})
    }
    if(url.pathname==='/api/action' && route.request().method()==='POST') {
      const action=route.request().postDataJSON()
      calls.push(action)
      if(action.type==='createProject') {
        state.projects.push(project)
      } else if(action.type==='deleteProject' && action.projectId===project.id && action.name===projectName) {
        if (calls.filter(a=>a.type==='deleteProject').length===1) {
          return route.fulfill({status:409,json:{error:'项目名称必须完全一致，请重新确认。'}})
        }
        state.projects=[]
      } else assert.fail('Unexpected mutation '+action.type)
      state.version++
      return route.fulfill({json:{id:project.id}})
    }
    if(vendors[url.pathname]) return route.fulfill({contentType:'text/javascript',body:await readFile(vendors[url.pathname])})
    const file=url.pathname==='/'?'index.html':url.pathname.slice(1)
    const type={js:'text/javascript',css:'text/css',html:'text/html; charset=utf-8',svg:'image/svg+xml'}[file.split('.').at(-1)]
    if(!type || !/^[a-z-]+\.(?:css|html|js|svg)$/u.test(file)) {
      unexpected.push(url.pathname)
      return route.abort()
    }
    return route.fulfill({contentType:type,body:await readFile(new URL(file,assets))})
  })

  const modal=page.getByRole('dialog')
  const button=name=>modal.getByRole('button',{name,exact:true})
  const assertLanguage=async value=>{
    await page.waitForFunction(lang=>document.documentElement.lang===lang, value)
    assert.equal(await page.evaluate(()=>localStorage.getItem('threads-interface-language')),value)
  }
  const assertFits=async width=>{
    const viewport=await page.evaluate(()=>({width:innerWidth,
      body:document.documentElement.scrollWidth,dialog:document.querySelector('dialog[open]')?.getBoundingClientRect().width}))
    assert.equal(viewport.width,width)
    assert.ok(viewport.body<=width,JSON.stringify(viewport))
    if(viewport.dialog!==undefined) assert.ok(viewport.dialog<=width,JSON.stringify(viewport))
  }
  await page.goto(origin)
  await page.getByRole('heading',{name:'开始一个项目'}).waitFor()
  assert.equal(await page.locator('html').getAttribute('lang'),'zh-CN')
  await page.getByRole('button',{name:'界面语言'}).click()
  await button('English').click()
  await assertLanguage('en')
  await page.getByRole('heading',{name:'Start a project'}).waitFor()
  await page.getByText('English / Chinese',{exact:true}).waitFor()
  await page.reload()
  await assertLanguage('en')
  await page.getByRole('button',{name:'New project',exact:true}).first().click()
  await modal.getByLabel('Project name',{exact:true}).fill(projectName)
  await button('Create project').click()
  await modal.waitFor({state:'hidden'})
  assert.equal(calls.at(-1).name,projectName)
  await page.locator('#breadcrumb').getByText(projectName,{exact:true}).waitFor()
  await page.locator('.thread-row[data-id=worker]').getByText(memberName,{exact:true}).waitFor()

  // The conversation stays unobstructed at every pane width. Only opening
  // the menu exposes configuration and resource links.
  assert.equal(await page.locator('#brief-button, .project-brief, .lead-overview').count(),0)
  for (const width of [320,360,400,505,550,650,750,860,1280]) {
    await page.setViewportSize({width,height:750})
    const menu=await openOptions(page)
    await menu.getByRole('button',{name:'Member models and limits'}).waitFor()
    const overflows=await menu.locator('.coordinator-options').evaluate(panel=>{
      const bounds=panel.getBoundingClientRect()
      const problems=[]
      if(bounds.left<0 || bounds.right>innerWidth || bounds.bottom>innerHeight) problems.push('panel')
      for(const button of panel.querySelectorAll('button')) {
        if(!button.getClientRects().length) continue
        const range=document.createRange()
        range.selectNodeContents(button)
        const text=range.getBoundingClientRect(), box=button.getBoundingClientRect()
        if(box.left<bounds.left-1 || box.right>bounds.right+1 || text.left<box.left-1 || text.right>box.right+1)
          problems.push([button.textContent,box.left,text.left,box.right,text.right])
      }
      return problems
    })
    assert.deepEqual(overflows,[],String(width))
    await page.keyboard.press('Escape')
    assert.equal(await menu.evaluate(el=>el.open),false)
  }

  await page.locator('[data-entry="user-note"]').getByRole('button',{name:'Copy original'}).click()
  await page.getByText('Copied',{exact:true}).waitFor()
  assert.equal(await page.evaluate(()=>window.clipboardFixture),body)
  await (await openOptions(page)).getByRole('button',{name:'Member models and limits'}).click()
  await modal.getByRole('heading',{name:'Member models and limits'}).waitFor()
  await modal.getByText('Account-wide limits',{exact:true}).waitFor()
  await modal.getByText('55% used, 45% remaining',{exact:true}).waitFor()
  await assertFits(1280)
  await button('Close').click()

  await openSettings(page)
  await modal.getByRole('heading',{name:'Model settings'}).waitFor()
  assert.equal(await modal.locator('#lead-policy').isVisible(),false)
  await modal.getByText('Add or manage members',{exact:true}).click()
  await modal.getByText('More permissions and settings',{exact:true}).click()
  await modal.getByText('Automatically run CLI tasks within granted permissions',{exact:true}).waitFor({state:'attached'})
  await modal.getByText('Project tests that may run automatically in isolated copies',{exact:true}).waitFor()
  await modal.getByText('Let the Coordinator review new CLI tasks and continue eligible planned follow-up work',{exact:true}).waitFor()
  await modal.locator('select#lead-policy').selectOption('confirm')
  assert.equal(await modal.locator('[data-cli-policy]').isVisible(),false)
  await modal.locator('select#lead-policy').selectOption('cli')
  assert.equal(await modal.locator('[data-cli-policy]').isVisible(),true)
  await button('Close').click()

  await page.locator('.thread-row[data-id=worker]').click()
  const direct=page.locator('[data-entry="direct"]')
  await direct.getByText('正在恢复原会话',{exact:true}).waitFor()
  await direct.getByText('Claude Code CLI · MiniMax-M4 · Default effort',{exact:true}).waitFor()
  await page.locator('[data-entry="activity-direct"] .activity-step').getByText('Resuming the original session',{exact:true}).waitFor({state:'attached'})
  await page.getByRole('button',{name:'Set member model'}).click()
  await modal.getByRole('checkbox',{name:'Use local Claude Code user settings'}).waitFor()
  assert.ok((await modal.locator('#profile-warning').textContent()).includes('~/.claude/settings.json'))
  await button('Close').click()

  const nativeDraft='发送给 Coordinator <保留原稿>'
  await page.locator('#write textarea').fill(nativeDraft)
  const settings=async value=>{
    const nav=page.locator('#sidebar')
    if(!await nav.isVisible()) await page.locator('.show-left').click()
    await nav.getByRole('button',{name:value,exact:true}).click()
  }
  await settings('Settings')
  await modal.getByText('Interface language',{exact:true}).waitFor()
  assert.equal(await button('English').getAttribute('aria-pressed'),'true')
  await page.setViewportSize({width:320,height:750})
  await assertFits(320)
  await button('简体中文').click()
  await assertLanguage('zh-CN')
  assert.equal(await page.locator('#write textarea').inputValue(),nativeDraft)
  await settings('设置')
  await modal.getByText('界面语言',{exact:true}).waitFor()
  await assertFits(320)
  await button('English').click()
  await assertLanguage('en')

  await page.setViewportSize({width:1280,height:850})
  await page.locator('#projects .project-row').getByRole('button',{name:'Project settings'}).click()
  await button('Delete project').click()
  const name=modal.locator('input[name=name]')
  await name.fill(projectName+' extra')
  await button('Confirm deletion').click()
  await modal.getByRole('alert').getByText('Enter the full project name.').waitFor()
  assert.equal(calls.filter(a=>a.type==='deleteProject').length,0)
  await name.fill(projectName)
  await button('Confirm deletion').click()
  await modal.getByRole('alert').getByText('Enter the project name exactly and confirm again.').waitFor()
  await button('Confirm deletion').click()
  await modal.waitFor({state:'hidden'})
  await page.getByRole('heading',{name:'Start a project'}).waitFor()
  assert.equal(calls.at(-1).name,projectName)
  assert.deepEqual(errors,[])
  assert.deepEqual(unexpected,[])
  console.log('Offline language switching, preference recovery, draft and copy fidelity, project deletion, resources, and 320px layout passed.')
} finally {
  await browser.close()
}
