// Optional Chromium check. All browser requests are fulfilled by local fixtures.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const {chromium} = await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE || 'playwright').catch(cause => {
  throw new Error('Use an installed Playwright module via THREADS_UI_PLAYWRIGHT_MODULE.',{cause})
})
const browser = await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
const origin = 'http://localhost:43172'
const nativeId = '77777777-1111-4111-8111-222222222222'
const routerId = '77777777-3333-4333-8333-444444444444'
const otherRouterId = '77777777-5555-4555-8555-666666666666'
const routingAlias = '~router/inventory-alias'
const routerCatalog = [
  {id:'fixture/router',label:'Router synthetic'},
  {id:routingAlias,label:'Automatic inventory routing',efforts:['ultra','max','persistent']},
  ...Array.from({length:320},(_,index)=>({id:'inventory/entry-'+index,label:'库存模型 '+index})),
]
const loginPath = '/api/lead/login/77777777-9999-4999-8999-999999999999'
const fixtureKey = 'sk-or-fixture-secret-not-a-real-token'
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
  <link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/lead-setup.css">
  <button id="open">打开</button><div id="saved"></div>
  <script type="module">
    import {openLeadSetup} from '/lead-setup.js'
    import * as backgroundUI from '/project-background.js'
    window.project = {id:'example', name:'合成项目',residentDispatch:true}
    document.querySelector('#open').onclick = () => openLeadSetup({project:window.project,backgroundUI,onSaved:result=>{
      document.querySelector('#saved').textContent = JSON.stringify(result)
    }})
  </script></html>`

try {
  const context = await browser.newContext({viewport:{width:1200,height:900}})
  const mutations = []
  const errors = []
  const unexpected = []
  let nativeStatus = 'absent'
  let routerStatus = 'absent'
  let nativeCatalog = [{id:'codex-fixture',label:'Codex synthetic',efforts:['low','high']},
    {id:'codex-default',label:'Codex default'}]
  let login = false
  let reads = 0
  let loginViews = 0
  let loadingReads = 0
  let conflicts = 0
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin!==origin) {
      unexpected.push(url.origin)
      return route.abort()
    }
    const {pathname} = url
    const json = (obj,status=200)=>route.fulfill({status,json:obj})
    if (pathname==='/' && !url.search) return route.fulfill({contentType:'text/html',body:html})
    if (['/lead-setup.js','/lead-setup.css','/style.css','/localization.js','/locale-en.js','/project-background.js'].includes(pathname) && !url.search) {
      return route.fulfill({contentType:pathname.endsWith('.js')?'text/javascript':'text/css',
        body:await readFile(new URL('../apps/web/src'+pathname,import.meta.url))})
    }
    if (pathname===loginPath && !url.search) {
      loginViews++
      login = false
      nativeStatus = 'loading'
      loadingReads = 1
      return route.fulfill({contentType:'text/html; charset=utf-8',body:'<h1>合成授权窗口</h1>'})
    }
    if (pathname==='/api/lead/accounts' && !url.search) {
      if (route.request().method()==='GET') {
        reads++
        if (nativeStatus==='loading' && loadingReads--<=0) nativeStatus = 'ready'
        const accounts = []
        if (nativeStatus!=='absent') accounts.push({provider:'codex-subscription',profileId:nativeId,
          status:nativeStatus,canInfer:nativeStatus==='ready',
          models:nativeStatus==='ready'?nativeCatalog:[]})
        if (routerStatus==='ready') accounts.push(
          {provider:'openrouter',profileId:routerId,status:'ready',canInfer:true,models:routerCatalog},
          {provider:'openrouter',profileId:otherRouterId,status:'ready',canInfer:true,
            models:[{id:'other/small',label:'Second account model'}]},
        )
        return json({accounts,...(login?{login:{status:'pending'}}:{})})
      }
      const action = route.request().postDataJSON()
      mutations.push({pathname,action})
      if (action.type==='begin') {
        login = true
        return json({path:loginPath})
      }
      if (action.type==='connectOpenRouter') {
        if (action.key!==fixtureKey) return json({error:'模拟密钥无效'},400)
        routerStatus = 'ready'
        return json({profileId:routerId})
      }
      if (action.type==='refresh') return json({profileId:action.profileId})
      if (action.type==='logout') {
        if (action.provider==='openrouter') routerStatus = 'absent'
        else nativeStatus = 'disconnected'
        return json({revoked:true})
      }
    }
    if (pathname==='/api/lead' && !url.search && route.request().method()==='POST') {
      mutations.push({pathname,action:route.request().postDataJSON()})
      if (conflicts) {
        conflicts--
        return json({error:'设置已变化，请重试。'},409)
      }
      return json({id:'example',configured:true})
    }
    unexpected.push(pathname + url.search)
    return route.abort()
  })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  page.on('pageerror',error=>errors.push(error.message))
  page.on('console',message=>{
    if (message.text().includes(fixtureKey)) errors.push('A browser log included the fixture key')
  })
  await page.goto(origin)
  const open = page.getByRole('button',{name:'打开',exact:true})
  const dialog = page.getByRole('dialog',{name:/^(连接模型|模型设置)$/u})
  const label = name => dialog.getByLabel(name,{exact:true})
  const button = name => dialog.getByRole('button',{name,exact:true})
  const save = button('保存设置')
  const search = label('搜索模型')
  const consent = dialog.locator('[name=consent]')
  const disclosure = name => dialog.locator('[data-lead-'+name+']')
  const expand = async name => {
    const details = disclosure(name)
    if (!await details.evaluate(element=>element.open)) await details.locator('summary').click()
  }
  const waitOption = (field,value) => label(field).locator('option').filter({hasText:value}).first().waitFor({state:'attached'})
  const connectPopup = async name => {
    const window = page.waitForEvent('popup')
    await button(name).click()
    const popup = await window
    popup.setDefaultTimeout(10000)
    await popup.getByRole('heading',{name:'合成授权窗口'}).waitFor()
    assert.equal(popup.url(),origin+loginPath)
    assert.equal(await popup.evaluate(()=>window.opener===null),true)
    await popup.close()
  }
  const saved = page.locator('#saved')

  await open.click()
  await dialog.getByText('先授权一个账号，再选择模型。').waitFor()
  assert.equal(reads,1)
  assert.deepEqual(mutations,[])
  assert.equal(await label('模型').isDisabled(),true)
  assert.equal(await search.isVisible(),false)
  assert.equal(await save.isDisabled(),true)
  assert.equal(await label('执行策略').inputValue(),'cli')
  assert.equal(await label('执行策略').isVisible(),false)
  assert.equal(await label('并行任务上限').isVisible(),false)
  assert.equal(await disclosure('accounts').evaluate(details=>details.open),true)
  await dialog.getByText('只对话，未授权协作成员。').waitFor()
  assert.equal(await label('并行任务上限').inputValue(),'2')
  assert.equal(await dialog.getByRole('checkbox',{checked:true}).count(),0)
  assert.equal(await dialog.locator('.lead-residents').count(),0)
  await connectPopup('登录 ChatGPT')
  assert.ok(await dialog.isVisible())
  await waitOption('账号','222222')
  await label('账号').selectOption(nativeId)
  await waitOption('模型','Codex synthetic')
  assert.equal(await label('模型').inputValue(),'')
  assert.equal(await save.isDisabled(),true)
  await label('模型').selectOption('codex-fixture')
  assert.deepEqual(await label('推理等级').locator('option').allTextContents(),['默认','低','高'])
  await expand('effort')
  await label('推理等级').selectOption('high')
  assert.equal(await save.isDisabled(),true)
  await consent.check()
  await save.click()
  await dialog.waitFor({state:'hidden'})
  assert.match(await saved.textContent(),/configured/u)
  assert.deepEqual(mutations.map(({action})=>action.type),['begin','configure'])
  assert.deepEqual(mutations[0].action,{type:'begin'})
  const defaults = {provider:'codex-subscription',profileId:nativeId,model:'codex-fixture',effort:'high',
    policy:'cli',maxParallel:2,agents:[],shareReports:false,shareMembers:false,shareDetails:false}
  const first = mutations[1].action
  assert.match(first.requestId,/^[a-f\d-]{36}$/u)
  assert.deepEqual(first,{type:'configure',requestId:first.requestId,projectId:'example',
    expectedOwner:null,version:0,config:defaults,consent:true,allowReported:true})

  await page.setViewportSize({width:320,height:570})
  const existing={...defaults,policy:'confirm'}
  await page.evaluate(config=>Object.assign(window.project,{
    coordinator:{id:'original-owner'},lead:{version:7,...config},
  }),existing)
  await open.click()
  await waitOption('模型','Codex synthetic')
  assert.equal(await label('模型').inputValue(),'codex-fixture')
  assert.equal(await label('推理等级').inputValue(),'high')
  assert.equal(await consent.isVisible(),false)
  assert.equal(await disclosure('accounts').evaluate(details=>details.open),false)
  assert.equal(await label('执行策略').inputValue(),'confirm')
  const sizing = await dialog.evaluate(element=>{
    const bounds = element.getBoundingClientRect()
    const content = element.querySelector('.lead-setup-body')
    const footer = element.querySelector('footer').getBoundingClientRect()
    return {fits:bounds.left>=0 && bounds.right<=innerWidth && bounds.bottom<=innerHeight,
      footerVisible:footer.bottom<=innerHeight,
      overflow:content.scrollWidth>content.clientWidth}
  })
  assert.deepEqual(sizing,{fits:true,footerVisible:true,overflow:false})
  await expand('accounts')
  await button('刷新模型').click()
  await button('退出账号').click()
  await dialog.getByText('选择账号后可查看模型。').waitFor()
  assert.equal(await label('模型').isDisabled(),true)
  await connectPopup('重新登录')
  await waitOption('模型','Codex synthetic')
  assert.equal(loginViews,2)
  assert.deepEqual(mutations.slice(2).map(({action})=>action),[
    {type:'refresh',provider:'codex-subscription',profileId:nativeId},
    {type:'logout',provider:'codex-subscription',profileId:nativeId},
    {type:'begin',profileId:nativeId},
  ])

  await label('服务').selectOption('openrouter')
  await button('添加 OpenRouter 账号').click()
  const password = label('OpenRouter 密钥')
  await password.fill(fixtureKey)
  await password.press('Enter')
  assert.equal(mutations.length,5)
  await button('连接').click()
  await waitOption('账号','444444')
  assert.equal(await password.inputValue(),'')
  assert.equal(await label('模型').isDisabled(),true)
  await label('账号').selectOption(routerId)
  await search.waitFor()
  assert.equal(await label('模型').locator('option').count(),323)
  await search.fill('ROUTER SYNTHETIC')
  assert.deepEqual(await label('模型').locator('option').evaluateAll(rows=>rows.map(row=>row.value)),['','fixture/router'])
  assert.equal(await label('模型').inputValue(),'')
  await label('模型').selectOption('fixture/router')
  assert.equal(await label('推理等级').inputValue(),'default')
  assert.equal(await label('推理等级').isDisabled(),true)
  assert.equal(await search.evaluate(input=>input.getBoundingClientRect().right<=innerWidth),true)
  await consent.check()
  assert.equal(await save.isEnabled(),true)
  await search.fill('no matching model')
  await dialog.getByText('没有匹配的模型。',{exact:true}).waitFor()
  assert.equal(await label('模型').isDisabled(),true)
  assert.equal(await save.isDisabled(),true)
  await search.press('Enter')
  await dialog.locator('form').evaluate(form=>form.requestSubmit())
  assert.equal(mutations.length,6)
  await search.fill('')
  assert.equal(await label('模型').inputValue(),'fixture/router')
  assert.equal(await save.isEnabled(),true)
  await search.fill('inventory-alias')
  await dialog.getByText(/当前模型不在搜索结果中/u).waitFor()
  assert.equal(await label('模型').inputValue(),'')
  assert.equal(await save.isDisabled(),true)
  await label('账号').selectOption(otherRouterId)
  assert.equal(await search.isVisible(),false)
  assert.equal(await search.inputValue(),'')
  assert.equal(await label('模型').inputValue(),'')
  await label('账号').selectOption(routerId)
  assert.equal(await search.inputValue(),'')
  await search.fill('inventory-alias')
  await label('服务').selectOption('codex-subscription')
  assert.equal(await search.isVisible(),false)
  assert.equal(await search.inputValue(),'')
  await label('服务').selectOption('openrouter')
  await label('账号').selectOption(routerId)
  assert.equal(await search.inputValue(),'')

  await page.setViewportSize({width:1200,height:900})
  await search.fill('~ROUTER/INVENTORY-ALIAS')
  assert.deepEqual(await label('模型').locator('option').evaluateAll(rows=>rows.map(row=>row.value)),['',routingAlias])
  assert.equal(await label('模型').inputValue(),'')
  await label('模型').selectOption(routingAlias)
  assert.match(await label('模型').locator('option:checked').textContent(),/可变别名/u)
  const aliasNote=dialog.locator('.lead-model-alias')
  assert.equal(await aliasNote.locator('code').textContent(),routingAlias)
  await aliasNote.getByText(/实际模型以回执为准/u).waitFor()
  assert.deepEqual(await label('推理等级').locator('option').allTextContents(),['默认','超高','最高','持续'])
  await expand('effort')
  await label('推理等级').selectOption('max')
  await search.fill('库存模型 318')
  assert.equal(await label('模型').inputValue(),'')
  assert.equal(await save.isDisabled(),true)
  await search.fill('')
  assert.equal(await label('模型').inputValue(),routingAlias)
  assert.equal(await label('推理等级').inputValue(),'max')
  await expand('members')
  await expand('advanced')
  await label('执行策略').selectOption('auto')
  await label('并行任务上限').fill('1')
  await label('Claude Code').check()
  await label('Antigravity').check()
  await label('纳入本项目原有 CLI 成员名单及已发布资料的名称和版本').check()
  await label('纳入已绑定 Desktop 成员主动来信的摘录').check()
  await consent.check()
  await label('允许按需查阅本次协调中已派任务的完整要求和回报').check()
  assert.equal(await save.isDisabled(),true)
  await consent.check()
  conflicts = 1
  await save.click()
  await dialog.getByText('设置已变化，请重试。').waitFor()
  await save.click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(mutations[5],{pathname:'/api/lead/accounts',action:{type:'connectOpenRouter',key:fixtureKey}})
  const changed = mutations.at(-1).action
  assert.deepEqual(changed,{type:'configure',requestId:changed.requestId,projectId:'example',
    expectedOwner:'original-owner',version:7,consent:true,allowReported:true,config:{provider:'openrouter',profileId:routerId,
      model:routingAlias,effort:'max',policy:'auto',maxParallel:1,agents:['claude-cli','agy-cli'],
      shareReports:true,shareMembers:true,shareDetails:true}})
  assert.deepEqual(mutations.at(-2),mutations.at(-1))
  assert.ok(!JSON.stringify(mutations.filter(item=>item.action.type!=='connectOpenRouter')).includes(fixtureKey))

  await open.click()
  await expand('accounts')
  await label('服务').selectOption('openrouter')
  await button('添加 OpenRouter 账号').click()
  await password.fill(fixtureKey)
  const retainedInput = await password.elementHandle()
  await page.keyboard.press('Escape')
  await page.locator('dialog.lead-setup').waitFor({state:'detached'})
  assert.equal(await retainedInput.evaluate(input=>input.value),'')

  const queued = {...existing,version:12,agents:['agy-cli','claude-cli'],shareDetails:true,shareMembers:true,
    modelMissing:true,queueChange:{stamp:'first-queue-stamp',users:3,reports:2}}
  const carryQueue = dialog.locator('[name=carryQueue]')
  const queuePanel = dialog.locator('.lead-queue-change')
  const setLead = lead=>page.evaluate(value=>{window.project.lead=value},lead)
  nativeCatalog = [{id:'codex-replacement',label:'Replacement',efforts:['low','high']},
    {id:'codex-spare',label:'Spare',efforts:['low']}]
  await setLead(queued)
  await open.click()
  await dialog.getByText(/原模型 codex-fixture 已不在可用目录/u).waitFor()
  assert.equal(await label('模型').inputValue(),'')
  assert.equal(await queuePanel.isVisible(),false)
  await label('模型').selectOption('codex-replacement')
  await queuePanel.getByText(/未发送的用户消息 3 条，未汇总事件 2 条/u).waitFor()
  await queuePanel.getByText(/已发送的请求不会重试。保存后仍须点击「继续队列」/u).waitFor()
  assert.equal(await label('推理等级').inputValue(),'high')
  assert.equal(await carryQueue.isChecked(),false)
  assert.equal(await consent.isVisible(),false)
  assert.equal(await save.isDisabled(),true)
  await carryQueue.check()
  assert.ok(await save.isEnabled())
  await expand('members')
  await expand('advanced')
  const unchanged = queuePanel.getByText(/请保持成员、共享权限、执行策略和并行任务上限不变/u)
  const forbiddenChanges = [
    [()=>label('Codex CLI').check(),()=>label('Codex CLI').uncheck()],
    [()=>label('允许按需查阅本次协调中已派任务的完整要求和回报').uncheck(),
      ()=>label('允许按需查阅本次协调中已派任务的完整要求和回报').check()],
    [()=>label('执行策略').selectOption('auto'),()=>label('执行策略').selectOption('confirm')],
    [()=>label('并行任务上限').fill('3'),()=>label('并行任务上限').fill('2')],
  ]
  for (const [update,restore] of forbiddenChanges) {
    await update()
    await unchanged.waitFor()
    assert.ok(await carryQueue.isDisabled())
    await consent.check()
    assert.ok(await save.isDisabled())
    await restore()
    await unchanged.waitFor({state:'hidden'})
    assert.equal(await carryQueue.isChecked(),false)
    await carryQueue.check()
    assert.equal(await consent.isVisible(),false)
  }
  await label('模型').selectOption('codex-spare')
  assert.equal(await carryQueue.isChecked(),false)
  await dialog.getByText(/所选模型不支持推理等级「高」/u).waitFor()
  assert.equal(await label('推理等级').inputValue(),'')
  assert.ok(await carryQueue.isDisabled())
  await label('推理等级').selectOption('low')
  await carryQueue.check()
  await label('模型').selectOption('codex-replacement')
  assert.equal(await carryQueue.isChecked(),false)
  await label('推理等级').selectOption('high')
  await carryQueue.check()
  await label('推理等级').selectOption('low')
  assert.equal(await carryQueue.isChecked(),false)
  assert.ok(await save.isDisabled())
  await carryQueue.check()
  conflicts = 1
  await save.click()
  await dialog.getByText('设置已变化，请重试。').waitFor()
  await save.click()
  await dialog.waitFor({state:'hidden'})
  const switchedQueue = mutations.at(-1).action
  assert.deepEqual(mutations.at(-2),mutations.at(-1))
  assert.deepEqual(switchedQueue,{type:'configure',requestId:switchedQueue.requestId,
    projectId:'example',expectedOwner:'original-owner',version:queued.version,consent:true,allowReported:true,queueStamp:queued.queueChange.stamp,
    config:{...existing,model:'codex-replacement',effort:'low',agents:queued.agents,shareDetails:true,shareMembers:true}})

  nativeCatalog = [{id:'codex-fixture',label:'Codex synthetic'}]
  const effortQueue = {...queued,version:13,queueChange:{stamp:'effort-queue-stamp',users:1,reports:0}}
  await setLead(effortQueue)
  await open.click()
  await dialog.getByText(/原模型 codex-fixture 的推理等级「高」已不可用/u).waitFor()
  assert.equal(await label('模型').inputValue(),'codex-fixture')
  assert.equal(await label('推理等级').inputValue(),'')
  assert.equal(await queuePanel.isVisible(),false)
  assert.equal(await consent.isVisible(),false)
  assert.ok(await save.isDisabled())
  await label('推理等级').selectOption('default')
  await queuePanel.getByText(/未发送的用户消息 1 条，未汇总事件 0 条/u).waitFor()
  assert.equal(await carryQueue.isChecked(),false)
  assert.ok(await save.isDisabled())
  await carryQueue.check()
  await save.click()
  await dialog.waitFor({state:'hidden'})
  const switchedEffort = mutations.at(-1).action
  assert.deepEqual(switchedEffort,{type:'configure',requestId:switchedEffort.requestId,
    projectId:'example',expectedOwner:'original-owner',version:effortQueue.version,consent:true,allowReported:true,queueStamp:effortQueue.queueChange.stamp,
    config:{...existing,effort:'default',agents:queued.agents,shareDetails:true,shareMembers:true}})

  await open.click()
  await expand('accounts')
  await label('账号').selectOption('')
  assert.equal(await queuePanel.isVisible(),false)
  await label('服务').selectOption('openrouter')
  await label('账号').selectOption(routerId)
  await label('模型').selectOption('fixture/router')
  assert.equal(await queuePanel.isVisible(),false)
  await consent.check()
  conflicts = 1
  await save.click()
  await dialog.getByText('设置已变化，请重试。').waitFor()
  assert.equal(Object.hasOwn(mutations.at(-1).action,'queueStamp'),false)
  await button('取消').click()
  await page.locator('dialog.lead-setup').waitFor({state:'detached'})

  const codex = {id:'desk-a',title:'同名成员',status:'open',provider:'codex-desktop',sessionId:'session-aaaabbbb',sessionStatus:'idle'}
  const twin = {...codex,id:'desk-b',sessionId:'session-ccccdddd'}
  const gravity = {id:'desk-c',title:'离线成员'+ 'OfflineWorker'.repeat(8),status:'open',provider:'antigravity',
    sessionId:'session-eeeeffff',sessionStatus:'offline'}
  const archived = {...codex,id:'archived',status:'done',sessionId:'session-11111111'}
  const unbound = {...codex,id:'unbound',sessionId:undefined}
  const claude = {...codex,id:'claude',provider:'claude',sessionId:'session-22222222'}
  const cli = {...codex,id:'cli',provider:'codex-cli',sessionId:'session-33333333'}
  const threads = [codex,twin,gravity,archived,unbound,claude,cli]
  const residentPanel = dialog.getByRole('group',{name:'可派发的常驻成员'})
  const resident = suffix=>residentPanel.getByRole('checkbox',{name:new RegExp(suffix+'$','u')})
  const setThreads = rows=>page.evaluate(value=>{window.project.threads=value},rows)
  const codexGrant = {threadId:codex.id,provider:codex.provider,sessionId:codex.sessionId}
  const gravityGrant = {threadId:gravity.id,provider:gravity.provider,sessionId:gravity.sessionId}
  const grants = [codexGrant,gravityGrant]
  nativeCatalog = [...nativeCatalog,{id:'codex-alternative',label:'Alternative',efforts:['low']}]
  await page.setViewportSize({width:320,height:570})
  await setLead(undefined)
  await setThreads(threads)
  await open.click()
  await expand('members')
  assert.equal(await residentPanel.getByRole('checkbox').count(),3)
  assert.equal(await residentPanel.getByRole('checkbox',{checked:true}).count(),0)
  await residentPanel.getByText(/每次派发都需确认/u).waitFor()
  assert.match(await residentPanel.innerText(),/同名成员\s+Codex Desktop · aaaabbbb/u)
  assert.match(await residentPanel.innerText(),/Antigravity Desktop · eeeeffff/u)
  assert.equal(await resident('aaaabbbb').isDisabled(),true)
  await waitOption('账号','222222')
  await label('账号').selectOption(nativeId)
  await label('模型').selectOption('codex-fixture')
  assert.equal(await residentPanel.evaluate(node=>node.scrollWidth>node.clientWidth),false)
  await consent.check()
  await resident('aaaabbbb').check()
  await resident('eeeeffff').check()
  assert.equal(await resident('ccccdddd').isChecked(),false)
  assert.equal(await save.isDisabled(),true)
  await consent.check()
  await save.click()
  await dialog.waitFor({state:'hidden'})
  const withResidents = mutations.at(-1).action.config
  assert.deepEqual(withResidents,{...defaults,effort:'default',residents:grants})

  await page.setViewportSize({width:1200,height:900})
  await setLead({...withResidents,version:15})
  await open.click()
  await waitOption('模型','Codex synthetic')
  await expand('members')
  await expand('accounts')
  assert.equal(await resident('aaaabbbb').isChecked(),true)
  assert.equal(await resident('eeeeffff').isChecked(),true)
  await label('服务').selectOption('openrouter')
  await label('账号').selectOption(routerId)
  assert.equal(await residentPanel.getByRole('checkbox',{checked:true}).count(),0)
  await resident('aaaabbbb').check()
  await label('账号').selectOption(otherRouterId)
  assert.equal(await residentPanel.getByRole('checkbox',{checked:true}).count(),0)
  await label('服务').selectOption('codex-subscription')
  await label('账号').selectOption(nativeId)
  assert.equal(await residentPanel.getByRole('checkbox',{checked:true}).count(),0)
  await button('取消').click()
  await page.locator('dialog.lead-setup').waitFor({state:'detached'})

  const reboundCodex = {...codex,sessionId:'session-55556666'}
  await setThreads([reboundCodex,...threads.slice(1)])
  await open.click()
  await waitOption('模型','Codex synthetic')
  await dialog.getByText(/部分桌面会话已解绑或换绑/u).waitFor()
  await expand('members')
  assert.equal(await resident('aaaabbbb').count(),0)
  assert.equal(await resident('55556666').isChecked(),false)
  assert.equal(await resident('ccccdddd').isChecked(),false)
  assert.equal(await resident('eeeeffff').isChecked(),true)
  await resident('eeeeffff').uncheck()
  await consent.check()
  await save.click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(Object.hasOwn(mutations.at(-1).action.config,'residents'),false)

  const residentQueue = {...withResidents,version:16,queueChange:{stamp:'resident-queue-stamp',users:1,reports:0}}
  await setThreads(threads)
  await setLead(residentQueue)
  await open.click()
  await waitOption('模型','Alternative')
  await label('模型').selectOption('codex-alternative')
  await expand('members')
  assert.equal(await consent.isVisible(),false)
  await carryQueue.check()
  for (const [update,restore] of [
    [()=>resident('ccccdddd').check(),()=>resident('ccccdddd').uncheck()],
    [()=>resident('aaaabbbb').uncheck(),()=>resident('aaaabbbb').check()],
  ]) {
    await update()
    await unchanged.waitFor()
    assert.equal(await carryQueue.isDisabled(),true)
    await consent.check()
    assert.equal(await save.isDisabled(),true)
    await restore()
    await unchanged.waitFor({state:'hidden'})
    assert.equal(await carryQueue.isChecked(),false)
    await carryQueue.check()
    assert.equal(await consent.isVisible(),false)
  }
  await save.click()
  await dialog.waitFor({state:'hidden'})
  const residentCarry = mutations.at(-1).action
  assert.equal(residentCarry.queueStamp,residentQueue.queueChange.stamp)
  assert.deepEqual(residentCarry.config,{...withResidents,model:'codex-alternative'})

  const backgroundScope = dialog.locator('[data-background-caption]')
  const backgroundName = dialog.locator('[name=backgroundName]')
  await page.evaluate(()=>{
    window.project = {id:'background-example',name:'示例背景',projectBackground:true,coordinationVersion:5}
  })
  await open.click()
  await waitOption('账号','222222')
  await label('账号').selectOption(nativeId)
  await label('模型').selectOption('codex-fixture')
  assert.equal(await backgroundScope.textContent(),'未选择发送项目背景。')
  assert.equal(await backgroundName.isChecked(),false)
  assert.equal(await backgroundName.isVisible(),false)
  await expand('background')
  await consent.check()
  await backgroundName.check()
  assert.match(await backgroundScope.textContent(),/项目名称「示例背景」/u)
  assert.equal(await save.isDisabled(),true)
  await backgroundName.uncheck()
  await consent.check()
  await save.click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(mutations.at(-1).action.background,{name:'',note:'',reference:'',sources:[]})

  await page.evaluate(()=>{
    window.project = {
      id:'handoff-example',name:'交接示例',coordinationVersion:5,
      coordinator:{id:'existing-codex',name:'原始会话'},
      handoffCheck:{stamp:'original-handoff-check',items:[{id:'unknown',threadId:null,createdAt:'2026-01-01T00:00:00Z'}]},
      messages:[{id:'unknown',text:'已送出，结果待核对的示例。'}],
    }
  })
  await open.click()
  await waitOption('账号','222222')
  await label('账号').selectOption(nativeId)
  await label('模型').selectOption('codex-fixture')
  const adopt = dialog.locator('[name=adopt]')
  const unresolved = dialog.getByRole('group',{name:'结果待核对 · 1 条'})
  await unresolved.getByText('已送出，结果待核对的示例。',{exact:true}).waitFor()
  await consent.check()
  await adopt.check()
  assert.equal(await save.isDisabled(),true)
  await unresolved.locator('[name=handoffReviewed]').check()
  await save.click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(mutations.at(-1).action.adopt,true)
  assert.equal(mutations.at(-1).action.handoffStamp,'original-handoff-check')

  assert.equal(await page.evaluate(()=>localStorage.length+sessionStorage.length),0)
  assert.deepEqual(unexpected,[])
  assert.deepEqual(errors,[])
  console.log('Lead setup UI passed with offline Chromium fixtures.')
} finally {
  await browser.close()
}
