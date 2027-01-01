// Actual workbench, browser and Responses transport using synthetic local data.
import assert from 'node:assert/strict'
import {openOptions,showOrder} from './check-dispatch-panel.mjs'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'

assert.ok(!process.argv.includes('--live-members'),'Only offline fixtures are supported')
const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const home=mkdtempSync(join(tmpdir(),'threads-project-background-ui-'))
const shots=process.env.THREADS_UI_SCREENSHOTS
const model='example/project-background'
const key='sk-or-project-background-fixture'
const secret='SYNTHETIC_ENV_VALUE_NEVER_SHARED'
const north={name:'合成项目 · 北岸',readme:'北岸说明标记：项目管理三份合成库存记录。',rules:'北岸规则标记：这是未选取的本机说明。',
  note:'北岸用户说明标记：只讨论文字示例。',reference:'北岸用户出处标记：离线验收草稿。'}
const south={name:'合成项目 · 南岸',readme:'南岸说明标记：准备一份合成到货流水。',rules:'南岸规则标记：这是未选取的本机说明。',
  note:'南岸用户说明标记：只整理收据。',reference:'南岸用户出处标记：本机样例索引。'}
const revised={note:'北岸修订说明标记：增加对照条件。',reference:'北岸修订出处标记：离线验收修订稿。'}
const first='第一次提问。请建议一项独立的纯文字核对。'
const job={key:'text-check',title:'一项纯文字核对',agent:'claude-cli',mode:'review',goal:'核对 2 + 3 的合成样例。',
  scope:'只使用这一行文字。',deliverable:'一行算式。',acceptance:'算式正确。'}
const result='成员证据：2 + 3 = 5。'
const reply=text=>'离线模型已处理：'+text
const background=project=>[project.name,project.readme,project.note,project.reference]
const calls=[],external=[],pageErrors=[],memberPrompts=[]
let app,browser,page

function completed(output) {
  const event={type:'response.completed',response:{id:'resp-'+randomUUID(),status:'completed',model,output}}
  return new Response('data: '+JSON.stringify(event)+'\n\n',{headers:{'Content-Type':'text/event-stream'}})
}
const answer=text=>completed([{type:'message',role:'assistant',content:[{type:'output_text',text}]}])

async function upstream(url,init) {
  assert.match(url,/^https:\/\/openrouter\.ai\/api\/v1\/(key|models|responses)$/u)
  assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+key)
  if(url.endsWith('/key')) return Response.json({data:{disabled:false}})
  if(url.endsWith('/models')) return Response.json({data:[{id:model,name:'离线背景验收模型'}]})
  const request=JSON.parse(init.body)
  const last=request.input.at(-1)
  calls.push(request)
  if(last.type==='function_call_output') return answer(reply(first))
  if(last.role==='assistant') return answer('已收到合成成员的回报。')
  assert.equal(last.role,'user')
  if(last.content===first) return completed([{type:'function_call',status:'completed',id:'item-check',
    call_id:'call-check',name:'dispatch',arguments:JSON.stringify(job)}])
  return answer(reply(last.content))
}

async function member(task,progress) {
  memberPrompts.push(task.text)
  assert.equal(task.path,north.path)
  progress('agent','正在核对合成样例。')
  return result
}

