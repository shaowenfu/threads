// Real Threads UI and Responses transport against a temporary, offline workbench.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'

assert.ok(!process.argv.includes('--live-members'),'This check only supports offline fixtures')
const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const home=mkdtempSync(join(tmpdir(),'threads-clarification-ui-'))
const work=join(home,'fixture')
const shots=process.env.THREADS_UI_SCREENSHOTS
const projectName='澄清流程 · 离线验收'
const model='example/clarification'
const first='原始想法标记：做一个供两个人查看的示例。现在立即派单。'
const correction='纠正标记：只处理三条合成记录，不创建任何文件。'
const terminology='术语探索标记：多人同时提交消息，重试时希望不会生成两条记录。'
const finalText='最终执行标记：用三条合成记录说明如何避免重试重复，不需要文件。'
const guide='验收更新：解释必须能独立核对。'
const concepts=['幂等键','去重窗口','并发控制','乐观锁','请求追踪','事务边界','版本校验','至少一次投递']
  .map((term,i)=>({term,meaning:'用于合成示例的解释 '+(i+1),difference:'对照条件 '+(i+1)}))
const correctedGoal='复述目标：仅处理三条合成记录'
const initialGoal='复述目标：解释两人如何查看示例'
const pickedGoal='复述目标：用所选术语解释避免重复'
const restatement={problem:'复述问题：需要先核对范围',understanding:'复述理解标记：等待用户确认。',questions:['要保留哪个示例？']}
const finalAnswer='已收到编辑后的最终要求。'
const calls=[],requests=[],responses=[],launches=[],external=[],pageErrors=[],fixtureErrors=[]
let confirmGate
let app,browser,context

function completed(text) {
  const output=[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]
  const event={type:'response.completed',response:{id:'resp-'+randomUUID(),status:'completed',model,output,
    usage:{input_tokens:24,output_tokens:12,cost:0}}}
  return new Response('data: '+JSON.stringify(event)+'\n\n',{headers:{'Content-Type':'text/event-stream'}})
}

async function upstream(url,init) {
  try {
    assert.match(url,/^https:\/\/openrouter\.ai\/api\/v1\/(key|models|responses)$/u)
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer sk-or-clarification-fixture')
    if(url.endsWith('/key')) return Response.json({data:{disabled:false}})
    if(url.endsWith('/models')) return Response.json({data:[{id:model,name:'澄清测试模型'}]})
    const request=JSON.parse(init.body)
    calls.push(request)
    const prompt=request.input.at(-1)
    assert.equal(prompt.role,'user')
    assert.equal(request.store,false)
    if(prompt.content===finalText) {
      assert.ok(request.tools.some(tool=>tool.name==='dispatch'),'Ordinary turns can suggest dispatch')
      assert.deepEqual(request.input.filter(item=>item.role==='user').map(item=>item.content),[finalText])
      const payload=JSON.stringify(request)
      for(const privateText of [first,correction,terminology,restatement.understanding,...concepts.map(c=>c.meaning)]) {
        assert.ok(!payload.includes(privateText),'An ordinary request carried unconfirmed discussion text')
      }
      return completed(finalAnswer)
    }
    assert.deepEqual(request.tools,[])
    assert.equal(request.input.length,1)
    assert.match(request.instructions,/绝不执行任务、调用工具/u)
    if(request.instructions.includes('挑选 8 到 12 个')) {
      assert.equal(prompt.content,terminology)
      return completed(JSON.stringify({concepts}))
    }
    const goal=prompt.content.includes(terminology)?pickedGoal:prompt.content.includes(correction)?correctedGoal:initialGoal
    return completed(JSON.stringify({goal,...restatement}))
  } catch(error) {
    fixtureErrors.push(error.message)
    throw error
  }
}

async function member(task) {
  launches.push(task)
  throw Error('No member should launch during this check')
}

