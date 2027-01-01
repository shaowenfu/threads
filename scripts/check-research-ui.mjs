// Real workbench and browser, using a synthetic Git repository and offline model and member fixtures.
import assert from 'node:assert/strict'
import {openDispatches} from './check-dispatch-panel.mjs'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {isAbsolute,join,relative} from 'node:path'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'

assert.ok(!process.argv.includes('--live-members'),'Only offline fixtures are supported')
const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const home=mkdtempSync(join(tmpdir(),'threads-research-ui-'))
const work=join(home,'synthetic-project')
const privateHome=join(home,'workbench')
const shots=process.env.THREADS_UI_SCREENSHOTS
const model='example/committed-research'
const key='sk-or-research-fixture'
const name='只读调研 · 合成项目'
const file='docs/inventory-rules.md'
const original='The committed inventory counts cartons in groups of four.'
const originalFile='# Inventory fixture\n'+original+'\nThis line belongs to the first committed snapshot.\n'
const dirty='The dirty inventory workbook counts loose cartons individually.'
const updated='The updated inventory policy counts each carton separately.'
const updatedFile='# Updated inventory fixture\nNew committed inventory rules supersede the first version.\n'+updated+'\n'
const policyScript='throw new Error("Project tests are forbidden in this research fixture")\n'
const questions=['请检查合成项目的已提交库存规则。','请原调研成员在同一提交上核对这个结论。']
const jobs=['首次调研库存规则','在原提交复问库存规则'].map((title,i)=>({key:'inventory-research-'+i,title,
  agent:'claude-cli',mode:'research',goal:questions[i],scope:'只核对选定提交内的合成文本。',
  deliverable:'逐行报告相对路径、行号和原文。',acceptance:'可按原提交独立核对。'}))
const calls=[],approvals=[],launches=[],external=[],pageErrors=[],fixtureErrors=[]
let app,browser,page,memberId