try {
  for(const [folder,project] of [['north',north],['south',south]]) {
    project.path=join(home,folder)
    mkdirSync(project.path,{mode:0o700})
    writeFileSync(join(project.path,'README.md'),'# 示例\n\n'+project.readme+'\n')
    writeFileSync(join(project.path,'AGENTS.md'),'# 本机约定\n\n'+project.rules+'\n')
    writeFileSync(join(project.path,'.env'),'LOCAL_ONLY='+secret+'\n')
  }
  if(shots) mkdirSync(shots,{recursive:true})
  app=createWorkbenchServer(home,join(home,'no-codex.sock'),{dir:join(home,'registry')},
    {claudeProjects:join(home,'no-claude'),antigravityBrain:join(home,'no-antigravity')},member,
    async()=>{throw Error('Antigravity was not authorized in this fixture')},
    (directory,options)=>createModelAccounts(directory,{...options,fetch:upstream}))
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const origin='http://127.0.0.1:'+app.server.address().port
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  const context=await browser.newContext({viewport:{width:1440,height:920},serviceWorkers:'block'})
  context.setDefaultTimeout(8000)
  await context.route('**/*',route=>{
    const url=new URL(route.request().url())
    if(url.origin===origin) return route.continue()
    external.push(url.origin)
    return route.abort()
  })
  page=await context.newPage()
  page.on('pageerror',error=>pageErrors.push(error.message))
  const settings=page.locator('.lead-setup')
  const editor=page.locator('.background-dialog')
  const source=(panel,file)=>panel.locator('.background-source').filter({hasText:file})
  const selected=(panel,file)=>source(panel,file).getByRole('checkbox')
  const field=(panel,name)=>panel.locator('[name='+name+']')

  async function image(name) {
    if(shots) await page.screenshot({path:join(shots,'project-background-'+name+'.png')})
  }

  async function preview(panel,project) {
    const before=calls.length
    const [response]=await Promise.all([
      page.waitForResponse(response=>response.url()===origin+'/api/lead' && response.request().method()==='POST' &&
        response.request().postDataJSON()?.type==='previewBackground'),
      panel.locator('button[data-preview-background]').click(),
    ])
    assert.ok(response.ok(),'Project preview failed: '+response.status())
    assert.ok(!(await response.text()).includes(secret),'The preview response must not include the synthetic environment value')
    await source(panel,'README.md').getByText(project.readme).waitFor()
    await source(panel,'AGENTS.md').getByText(project.rules).waitFor()
    assert.ok(!(await panel.textContent()).includes(secret),'Preview must not read the synthetic environment file')
    assert.equal(await source(panel,'.env').count(),0)
    assert.equal(calls.length,before,'Opening a local preview must not call the model')
  }

  async function createProject(project,{connect=false}={}) {
    await page.getByRole('button',{name:'新建项目',exact:true}).click()
    const create=page.getByRole('dialog',{name:'新建项目',exact:true})
    await create.getByRole('button',{name:'本机目录',exact:true}).click()
    await create.locator('#project-path').fill(project.path)
    await create.getByLabel('项目名称').fill(project.name)
    await create.getByRole('button',{name:'创建项目',exact:true}).click()
    await create.waitFor({state:'hidden'})
    await page.locator('#breadcrumb').getByRole('button',{name:project.name,exact:true}).waitFor()
    await page.locator('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible').first().click()
    await settings.getByLabel('服务',{exact:true}).selectOption('openrouter')
    if(connect) {
      await settings.getByRole('button',{name:'添加 OpenRouter 账号',exact:true}).click()
      await settings.getByLabel('OpenRouter 密钥',{exact:true}).fill(key)
      await settings.getByRole('button',{name:'连接',exact:true}).click()
    }
    await settings.locator('#lead-profile').selectOption({index:1})
    await settings.getByLabel('模型',{exact:true}).selectOption(model)
    if(project===north) {
      await settings.locator('[data-lead-members] > summary').click()
      await settings.locator('[value=claude-cli]').check()
    }
    await settings.locator('[data-lead-background] > summary').click()
    const panel=settings.locator('.project-background')
    assert.equal(await field(panel,'backgroundName').isChecked(),false)
    await field(panel,'backgroundName').check()
    await preview(panel,project)
    for(const file of ['README.md','AGENTS.md']) assert.equal(await selected(panel,file).isChecked(),false)
    await selected(panel,'README.md').check()
    await field(panel,'backgroundNote').fill(project.note)
    await field(panel,'backgroundReference').fill(project.reference)
    if(project===north) {
      await panel.evaluate(node=>node.scrollIntoView({block:'start'}))
      await image('setup-preview')
    }
    assert.equal(calls.length,0)
    assert.equal(await field(panel,'backgroundAuto').isChecked(),false)
    assert.equal(await field(panel,'backgroundCli').isChecked(),false)
    const consent=settings.locator('[name=consent]')
    if(await consent.isVisible()) await consent.check()
    await settings.getByRole('button',{name:'保存设置',exact:true}).click()
    await settings.waitFor({state:'hidden'})
  }

  async function ask(text,{include,exclude}) {
    const input=page.locator('#write textarea')
    await input.fill(text)
    await input.press('Enter')
    await page.locator('#timeline').getByText(reply(text),{exact:true}).waitFor()
    const requests=calls.filter(request=>request.input.at(-1)?.role==='user'&&request.input.at(-1).content===text)
    assert.equal(requests.length,1)
    assert.equal(requests[0].store,false)
    const payload=JSON.stringify(requests[0])
    for(const marker of include) assert.ok(payload.includes(marker),'Missing authorized context: '+marker)
    for(const marker of [...exclude,north.rules,south.rules,secret]) assert.ok(!payload.includes(marker),'Unexpected context: '+marker)
  }

  async function editBackground() {
    await (await openOptions(page)).locator('button[data-edit-background]').click()
    await editor.waitFor()
    return editor.locator('.project-background')
  }

  async function saveBackground() {
    await editor.getByRole('button',{name:/^保存/u}).click()
    await editor.waitFor({state:'hidden'})
  }

  await page.goto(origin)
  await createProject(south,{connect:true})
  await createProject(north)
  await image('first-message')
  await editBackground()
  assert.equal(await field(editor,'backgroundNote').inputValue(),north.note)
  await page.keyboard.press('Escape')
  await editor.waitFor({state:'hidden'})
  assert.equal(calls.length,0)
  await ask(first,{include:background(north),exclude:background(south)})
  const card=page.locator('#timeline .lead-task[data-order]').filter({hasText:job.title})
  const id=await card.getAttribute('data-order')
  assert.ok(id)
  assert.equal(memberPrompts.length,0)
  await card.locator('[data-action=lead-approve]').click()
  const approval=page.getByRole('dialog',{name:'确认派发'})
  await approval.getByText('给成员的任务正文').waitFor()
  assert.ok((await approval.textContent()).includes(job.goal))
  assert.equal(memberPrompts.length,0)
  await approval.getByRole('button',{name:'确认派发',exact:true}).click()
  await approval.waitFor({state:'hidden'})
  await page.locator('#timeline').getByText('已收到合成成员的回报。',{exact:true}).waitFor()
  await page.locator('#timeline details.lead-turn-details:not([open])').locator('.lead-task[data-order="'+id+'"]').waitFor({state:'attached'})
  const reported=await showOrder(page,id)
  await reported.locator('[data-status=review]').waitFor()
  assert.equal(await reported.locator('[data-action=lead-approve]').count(),0)
  assert.equal(memberPrompts.length,1)
  assert.ok(memberPrompts[0].includes(job.goal))
  for(const marker of [...background(north),...background(south),north.rules,south.rules,secret]) {
    assert.ok(!memberPrompts[0].includes(marker),'Unexpected background in a member prompt: '+marker)
  }

  const selectProject=project=>page.locator('#projects').getByRole('button',{name:project.name,exact:true}).click()
  await selectProject(south)
  await ask('另一个项目的首轮消息。',{include:background(south),exclude:background(north)})
  await selectProject(north)

  await page.setViewportSize({width:320,height:760})
  const edit=await editBackground()
  await preview(edit,north)
  assert.equal(await field(edit,'backgroundName').isChecked(),true)
  assert.equal(await selected(edit,'README.md').isChecked(),true)
  assert.equal(await selected(edit,'AGENTS.md').isChecked(),false)
  assert.equal(await field(edit,'backgroundNote').inputValue(),north.note)
  assert.equal(await field(edit,'backgroundReference').inputValue(),north.reference)
  assert.ok(await editor.evaluate(dialog=>{
    const box=dialog.getBoundingClientRect()
    return box.left>=0 && box.right<=innerWidth+1 && dialog.scrollWidth<=dialog.clientWidth+1 &&
      document.documentElement.scrollWidth<=innerWidth+1
  }),'Background editor must fit a 320px viewport')
  await field(edit,'backgroundNote').fill(revised.note)
  await field(edit,'backgroundReference').fill(revised.reference)
  await image('edit-narrow')
  await saveBackground()
  await page.reload()
  await ask('刷新后请核对更新的背景。',{include:[north.name,north.readme,revised.note,revised.reference],
    exclude:[north.note,north.reference,...background(south)]})

  const revoke=await editBackground()
  assert.equal(await field(revoke,'backgroundNote').inputValue(),revised.note)
  assert.equal(await field(revoke,'backgroundReference').inputValue(),revised.reference)
  await preview(revoke,north)
  await field(revoke,'backgroundName').uncheck()
  await selected(revoke,'README.md').uncheck()
  await field(revoke,'backgroundNote').fill('')
  await field(revoke,'backgroundReference').fill('')
  await saveBackground()
  await page.reload()
  await ask('刷新后请继续，此时已撤回项目背景。',{include:[],exclude:[...background(north),...background(south),revised.note,revised.reference]})
  await image('after-revoke')
  assert.deepEqual(external,[])
  assert.deepEqual(pageErrors,[])
  console.log('Project background passed in offline Chromium: first turn, project and member isolation, edits, revocation, reload and narrow layout.')
} catch(error) {
  const detail=await page?.locator('#modal[open], .background-dialog[open], .lead-setup[open]').allTextContents().catch(()=>[])
  console.error('Offline fixture diagnostics',JSON.stringify({dialogs:detail,modelCalls:calls.length,external,pageErrors}))
  throw error
} finally {
  await browser?.close()
  if(app?.server.listening) {
    const closed=once(app.server,'close')
    app.close()
    await closed
  }
  rmSync(home,{recursive:true,force:true})
}
