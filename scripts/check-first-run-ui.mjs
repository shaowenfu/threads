// Optional Chromium check. Use an installed Playwright module or set THREADS_UI_PLAYWRIGHT_MODULE.
// THREADS_UI_CHROMIUM can point to a local Chromium executable.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const playwright = process.env.THREADS_UI_PLAYWRIGHT_MODULE || 'playwright'
const {chromium} = await import(playwright).catch(cause => {
  throw new Error('Use an installed Playwright module via THREADS_UI_PLAYWRIGHT_MODULE.', {cause})
})
const origin = 'http://localhost:43170'
const rejectedSteer = '请在这轮补充一个检查条件。'
const steerRejection = '当前轮由 Codex Desktop 单独运行，请在原窗口插话，或改用排队'
const queuedFallback = '把这一条作为下一轮的任务。'
const browser = await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
try {
  const calls = []
  const errors = []
  let capabilitiesAvailable = true
  const state = {version:1, projects:['empty','existing','conflict','stale','notes','error'].map(id => ({
    id, name:id, environment:'Demo', path:['existing','stale'].includes(id) ? '/fixture/' + id : '', threads:[], messages:[]
  }))}
  const page = await browser.newPage({viewport:{width:1280,height:800}})
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const pathname = url.pathname
    const json = (obj, status=200) => route.fulfill({status,json:obj})
    if (pathname === '/api/state') return json(state)
    if (pathname === '/api/events') return route.fulfill({contentType:'text/event-stream',body:': fixture\n\n'})
    if (pathname === '/api/coordinators') return json({sessions:[{id:'fixture-desktop',name:'Existing Desktop fixture',status:'idle'}]})
    if (pathname === '/api/codex-capabilities') {
      if (!capabilitiesAvailable) return json({error:'fixture unavailable'},503)
      return json({models:[
        {model:'gpt-fixture',default:true,efforts:['low','high','xhigh']},
        {model:'gpt-review',default:false,efforts:['low','medium']}
      ],available:true,windows:[{usedPercent:17}],asOf:Date.now()})
    }
    if (pathname === '/api/action' || pathname === '/api/send') {
      const action = route.request().postDataJSON()
      assert.match(action.requestId,/^[\da-f-]{36}$/)
      calls.push({pathname,...action})
      if (action.type === 'createProject') {
        state.projects.push({id:'new',name:action.name,environment:'Demo',path:action.path,threads:[],messages:[]})
        state.version++
        return json({id:'new'})
      }
      const project = state.projects.find(p => p.id === action.projectId)
      assert.ok(project)
      if (action.type === 'sendCoordinator' && project.id === 'existing') {
        if (action.text === rejectedSteer && action.mode === 'steer') return json({error:steerRejection},409)
        if (action.text === queuedFallback && action.mode === 'auto') {
          const id = 'm-' + state.version++
          project.messages.push({id,kind:'prompt',delivery:'scheduled',sessionName:'Desktop fixture',createdAt:Date.now(),text:action.text})
          return json({id,queuedInstead:true})
        }
      }
      if (action.type === 'createCoordinator' && project.id === 'error') return json({error:'目录不存在，请重新选择。'},409)
      if (action.type === 'editProject') project.path = action.path
      else if (action.type === 'createCoordinator') {
        project.coordinator = {managed:true, id:'codex-' + project.id, name:'Codex fixture'}
        if (!project.path) project.path = '/fixture/automatic'
        if (project.id === 'conflict') {
          state.version++
          return json({error:'项目已绑定 Coordinator'},409)
        }
        if (project.id === 'new') {
          project.threads.push({id:'child',title:'实现',provider:'codex-cli',sessionId:'native-child',confirmed:true,status:'open',createdAt:Date.now(),
            model:'default',effort:'default',execution:'workspace',lastDelivery:'answered',usage:{model:'gpt-demo',input:1234,output:45,cached:0},
            workspace:{paths:['src/a.js','test/b.js'],status:'passed'}})
        }
      }
      else if (action.type === 'bindCoordinator') {
        if (action.expectedSessionId !== (project.coordinator?.id ?? null)) {
          return json({error:'项目的 Coordinator 绑定已变化，请关闭选择器后重新选择。'},409)
        }
        project.coordinator = action.sessionId ? {id:action.sessionId,name:'Desktop fixture'} : undefined
      }
      else if (action.type === 'sendMemberChat') {
        assert.equal(action.sessionId,'native-child')
        assert.equal(action.threadId,'child')
        project.messages.push({id:'direct-'+state.version,kind:'prompt',threadId:action.threadId,provider:'codex-cli',
          source:'member-chat',delivery:'scheduled',createdAt:Date.now(),text:action.text})
      }
      else if (action.type === 'cliSettings') Object.assign(project.threads[0],{model:action.model,effort:action.effort})
      else if (action.type === 'message' || action.type === 'sendCoordinator') {
        project.messages.push({id:'m-'+state.version,kind:'message',createdAt:Date.now(),text:action.text})
      }
      else throw Error('Unexpected browser mutation ' + action.type)
      state.version++
      return json({id:project.id})
    }
    if (pathname.startsWith('/vendor/')) return route.fulfill({contentType:'text/javascript',body:''})
    const asset = pathname === '/' ? '/index.html' : pathname
    if (!/^\/[a-z-]+\.(?:html|js|css|svg)$/.test(asset)) return route.abort()
    const type = asset.endsWith('.js') ? 'text/javascript' : asset.endsWith('.css') ? 'text/css'
      : asset.endsWith('.svg') ? 'image/svg+xml' : 'text/html'
    return route.fulfill({body:await readFile(new URL('../apps/web/src' + asset, import.meta.url)),contentType:type})
  })
  const select = id => page.locator(`[data-action="project"][data-id="${id}"]`).click()
  const start = () => page.locator('#coordinator-setup [value=create]').click()
  const form = page.locator('#coordinator-setup')
  const path = page.getByLabel('本机项目目录', {exact:true})
  const composer = page.locator('#write textarea')
  await page.goto(origin)
  await page.getByRole('button',{name:'新建项目'}).click()
  await page.getByRole('dialog').getByLabel('项目名称').fill('新项目')
  await page.getByRole('button',{name:'创建项目',exact:true}).click()
  await page.locator('#projects .project-row.selected [data-id=new]').first().waitFor()
  await form.waitFor()
  assert.equal(await composer.isVisible(),false)
  await path.fill('/fixture/manual')
  await start()
  await composer.waitFor()
  assert.match(await composer.getAttribute('placeholder'), /目标和验收/)
  assert.equal(await composer.evaluate(el => document.activeElement === el),true)
  assert.deepEqual(calls.map(({type})=>type), ['createProject','editProject','createCoordinator'])
  assert.deepEqual(Object.keys(calls.at(-1)).sort(),['pathname','projectId','requestId','type'])
  await composer.fill('检查输出，包括空行。')
  await composer.press('Enter')
  await page.locator('#timeline .message-plain').getByText('检查输出，包括空行。').waitFor()
  assert.equal(calls.at(-1).pathname,'/api/send')
  assert.equal(calls.at(-1).type,'sendCoordinator')
  assert.equal(calls.at(-1).sessionId,'codex-new')
  await page.getByRole('button',{name:/实现.*Codex CLI/}).click()
  const managed = page.locator('#workers')
  await managed.getByText('工作区交付', {exact:true}).waitFor()
  await managed.getByText(/输入 1,234 · 输出 45 · 缓存输入 0/).waitFor()
  await managed.getByText('文件变更').click()
  await managed.getByText('src/a.js').waitFor()
  const direct=managed.getByRole('textbox',{name:'子会话消息'})
  await direct.fill('仅在这个子会话中提问')
  await direct.press('Enter')
  await managed.locator('.message-plain').getByText('仅在这个子会话中提问').waitFor()
  assert.equal(calls.at(-1).type,'sendMemberChat')
  assert.equal(await page.locator('#timeline').getByText('仅在这个子会话中提问').count(),0)
  await direct.fill('跨轮草稿')
  await managed.getByRole('button',{name:'默认模型 · 默认等级'}).click()
  await page.getByRole('dialog').getByRole('status').getByText('额度已用 17%').waitFor()
  await page.getByLabel('模型',{exact:true}).fill('gpt-review')
  assert.deepEqual(await page.getByLabel('推理等级').locator('option').allTextContents(),['default','low','medium'])
  await page.getByLabel('模型',{exact:true}).fill('gpt-fixture')
  await page.getByLabel('推理等级').selectOption('xhigh')
  await page.getByRole('button',{name:'保存',exact:true}).click()
  await managed.getByRole('button',{name:'gpt-fixture · xhigh'}).waitFor()
  assert.equal(calls.at(-1).type,'cliSettings')
  capabilitiesAvailable = false
  await managed.getByRole('button',{name:'gpt-fixture · xhigh'}).click()
  await page.getByRole('dialog').getByRole('status').getByText('暂时无法读取 Codex 模型与额度。').waitFor()
  await page.getByLabel('模型',{exact:true}).fill('default')
  await page.getByLabel('推理等级').selectOption('default')
  await page.getByRole('button',{name:'保存',exact:true}).click()
  await managed.getByRole('button',{name:'默认模型 · 默认等级'}).waitFor()
  assert.equal(calls.at(-1).model,'default')
  await composer.fill('跟进')
  await composer.press('Enter')
  await page.locator('#timeline .message-plain').getByText('跟进').waitFor()
  assert.equal(await direct.inputValue(),'跨轮草稿')
  const thread = state.projects.find(p=>p.id==='new').threads[0]
  thread.status = 'done'
  state.version++
  await page.reload()
  await managed.getByText('归档记录，由 Coordinator 恢复').waitFor()
  assert.equal(await managed.getByRole('button',{name:'默认模型 · 默认等级'}).isDisabled(),true)
  thread.status = 'open'
  thread.execution = 'review'
  state.version++
  await page.reload()
  await managed.getByText('只读评审', {exact:true}).waitFor()
  await select('empty')
  await start()
  await composer.waitFor()
  assert.equal(calls.at(-1).type,'createCoordinator')
  assert.equal(calls.at(-1).projectId,'empty')
  await select('existing')
  await page.getByRole('button',{name:'连接现有 Codex Desktop'}).click()
  await page.getByRole('button',{name:/Existing Desktop fixture/}).click()
  await composer.waitFor()
  assert.equal(calls.at(-1).type,'bindCoordinator')
  assert.equal(calls.at(-1).expectedSessionId,null)
  await composer.fill('插话测试')
  await composer.press('Control+Enter')
  await page.locator('#timeline .message-plain').getByText('插话测试').waitFor()
  assert.equal(calls.at(-1).mode,'steer')
  await composer.fill('排队测试')
  await page.locator('#write .explicit-queue').click()
  await page.locator('#timeline .message-plain').getByText('排队测试').waitFor()
  assert.equal(calls.at(-1).mode,'queue')

  const refusedAt = calls.length
  await composer.fill(rejectedSteer)
  await composer.press('Control+Enter')
  await page.locator('#toast').filter({hasText:steerRejection}).waitFor()
  await page.locator('#write .send:enabled').waitFor()
  assert.equal(await composer.inputValue(),rejectedSteer)
  assert.equal(await composer.evaluate(el=>sessionStorage.getItem(el.form.dataset.draft)),rejectedSteer)
  assert.equal(await page.locator('#timeline .message-plain').getByText(rejectedSteer,{exact:true}).count(),0)
  assert.deepEqual(calls.slice(refusedAt).map(call=>[call.pathname,call.type,call.sessionId,call.mode,call.text]),
    [['/api/send','sendCoordinator','fixture-desktop','steer',rejectedSteer]])

  const acceptedAt = calls.length
  await composer.fill(queuedFallback)
  await composer.press('Enter')
  await page.locator('#toast').filter({hasText:/已排队/}).waitFor()
  const queuedPrompt = page.locator('#timeline .message-plain').getByText(queuedFallback,{exact:true})
  await queuedPrompt.waitFor()
  await page.waitForFunction(()=>document.querySelector('#write textarea')?.value === '')
  assert.equal(await composer.evaluate(el=>sessionStorage.getItem(el.form.dataset.draft)),null)
  await composer.press('Enter')
  assert.equal(await queuedPrompt.count(),1)
  assert.deepEqual(calls.slice(acceptedAt).map(call=>[call.pathname,call.type,call.sessionId,call.mode,call.text]),
    [['/api/send','sendCoordinator','fixture-desktop','auto',queuedFallback]])

  await composer.fill('保留这一段草稿')
  await select('conflict')
  await start()
  await composer.waitFor()
  await page.getByRole('status').getByText('项目已绑定 Coordinator').waitFor()
  assert.equal(await form.isVisible(),false)
  await select('stale')
  await page.getByRole('button',{name:'连接现有 Codex Desktop'}).click()
  const desktopChoice = page.getByRole('button',{name:/Existing Desktop fixture/})
  await desktopChoice.waitFor()
  const staleProject = state.projects.find(p=>p.id==='stale')
  staleProject.coordinator = {id:'elsewhere',managed:true,name:'Coordinator from another tab'}
  state.version++
  await desktopChoice.click()
  await page.getByRole('alert').getByText(/绑定已变化/).waitFor()
  assert.equal(calls.at(-1).expectedSessionId,null)
  assert.equal(staleProject.coordinator.id,'elsewhere')
  await page.getByRole('button',{name:'关闭',exact:true}).click()
  await page.reload()
  await page.locator('#write [data-action=coordinators]').click()
  await desktopChoice.click()
  await page.getByRole('dialog').waitFor({state:'hidden'})
  assert.equal(calls.at(-1).expectedSessionId,'elsewhere')
  assert.equal(staleProject.coordinator.id,'fixture-desktop')
  await select('notes')
  const beforeNotes = calls.length
  await page.getByRole('button',{name:'仅记笔记'}).click()
  await composer.waitFor()
  assert.equal(calls.length,beforeNotes)
  await composer.fill('这一段是本地笔记')
  await composer.press('Enter')
  await page.locator('#timeline .message-plain').getByText('这一段是本地笔记').waitFor()
  assert.equal(calls.at(-1).type,'message')
  await select('error')
  await page.getByRole('button',{name:'连接现有 Codex Desktop'}).click()
  await page.getByRole('alert').getByText(/请输入现有/).waitFor()
  await path.fill('/fixture/missing')
  await start()
  await page.getByRole('alert').getByText(/目录不存在/).waitFor()
  assert.equal(await path.inputValue(),'/fixture/missing')
  for (const width of [320,390,420,768,900,901,1024,1280,1600]) {
    await page.setViewportSize({width,height:width===320?548:800})
    const fit = await form.evaluate(el => el.getBoundingClientRect().right <= innerWidth
      && [...el.querySelectorAll('button,input')].every(item => item.getBoundingClientRect().right <= innerWidth))
    assert.equal(fit,true,'setup overflow at ' + width)
  }
  assert.deepEqual(errors,[])
  console.log('The offline project setup, Desktop binding, local notes, CLI settings and 9 viewport checks passed.')
} finally {
  await browser.close()
}