function git(...args) {
  return execFileSync('/usr/bin/git',args,{cwd:work,encoding:'utf8',
    env:{PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0'},stdio:['ignore','pipe','pipe']}).trim()
}
function commit(message) {
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','-c','commit.gpgsign=false','commit','-qm',message)
  return git('rev-parse','HEAD')
}

function completed(output) {
  const event={type:'response.completed',response:{id:'res-'+randomUUID(),status:'completed',model,output}}
  return new Response('data: '+JSON.stringify(event)+'\n\n',{headers:{'Content-Type':'text/event-stream'}})
}

async function upstream(url,init) {
  try {
    assert.match(url,/^https:\/\/openrouter\.ai\/api\/v1\/(key|models|responses)$/u)
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+key)
    if(url.endsWith('/key')) return Response.json({data:{disabled:false}})
    if(url.endsWith('/models')) return Response.json({data:[{id:model,name:'调研验收模型'}]})
    const request=JSON.parse(init.body)
    calls.push(request)
    assert.equal(request.store,false)
    const last=request.input.at(-1)
    if(last.role==='user') {
      const index=questions.indexOf(last.content)
      assert.ok(index>=0,'Unexpected fixture question')
      const dispatch=request.tools.find(tool=>tool.name==='dispatch')
      assert.ok(dispatch?.parameters?.properties?.mode?.enum.includes('research'),'The model tool must advertise research mode')
      if(index===1) assert.ok(memberId,'The follow-up must address the original member')
      const spec=index===0?jobs[index]:{...jobs[index],member:memberId}
      return completed([{type:'function_call',name:'dispatch',status:'completed',id:'item-'+spec.key,
        call_id:'call-'+spec.key,arguments:JSON.stringify(spec)}])
    }
    if(last.type==='function_call_output') assert.equal(JSON.parse(last.output).status,'suggested')
    else assert.equal(last.role,'assistant')
    return completed([{type:'message',role:'assistant',content:[{type:'output_text',
      text:last.type==='function_call_output'?'待确认后再启动只读调研。':'已收到合成调研回报。'}]}])
  } catch(error) {
    fixtureErrors.push(error.message)
    throw error
  }
}

async function member(task,progress) {
  const index=launches.length
  launches.push({session:task.sessionId})
  try {
    assert.equal(task.execution,'research')
    const snapshot=realpathSync(task.path)
    const inside=relative(realpathSync(privateHome),snapshot)
    assert.ok(inside && !isAbsolute(inside) && !inside.startsWith('..'),'Only read a snapshot in the temporary workbench')
    assert.notEqual(snapshot,realpathSync(work))
    assert.equal(readFileSync(join(snapshot,file),'utf8'),originalFile)
    assert.equal(existsSync(join(snapshot,'draft.txt')),false)
    assert.equal(existsSync(join(snapshot,'node_modules')),false)
    assert.equal(task.resume,index===1)
    progress('agent','正在核对已提交的合成文本。')
    return file+':2 | '+original+'\n'+file+':3 | '+(index===0?dirty:updated)
  } catch(error) {
    fixtureErrors.push(error.message)
    throw error
  }
}

try {
  mkdirSync(join(work,'docs'),{recursive:true,mode:0o700})
  mkdirSync(privateHome,{mode:0o700})
  writeFileSync(join(work,file),originalFile)
  writeFileSync(join(work,'guard.test.mjs'),policyScript)
  git('init','--quiet','--template=')
  git('add','--',file,'guard.test.mjs')
  const originalHead=commit('Initial synthetic inventory fixture')
  const shortHead=originalHead.slice(0,12)
  writeFileSync(join(work,file),originalFile.replace('This line belongs to the first committed snapshot.',dirty))
  writeFileSync(join(work,'draft.txt'),'Uncommitted inventory draft.')
  mkdirSync(join(work,'node_modules'))
  writeFileSync(join(work,'node_modules','local.txt'),'Local fixture dependency.')
  if(shots) mkdirSync(shots,{recursive:true})

  app=createWorkbenchServer(privateHome,join(privateHome,'no-codex.sock'),{dir:join(privateHome,'registry')},
    {claudeProjects:join(privateHome,'no-claude'),antigravityBrain:join(privateHome,'no-antigravity')},member,
    async()=>{throw Error('Antigravity was not authorized in this fixture')},
    (directory,options)=>createModelAccounts(directory,{...options,fetch:upstream}))
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const origin='http://127.0.0.1:'+app.server.address().port
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  const context=await browser.newContext({viewport:{width:1440,height:920},serviceWorkers:'block'})
  context.setDefaultTimeout(8000)
  await context.route('**/*',route=>{
    const request=route.request(),url=new URL(request.url())
    if(url.origin!==origin) {
      external.push(url.origin)
      return route.abort()
    }
    if(url.pathname==='/api/lead' && request.method()==='POST') {
      const body=request.postDataJSON()
      if(body.type==='approve') approvals.push(body)
    }
    return route.continue()
  })
  page=await context.newPage()
  page.on('pageerror',error=>pageErrors.push(error.message))

  const worker=page.locator('#workers')
  const confirmation=page.getByRole('dialog',{name:'确认派发',exact:true})
  const card=index=>page.locator('#brief-orders .lead-task').filter({hasText:jobs[index].title})
  const state=async()=> (await (await fetch(origin+'/api/state')).json()).projects.find(p=>p.name===name)
  async function image(label) {
    if(shots) await page.screenshot({path:join(shots,'research-'+label+'.png')})
  }
  async function checkFit(locator,label) {
    assert.ok(await locator.evaluate(element=>{
      const box=element.getBoundingClientRect()
      return box.left>=0 && box.right<=innerWidth+1 && element.scrollWidth<=element.clientWidth+1 &&
        document.documentElement.scrollWidth<=innerWidth+1
    }),label+' must fit in the viewport')
  }
  async function propose(index) {
    const input=page.locator('#write textarea')
    await input.fill(questions[index])
    await input.press('Enter')
    await openDispatches(page)
    await card(index).locator('[data-status=suggested]').waitFor()
    assert.equal(approvals.length,index)
    assert.equal(launches.length,index,'Research must wait even when text jobs can auto-dispatch')
  }
  async function openConfirmation(index) {
    await openDispatches(page)
    await card(index).getByRole('button',{name:'启动',exact:true}).click()
    await confirmation.waitFor()
    for(const label of ['只读查看已提交的 Git 快照','不含未提交改动和本地依赖','不运行项目测试','续问沿用原提交']) {
      await confirmation.getByText(label).waitFor()
    }
    assert.equal(approvals.length,index)
    assert.equal(launches.length,index)
  }
  async function confirmResearch(index) {
    await confirmation.getByRole('button',{name:'确认派发',exact:true}).click()
    await confirmation.waitFor({state:'hidden'})
    await openDispatches(page)
    await card(index).locator('[data-status=review]').waitFor()
    assert.equal(approvals.length,index+1)
    assert.equal(launches.length,index+1)
  }
  async function openMember(index) {
    await openDispatches(page)
    await card(index).getByRole('button',{name:/进入成员对话/u}).click()
    const label=worker.locator('.cli-execution')
    await label.filter({hasText:'只读调研'}).waitFor()
  }
  async function checkCitations() {
    const receipt=worker.locator('.managed-details details').filter({has:page.locator('summary').filter({hasText:'引用核对'})})
    const summary=receipt.locator('summary')
    await summary.waitFor()
    assert.match(await summary.innerText(),/引用核对\s*·\s*命中 1\s*·\s*未命中 1/u)
    if(await receipt.getAttribute('open')===null) await summary.click()
    await receipt.getByText('仅核实原文位置，结论仍需审查。').waitFor()
    await receipt.getByText(shortHead,{exact:true}).waitFor()
    await receipt.getByText(file+':2',{exact:true}).waitFor()
    assert.equal(await receipt.getByText(file+':3',{exact:true}).count(),0)
  }

  await page.goto(origin)
  await page.getByRole('button',{name:'新建项目',exact:true}).click()
  const create=page.getByRole('dialog',{name:'新建项目',exact:true})
  await create.getByRole('button',{name:'本机目录',exact:true}).click()
  await create.locator('#project-path').fill(work)
  await create.getByLabel('项目名称').fill(name)
  await create.getByRole('button',{name:'创建项目',exact:true}).click()
  await create.waitFor({state:'hidden'})
  await page.locator('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible').first().click()
  const settings=page.getByRole('dialog',{name:'自建 Coordinator',exact:true})
  await settings.getByLabel('服务',{exact:true}).selectOption('openrouter')
  await settings.getByRole('button',{name:'添加 OpenRouter 账号',exact:true}).click()
  await settings.getByLabel('OpenRouter 密钥',{exact:true}).fill(key)
  await settings.getByRole('button',{name:'连接',exact:true}).click()
  await settings.locator('#lead-profile').selectOption({index:1})
  await settings.getByLabel('模型',{exact:true}).selectOption(model)
  await settings.locator('[value=claude-cli]').check()
  await settings.getByLabel('执行策略',{exact:true}).selectOption('auto')
  await settings.locator('[name=consent]').check()
  await settings.getByRole('button',{name:'保存设置',exact:true}).click()
  await settings.waitFor({state:'hidden'})
  assert.equal((await state()).lead.policy,'auto')

  await propose(0)
  await openConfirmation(0)
  await page.keyboard.press('Escape')
  await confirmation.waitFor({state:'hidden'})
  assert.equal(launches.length,0)
  await openConfirmation(0)
  await image('confirm')
  await confirmResearch(0)
  memberId=(await state()).coordination.orders.find(order=>order.key===jobs[0].key).threadId
  assert.ok(memberId)
  await openMember(0)
  await checkCitations()
  await image('citations')

  writeFileSync(join(work,file),updatedFile)
  git('add','--',file)
  const currentHead=commit('Replace the source after initial research')
  assert.notEqual(currentHead,originalHead)
  await worker.getByRole('button',{name:'关闭详情',exact:true}).click()
  await page.setViewportSize({width:320,height:760})
  await propose(1)
  await openConfirmation(1)
  await checkFit(confirmation,'Research confirmation')
  await image('follow-confirm-narrow')
  await confirmResearch(1)
  const follow=(await state()).coordination.orders.find(order=>order.key===jobs[1].key)
  assert.equal(follow.threadId,memberId)
  assert.equal(launches[1].session,launches[0].session)
  assert.equal(git('rev-parse','HEAD'),currentHead)
  assert.equal(readFileSync(join(work,file),'utf8'),updatedFile)

  await openMember(1)
  await checkCitations()
  await checkFit(worker,'Research member pane')
  await image('citations-narrow')
  await page.reload()
  await page.locator('#breadcrumb [data-action=edit]').waitFor()
  if(!await worker.locator('.cli-execution').isVisible()) await openMember(1)
  await checkCitations()
  assert.deepEqual(external,[])
  assert.deepEqual(pageErrors,[])
  assert.deepEqual(fixtureErrors,[])
  console.log('Offline Chromium research passed: explicit confirmation, original snapshot reuse, matched and unmatched citations, reload, and 320px layout.')
} catch(error) {
  const detail=await page?.locator('#modal[open], .lead-setup[open]').allTextContents().catch(()=>[])
  console.error('Offline fixture diagnostics',JSON.stringify({dialogs:detail,calls:calls.length,approvals:approvals.length,
    launches:launches.length,external,pageErrors,fixtureErrors}))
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
