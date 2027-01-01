// Optional Chromium check. Use an installed Playwright module or set THREADS_UI_PLAYWRIGHT_MODULE.
// THREADS_UI_CHROMIUM can point to a local Chromium executable.
import assert from 'node:assert/strict'
import {openOptions,openSettings} from './check-dispatch-panel.mjs'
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
  let phase5 = false
  let modelReady = false
  let handoffBlocked = false
  const previousLeads = new Map()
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
    if (pathname === '/api/lead/accounts') return json({accounts:modelReady ? [
      {provider:'codex-subscription',profileId:'fixture-account',canInfer:true,status:'ready',models:[{id:'fixture-model',label:'Fixture model'}]},
    ] : []})
    if (pathname === '/api/lead') {
      const action = route.request().postDataJSON()
      calls.push({pathname,...action})
      const project = state.projects.find(p=>p.id===action.projectId)
      assert.equal(project.coordinationVersion,5)
      if (project.handoffCheck && (action.adopt || action.type==='handoff') &&
          action.handoffStamp!==project.handoffCheck.stamp) return json({error:'请核对待确认记录。'},409)
      if (action.type==='configure') {
        const previous = project.coordinator
        if (previous && !previous.managed && action.adopt!==true) return json({error:'请先确认原会话转为成员。'},409)
        if (previous && handoffBlocked) return json({error:'原会话正在执行，请先核对。'},409)
        if (previous) previousLeads.set(project.id,previous)
        const handoff = previous ? {threadId:previous.managed?null:'original-member',
          name:previous.name,managed:!!previous.managed,role:'member'} : undefined
        if (handoff?.threadId) project.threads.push({id:handoff.threadId,title:previous.name,sessionName:previous.name,
          sessionId:previous.id,provider:'codex-desktop',status:'open',sessionStatus:'idle',createdAt:Date.now()})
        project.coordinator = {id:'lead-'+project.id,name:'Threads Coordinator'}
        project.lead = {...action.config,version:1,conversation:'conversation-'+project.id,active:true,connected:true,handoff}
        project.coordination = {orders:[],turns:[],proposals:[]}
      } else if (action.type==='send') {
        project.coordination.turns.push({id:'turn-'+state.version,conversation:project.lead.conversation,origin:'user',
          input:action.text,status:'running',created:Date.now(),updated:Date.now(),events:[],traces:[]})
      } else if (action.type==='handoff') {
        if (handoffBlocked) return json({error:'先处理在途工作。'},409)
        assert.equal(action.version,project.lead.version)
        assert.equal(action.confirm,true)
        project.lead.handoff.role = action.role
        project.lead.active = action.role==='member'
        project.lead.connected = false
        project.coordinator = action.role==='member' ? {id:'lead-'+project.id,name:'Threads Coordinator'}
          : previousLeads.get(project.id)
        project.lead.version++
      } else throw Error('Unexpected lead action '+action.type)
      state.version++
      return json({id:'receipt-'+state.version,configured:true})
    }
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
        const id = phase5 ? 'phase-start' : 'new'
        state.projects.push({id,name:action.name,environment:'Demo',path:action.path,threads:[],messages:[],
          ...(phase5?{coordinationVersion:5}:{})})
        state.version++
        return json({id})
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
      else if (action.type === 'setMode') project.mode = action.mode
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
      else if (action.type === 'sendThread') {
        assert.equal(action.sessionId,'original-desktop')
        assert.equal(action.threadId,project.lead.handoff.threadId)
        assert.equal(action.roleVersion,project.lead.version)
        project.messages.push({id:'direct-'+state.version,kind:'prompt',threadId:action.threadId,provider:'codex-desktop',
          delivery:'scheduled',createdAt:Date.now(),text:action.text})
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
  assert.match(await composer.getAttribute('placeholder'), /告诉 Coordinator 你想做什么/u)
  assert.equal(await composer.evaluate(el => document.activeElement === el),true)
  assert.deepEqual(calls.map(({type})=>type), ['createProject','editProject','createCoordinator'])
  assert.deepEqual(Object.keys(calls.at(-1)).sort(),['pathname','projectId','requestId','type'])
  await composer.fill('检查输出，包括空行。')
  await composer.press('Enter')
  await page.locator('#timeline .message-plain').getByText('检查输出，包括空行。').waitFor()
  assert.equal(calls.at(-1).pathname,'/api/send')
  assert.equal(calls.at(-1).type,'sendCoordinator')
  assert.equal(calls.at(-1).sessionId,'codex-new')
  assert.equal(Object.hasOwn(calls.at(-1),'roleVersion'),false)
  await page.locator('#workers .thread-row[data-id=child]').click()
  const managed = page.locator('#workers')
  await managed.locator('.cli-execution').waitFor()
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
  await managed.getByText('已归档，恢复后可在这里继续对话').waitFor()
  assert.equal(await managed.locator('.member-controls [data-action=member-status]').isDisabled(),true)
  assert.equal(await managed.getByRole('button',{name:'默认模型 · 默认等级'}).isDisabled(),true)
  thread.status = 'open'
  thread.execution = 'review'
  state.version++
  await page.reload()
  await direct.waitFor()
  assert.equal(await managed.locator('.cli-execution').isVisible(),false)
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
  await page.setViewportSize({width:1280,height:800})
  phase5 = true
  state.leadRevision = 1
  state.projects.push({id:'phase-notes',name:'第五阶段笔记',environment:'Demo',path:'',coordinationVersion:5,
    threads:[],messages:[]})
  const unknownAt=Date.UTC(2026,0,2,9,15)
  state.projects.push({id:'phase-adopt',name:'第五阶段已有项目',environment:'Demo',path:'/fixture/desktop',
    coordinationVersion:5,residentDispatch:true,coordinator:{id:'original-desktop',name:'原有 Desktop'},
    handoffCheck:{stamp:'fixture-handoff-history',items:[
      {id:'original-history',threadId:null,createdAt:unknownAt},{id:'unavailable-history',threadId:null,createdAt:unknownAt-1},
    ]},
    threads:[],messages:[{id:'original-history',kind:'message',text:'原项目历史仍留在本机。',createdAt:unknownAt}]})
  state.projects.push({id:'phase-managed',name:'第五阶段托管项目',environment:'Demo',path:'/fixture/managed',
    coordinationVersion:5,residentDispatch:true,coordinator:{id:'managed-codex',name:'已托管 Codex',managed:true},
    threads:[],messages:[]})
  state.version++
  await page.reload()
  const createProject = page.getByRole('button',{name:'新建项目'})
  await createProject.click()
  await page.getByRole('dialog').getByLabel('项目名称').fill('第五阶段新项目')
  await page.getByRole('button',{name:'创建项目',exact:true}).click()
  await page.locator('#projects .selected [data-id=phase-start]').first().waitFor()
  const draftForm = page.locator('#write form[data-setup-draft]')
  await draftForm.waitFor()
  const draftSetup = draftForm.getByRole('button',{name:'设置自建 Coordinator',exact:true})
  const modelDialog = page.locator('.lead-setup')
  const configure = modelDialog.getByRole('button',{name:'保存设置'})
  const chooseModel = async ()=>{
    await modelDialog.getByLabel('账号',{exact:true}).selectOption('fixture-account')
    await modelDialog.getByLabel('模型',{exact:true}).selectOption('fixture-model')
  }
  const consent = modelDialog.locator('[name=consent]')
  assert.equal(await page.getByRole('button',{name:'创建 Codex Coordinator',exact:true}).count(),0)
  await page.setViewportSize({width:320,height:548})
  assert.equal(await draftForm.evaluate(el=>el.scrollWidth<=el.clientWidth),true)
  await page.setViewportSize({width:1280,height:800})
  const draftOnly = calls.length
  await composer.fill('待讨论的目标')
  await composer.press('Enter')
  await composer.press('Control+Enter')
  assert.match(await composer.inputValue(),/^待讨论的目标\n/u)
  const draft = await composer.inputValue()
  await draftForm.evaluate(form=>form.requestSubmit())
  await draftSetup.click()
  await modelDialog.getByText('先授权一个账号，再选择模型。').waitFor()
  assert.equal(await configure.isDisabled(),true)
  await modelDialog.getByRole('button',{name:'取消',exact:true}).click()
  assert.equal(await composer.inputValue(),draft)
  assert.equal(calls.length,draftOnly)

  await select('phase-notes')
  assert.equal(await composer.inputValue(),'')
  await composer.fill('这段转为本地笔记')
  await draftForm.getByRole('button',{name:'仅记笔记'}).click()
  assert.equal(await composer.inputValue(),'这段转为本地笔记')
  assert.equal(calls.length,draftOnly)
  await composer.press('Enter')
  await page.getByText('这段转为本地笔记',{exact:true}).waitFor()
  assert.deepEqual(calls.slice(draftOnly).map(a=>[a.type,a.projectId]),[['message','phase-notes']])
  await page.evaluate(()=>sessionStorage.removeItem('local-notes:phase-notes'))
  await page.reload()
  await page.getByText('这段转为本地笔记',{exact:true}).waitFor()
  assert.equal(await draftForm.count(),0)
  assert.equal(await composer.isVisible(),true)

  await select('phase-start')
  await page.reload()
  await draftSetup.waitFor()
  assert.equal(await composer.inputValue(),draft)
  modelReady = true
  await draftSetup.click()
  await chooseModel()
  if(await consent.isVisible()) await consent.check()
  await configure.click()
  await modelDialog.waitFor({state:'hidden'})
  await page.locator('#write form[data-lead="conversation-phase-start"]').waitFor()
  assert.equal(await composer.inputValue(),draft)
  assert.equal(Object.hasOwn(calls.at(-1),'adopt'),false)
  assert.deepEqual(calls.slice(draftOnly).map(a=>a.type),['message','configure'])
  await composer.press('Enter')
  await page.locator('#timeline').getByText('待讨论的目标',{exact:true}).waitFor()
  const phaseStart = state.projects.find(p=>p.id==='phase-start')
  const leadName = await page.locator('#write .mode').textContent()
  const modeWork = (await openOptions(page)).locator('[data-action=project-mode][data-id=work]')
  await modeWork.click()
  await page.locator('#conversation-options[data-mode=work]:not([open])').waitFor()
  assert.equal(await modeWork.getAttribute('aria-pressed'),'true')
  assert.equal(phaseStart.coordination.turns[0].status,'running')
  assert.equal(phaseStart.lead.conversation,'conversation-phase-start')
  assert.equal(await page.locator('#write .mode').textContent(),leadName)
  await composer.fill('在持续工作模式接着问')
  await composer.press('Enter')
  await page.locator('#timeline').getByText('在持续工作模式接着问',{exact:true}).waitFor()
  assert.equal(calls.at(-1).pathname,'/api/lead')
  const options = await openOptions(page)
  assert.equal(await options.locator('.lead-handoff').isVisible(),false)
  await page.keyboard.press('Escape')

  await select('phase-adopt')
  await openSettings(page)
  await chooseModel()
  if(await consent.isVisible()) await consent.check()
  const adoption = modelDialog.getByLabel('确认将原 Codex 主会话移到右栏')
  assert.equal(await adoption.isChecked(),false)
  assert.equal(await configure.isDisabled(),true)
  await adoption.check()
  assert.equal(await configure.isDisabled(),true)
  const receipts = modelDialog.getByRole('group',{name:'结果待核对 · 2 条'})
  await receipts.getByText('原项目历史仍留在本机。',{exact:true}).waitFor()
  assert.equal(await receipts.locator('time').first().getAttribute('datetime'),new Date(unknownAt).toISOString())
  assert.equal(await receipts.locator('li > span').count(),1)
  const reviewed = modelDialog.getByRole('checkbox',{name:/我已在原会话核对这些记录，允许交接/u})
  assert.equal(await reviewed.isChecked(),false)
  await reviewed.check()
  handoffBlocked = true
  await configure.click()
  await modelDialog.getByText('原会话正在执行，请先核对。',{exact:true}).waitFor()
  assert.equal(calls.at(-1).expectedOwner,'original-desktop')
  assert.equal(calls.at(-1).adopt,true)
  assert.equal(calls.at(-1).handoffStamp,'fixture-handoff-history')
  assert.equal(Object.hasOwn(calls.at(-1).config,'adopt'),false)
  assert.equal(Object.hasOwn(calls.at(-1).config,'handoffStamp'),false)
  assert.doesNotMatch(JSON.stringify(calls.at(-1)),/原项目历史仍留在本机/u)
  handoffBlocked = false
  await configure.click()
  await modelDialog.waitFor({state:'hidden'})
  await (await openOptions(page)).locator('[data-action=lead-history]').click()
  await page.getByText('原项目历史仍留在本机。',{exact:true}).waitFor()
  const originalMember = managed.locator('.thread-row[data-id=original-member]')
  await originalMember.click()
  await managed.getByText(/原 Codex 保留为常驻成员/u).waitFor()
  assert.equal(await direct.isVisible(),true)
  await direct.fill('在右栏直接问原 Codex')
  await direct.press('Enter')
  await managed.getByText('在右栏直接问原 Codex',{exact:true}).waitFor()
  assert.equal(calls.at(-1).type,'sendThread')
  assert.equal(calls.at(-1).roleVersion,1)
  assert.equal(await managed.getByRole('button',{name:/Codex Desktop · 原有 Desktop/u}).isDisabled(),true)
  await page.locator('#projects .selected').getByRole('button',{name:'项目设置',exact:true}).click()
  const settingsDialog = page.getByRole('dialog',{name:'项目设置'})
  assert.equal(await settingsDialog.getByRole('button',{name:'解除',exact:true}).isDisabled(),true)
  await settingsDialog.getByRole('button',{name:'关闭',exact:true}).click()

  const restore = page.locator('.lead-handoff')
  await page.setViewportSize({width:320,height:548})
  // Dismiss the mobile member overlay without deselecting that conversation.
  await page.keyboard.press('Escape')
  await openOptions(page)
  await restore.waitFor()
  assert.equal(await restore.evaluate(el=>{
    const rect=el.getBoundingClientRect()
    return rect.width>0 && rect.left>=0 && rect.right<=innerWidth
  }),true)
  await restore.click()
  await page.setViewportSize({width:1280,height:800})
  handoffBlocked = true
  const handoffDialog = page.getByRole('dialog')
  const confirmRestore = handoffDialog.getByRole('button',{name:'临时恢复原 Codex',exact:true})
  const handoffReviewed = handoffDialog.getByRole('checkbox',{name:/我已在原会话核对这些记录，允许交接/u})
  assert.equal(await confirmRestore.isDisabled(),true)
  assert.equal(await handoffReviewed.isChecked(),false)
  await handoffDialog.getByRole('group',{name:'结果待核对 · 2 条'}).getByText('原项目历史仍留在本机。',{exact:true}).waitFor()
  await handoffReviewed.check()
  await confirmRestore.click()
  await page.getByText('先处理在途工作。',{exact:true}).waitFor()
  assert.equal(await direct.isVisible(),true)
  handoffBlocked = false
  await confirmRestore.click()
  await page.locator('#conversation-options .lead-handoff').filter({hasText:'回到自建 Coordinator'}).waitFor({state:'attached'})
  assert.equal(await direct.isVisible(),false)
  assert.equal(calls.at(-1).role,'coordinator')
  assert.equal(calls.at(-1).handoffStamp,'fixture-handoff-history')
  await composer.fill('临时用原主会话继续')
  await composer.press('Enter')
  await page.locator('#timeline').getByText('临时用原主会话继续',{exact:true}).waitFor()
  assert.equal(calls.at(-1).type,'sendCoordinator')
  assert.equal(calls.at(-1).roleVersion,2)
  await openOptions(page)
  await restore.click()
  const giveBack = handoffDialog.getByRole('button',{name:'回到自建 Coordinator',exact:true})
  assert.equal(await giveBack.isDisabled(),true)
  await handoffReviewed.check()
  await giveBack.click()
  await page.locator('#write form[data-lead="conversation-phase-adopt"]').waitFor()
  assert.equal(calls.at(-1).role,'member')
  assert.match(await composer.getAttribute('placeholder'),/原账号未连接/u)
  assert.equal(await direct.isVisible(),true)

  await select('phase-managed')
  await openSettings(page)
  await modelDialog.getByText('原 Codex 会话',{exact:true}).waitFor()
  assert.equal(await adoption.count(),0)
  await chooseModel()
  if(await consent.isVisible()) await consent.check()
  await configure.click()
  await modelDialog.waitFor({state:'hidden'})
  assert.equal(Object.hasOwn(calls.at(-1),'adopt'),false)
  await openOptions(page)
  await restore.click()
  await page.getByRole('dialog').getByRole('button',{name:'临时恢复原 Codex',exact:true}).click()
  await page.locator('#conversation-options .lead-handoff').filter({hasText:'回到自建 Coordinator'}).waitFor({state:'attached'})
  assert.equal(await managed.locator('.thread-row').count(),0)
  assert.match(await page.locator('#write .mode').textContent(),/Codex Coordinator.*已托管 Codex/u)

  assert.deepEqual(errors,[])
  console.log('Offline project setup, local drafts, legacy Codex, Phase 5 handoff and mode checks passed.')
} finally {
  await browser.close()
}