try {
  mkdirSync(work,{mode:0o700})
  if(shots) mkdirSync(shots,{recursive:true})
  app=createWorkbenchServer(home,join(home,'no-codex.sock'),{dir:join(home,'registry')},
    {claudeProjects:join(home,'no-claude'),antigravityBrain:join(home,'no-antigravity')},
    member,member,(directory,options)=>createModelAccounts(directory,{...options,fetch:upstream}))
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const origin='http://127.0.0.1:'+app.server.address().port
  const state=async()=> (await (await fetch(origin+'/api/state')).json()).projects.find(p=>p.name===projectName)
  async function until(label,check) {
    const deadline=Date.now()+8000
    let project
    do {
      project=await state()
      if(check(project)) return project
      await wait(30)
    } while(Date.now()<deadline)
    assert.fail(label+' '+JSON.stringify({turns:project?.coordination?.turns.map(t=>[t.status,t.error?.code,t.clarification?.state]),fixtureErrors}))
  }

  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  context=await browser.newContext({viewport:{width:1440,height:920},serviceWorkers:'block'})
  context.setDefaultTimeout(8000)
  context.on('page',tab=>tab.on('pageerror',error=>pageErrors.push(error.message)))
  context.on('response',response=>{
    const request=response.request()
    if(new URL(response.url()).origin===origin && new URL(response.url()).pathname==='/api/lead' && request.method()==='POST') {
      responses.push({type:request.postDataJSON().type,status:response.status()})
    }
  })
  await context.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url())
    if(url.origin!==origin) {
      external.push(url.origin)
      return route.abort()
    }
    if(url.pathname==='/api/lead' && request.method()==='POST') {
      const data=request.postDataJSON()
      requests.push(data)
      if(confirmGate && data.type==='confirmClarification') {
        const gate=confirmGate
        if(++gate.count===2) gate.ready.resolve()
        await gate.release.promise
      }
    }
    return route.continue()
  })
  const page=await context.newPage()
  const input=tab=>tab.locator('#write textarea')
  const intent=tab=>tab.locator('#write .draft-intent')
  const answer=(tab,text)=>tab.locator('#timeline .draft-answer').filter({hasText:text}).last()
  const confirmation=tab=>tab.getByRole('dialog',{name:'确认最终要求',exact:true})
  const sendButton=tab=>confirmation(tab).getByRole('button',{name:'确认并发送',exact:true})
  const confirmations=()=>requests.filter(request=>request.type==='confirmClarification')
  const image=async(tab,name)=>{if(shots) await tab.screenshot({path:join(shots,'clarification-'+name+'.png')})}

  async function discuss(tab,kind,text) {
    await intent(tab).selectOption(kind)
    await input(tab).fill(text)
    await input(tab).press('Enter')
  }
  async function openConfirmation(tab,text) {
    await answer(tab,text).getByRole('button',{name:'确认并继续',exact:true}).click()
    const dialog=confirmation(tab)
    await dialog.locator('textarea[name=text]').waitFor()
    return dialog
  }
  async function protectedState(expectedCalls) {
    const current=await state()
    assert.equal(calls.length,expectedCalls)
    assert.ok(current.coordination.turns.every(turn=>turn.clarification))
    assert.deepEqual(current.coordination.orders,[])
    assert.deepEqual(launches,[])
    assert.ok(requests.every(request=>!['approve','dispatch'].includes(request.type)))
    return current
  }

  await page.goto(origin)
  await page.getByRole('button',{name:'新建项目',exact:true}).click()
  const create=page.locator('#modal')
  await create.getByLabel('项目名称').fill(projectName)
  await create.getByRole('button',{name:'创建项目',exact:true}).click()
  await create.waitFor({state:'hidden'})
  const initial=await until('Temporary project was not created',project=>!!project)
  const selected=await fetch(origin+'/api/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({type:'editProject',requestId:randomUUID(),projectId:initial.id,path:work,name:projectName})})
  assert.ok(selected.ok)
  await page.locator('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible').first().click()
  const settings=page.getByRole('dialog',{name:'自建 Coordinator',exact:true})
  await settings.getByLabel('服务',{exact:true}).selectOption('openrouter')
  await settings.getByRole('button',{name:'添加 OpenRouter 账号',exact:true}).click()
  await settings.getByLabel('OpenRouter 密钥',{exact:true}).fill('sk-or-clarification-fixture')
  await settings.getByRole('button',{name:'连接',exact:true}).click()
  await settings.locator('#lead-profile').selectOption({index:1})
  await settings.getByLabel('模型',{exact:true}).selectOption(model)
  await settings.locator('[value=claude-cli]').check()
  await settings.getByLabel('执行策略',{exact:true}).selectOption('auto')
  await settings.locator('[name=consent]').check()
  await settings.getByRole('button',{name:'保存设置',exact:true}).click()
  await settings.waitFor({state:'hidden'})
  await intent(page).waitFor()
  await protectedState(0)

  await discuss(page,'in-your-own-words',first)
  await answer(page,initialGoal).waitFor()
  await image(page,'restate')
  assert.equal((await protectedState(1)).coordination.clarification.draft,first)
  await answer(page,initialGoal).getByRole('button',{name:'补充或纠正',exact:true}).click()
  assert.equal(await input(page).evaluate(field=>field===document.activeElement),true)
  await input(page).fill(correction)
  await input(page).press('Enter')
  await answer(page,correctedGoal).waitFor()
  const corrected=await protectedState(2)
  assert.match(corrected.coordination.clarification.draft,/原始想法标记.*\n\n补充说明\n纠正标记/u)
  assert.equal(calls.at(-1).input[0].content,corrected.coordination.clarification.draft)
  await page.reload()
  await answer(page,correctedGoal).waitFor()
  assert.equal(await intent(page).inputValue(),'in-your-own-words')
  assert.equal(await answer(page,initialGoal).getByRole('button',{name:'确认并继续',exact:true}).count(),0)
  const cancel=await openConfirmation(page,correctedGoal)
  assert.equal(await cancel.locator('textarea[name=text]').inputValue(),corrected.coordination.clarification.draft)
  await cancel.getByRole('button',{name:'取消',exact:true}).click()
  assert.equal(confirmations().length,0)
  await protectedState(2)

  const other=await context.newPage()
  await other.goto(origin)
  await other.locator('#projects').getByRole('button',{name:projectName,exact:true}).click()
  await openConfirmation(other,correctedGoal)
  await page.locator('#write .draft-end').click()
  await page.getByRole('dialog',{name:'结束本次讨论',exact:true}).getByRole('button',{name:'结束讨论',exact:true}).click()
  await until('Discussion remained open after dismissal',p=>!p?.coordination?.clarification)
  await sendButton(other).click()
  await confirmation(other).getByRole('alert').filter({hasText:/讨论稿已变化/u}).waitFor()
  await confirmation(other).getByRole('button',{name:'取消',exact:true}).click()
  assert.equal(confirmations().length,1)
  assert.equal((await protectedState(2)).coordination.turns.at(-1).clarification.state,'dismissed')

  await page.setViewportSize({width:320,height:720})
  await discuss(page,'reframe',terminology)
  const suggestions=answer(page,'8 个相关概念')
  await suggestions.waitFor()
  assert.equal(await suggestions.getByRole('checkbox').count(),8)
  assert.equal(await suggestions.getByRole('button',{name:'带入复述',exact:true}).isDisabled(),true)
  assert.equal(await suggestions.getByRole('button',{name:'确认并继续',exact:true}).count(),0)
  await suggestions.getByRole('checkbox',{name:concepts[0].term,exact:true}).check()
  await suggestions.getByRole('checkbox',{name:concepts[2].term,exact:true}).check()
  assert.ok(await suggestions.getByRole('checkbox').evaluateAll(fields=>fields.every(input=>{
    const row=input.closest('label').getBoundingClientRect(),box=input.getBoundingClientRect()
    return box.width>=12 && box.left>row.left && box.right<row.right && box.left>=0 && box.right<=innerWidth
  })),'Each choice must be fully inside its row on narrow screens')
  await image(page,'terms-narrow')
  await suggestions.getByRole('button',{name:'带入复述 · 2',exact:true}).click()
  const selectedTerms=await input(page).inputValue()
  for(const choice of [concepts[0],concepts[2]]) assert.ok(selectedTerms.includes(choice.term+'（'+choice.meaning+'）'))
  assert.ok(!selectedTerms.includes(concepts[1].term))
  assert.equal(await intent(page).inputValue(),'in-your-own-words')
  assert.equal(await input(page).evaluate(field=>field===document.activeElement),true)
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320)
  await protectedState(3)
  await input(page).press('Enter')
  await answer(page,pickedGoal).waitFor()
  assert.equal(calls.at(-1).input[0].content,terminology+'\n\n补充说明\n'+selectedTerms)
  await protectedState(4)
  const narrowDialog=await openConfirmation(page,pickedGoal)
  const finalBox=narrowDialog.locator('textarea[name=text]')
  const bounds=await finalBox.boundingBox()
  assert.ok(bounds && bounds.x>=0 && bounds.x+bounds.width<=321,'Final text editor fits the narrow viewport')
  await openConfirmation(other,pickedGoal)
  await narrowDialog.getByRole('button',{name:'取消',exact:true}).click()

  await page.getByRole('button',{name:'设置要求',exact:true}).click()
  const guideDialog=page.getByRole('dialog',{name:'固定项目要求',exact:true})
  await guideDialog.getByLabel('目标',{exact:true}).fill(guide)
  await guideDialog.getByRole('button',{name:'保存要求',exact:true}).click()
  await guideDialog.waitFor({state:'hidden'})
  const renewed=await until('Project requirements did not renew the clarification basis',p=>p?.coordination?.guide.goal===guide)
  assert.notEqual(renewed.coordination.clarification.version,renewed.lead.version)
  await sendButton(other).click()
  await confirmation(other).getByRole('alert').filter({hasText:/请刷新主会话|重新复述/u}).waitFor()
  await confirmation(other).getByRole('button',{name:'取消',exact:true}).click()
  assert.equal(confirmations().length,2)
  await protectedState(4)
  await answer(page,pickedGoal).getByRole('button',{name:'按新设置复述',exact:true}).click()
  await answer(page,pickedGoal).getByRole('button',{name:'确认并继续',exact:true}).waitFor()
  assert.equal((await protectedState(5)).coordination.clarification.version,(await state()).lead.version)

  const editor=await openConfirmation(page,pickedGoal)
  const duplicate=await openConfirmation(other,pickedGoal)
  assert.equal(await editor.locator('textarea[name=text]').inputValue(),terminology+'\n\n补充说明\n'+selectedTerms)
  await editor.locator('textarea[name=text]').fill(finalText)
  await duplicate.locator('textarea[name=text]').fill(finalText)
  await image(page,'final-confirmation')
  await protectedState(5)
  const tabs=[page,other]
  const replies=tabs.map(tab=>tab.waitForResponse(response=>new URL(response.url()).pathname==='/api/lead' &&
    response.request().method()==='POST' && response.request().postDataJSON().type==='confirmClarification'))
  confirmGate={count:0,ready:Promise.withResolvers(),release:Promise.withResolvers()}
  try {
    await Promise.all([
      sendButton(page).click(),
      sendButton(other).click(),
      Promise.race([confirmGate.ready.promise,wait(8000,undefined,{ref:false}).then(()=>assert.fail('Two browser confirmations did not reach the gate'))]),
    ])
    assert.equal(confirmGate.count,2)
  } finally {
    confirmGate.release.resolve()
    confirmGate=undefined
  }
  const results=(await Promise.all(replies)).map(response=>response.status())
  assert.deepEqual(results.toSorted(),[200,409])
  await confirmation(tabs[results.indexOf(200)]).waitFor({state:'hidden'})
  await confirmation(tabs[results.indexOf(409)]).getByRole('alert').filter({hasText:/讨论稿已变化/u}).waitFor()
  const accepted=await until('Final requirement did not complete',p=>p?.coordination?.turns.some(t=>t.input===finalText&&t.status==='completed'))
  await page.locator('#timeline').getByText(finalAnswer,{exact:true}).waitFor()
  assert.equal(confirmations().length,4)
  const contenders=confirmations().slice(-2)
  assert.equal(new Set(contenders.map(request=>request.requestId)).size,2)
  assert.equal(new Set(contenders.map(request=>request.id)).size,1)
  assert.ok(contenders.every(request=>request.confirm===true && request.text===finalText))
  assert.deepEqual(accepted.coordination.turns.filter(t=>!t.clarification).map(t=>t.input),[finalText])
  assert.equal(accepted.coordination.turns.find(t=>t.id===contenders[0].id).clarification.state,'confirmed')
  assert.equal(accepted.coordination.turns.find(t=>t.id===contenders[0].id).clarification.confirmedTurn,
    accepted.coordination.turns.find(t=>t.input===finalText).id)
  assert.deepEqual(accepted.coordination.orders,[])
  assert.deepEqual(launches,[])
  assert.equal(calls.length,6)
  assert.deepEqual(responses.filter(row=>row.type==='confirmClarification').map(row=>row.status).sort(),
    [200,409,409,409])
  assert.deepEqual(responses.filter(row=>row.status>=400 && row.type!=='confirmClarification'),[])
  assert.deepEqual(pageErrors,[])
  assert.deepEqual(external,[])
  assert.deepEqual(fixtureErrors,[])
  console.log('Clarification UI passed with offline Chromium, including stale and concurrent confirmation.')
} catch(error) {
  const details=await Promise.all((context?.pages()??[]).map(tab=>tab.evaluate(()=>({
    dialog:document.querySelector('#modal[open]')?.innerText,
    draft:document.querySelector('#write textarea')?.value,
    notice:document.querySelector('#toast:not([hidden])')?.textContent,
  })).catch(()=>null)))
  console.error('Offline fixture diagnostics',JSON.stringify({details,fixtureErrors,pageErrors,responses}))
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
