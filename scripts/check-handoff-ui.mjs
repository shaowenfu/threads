// Node 24 + Chromium integration. The workbench is real. Its model and Desktop are synthetic.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {WebSocketServer} from 'ws'
import {createWorkbenchServer} from '../apps/web/src/index.ts'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const provider='openrouter', model='fixture/phase5', profileId=randomUUID()
const fixtureKey='sk-or-synthetic-phase5-only'
const answer=text=>'模拟主模型回复：'+text

async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'threads-handoff-ui-'))
  const home=join(root,'workbench'), path=join(root,'project')
  for(const dir of [home,path]) mkdirSync(dir,{mode:0o700})
  const socket=join(home,'fake-codex.sock')
  const control=createServer()
  const desktop=new WebSocketServer({server:control})
  const original={id:randomUUID(),name:'原有 Codex 会话',cwd:path,source:'vscode',status:{type:'idle'}}
  const deliveries=[], turns=[], uncertainInputs=[], modelCalls=[], requests=[], unexpected=[], pageErrors=[]
  const hold=Promise.withResolvers()
  let browser,app,connected=false,heldText
  t.after(async()=>{
    hold.resolve()
    await browser?.close()
    if(app?.server.listening) {
      const closed=once(app.server,'close')
      app.close()
      await closed
    }
    for(const client of desktop.clients) client.terminate()
    desktop.close()
    await new Promise(resolve=>control.close(resolve))
    rmSync(root,{recursive:true,force:true})
    assert.deepEqual(unexpected,[])
    assert.deepEqual(pageErrors,[])
  })

  function record(text,clientId) {
    const turn={id:randomUUID(),status:'inProgress',startedAt:Date.now()/1000,
      items:[{id:randomUUID(),type:'userMessage',clientId,content:[{type:'text',text}]}]}
    turns.unshift(turn)
    return turn
  }
  function finish(turn,text) {
    turn.status='completed'
    turn.completedAt=Date.now()/1000
    turn.items.push({id:randomUUID(),type:'agentMessage',phase:'final_answer',text})
  }
  finish(record('接管前的合成问题'), '接管前的原 Desktop 历史。')
  desktop.on('connection',client=>client.on('message',frame=>{
    const {id,method,params}=JSON.parse(frame)
    if(method==='initialized') return
    let result={}
    if(method==='thread/list') result={data:[original]}
    else if(method==='thread/turns/list') result={data:turns.slice(0,params.limit)}
    else if(method==='thread/queue/list') result={data:[]}
    else if(method==='thread/items/list') {
      const turn=turns.find(row=>row.id===params.turnId)
      const items=turn ? (params.sortDirection==='desc' ? turn.items.toReversed() : turn.items) : []
      result={data:items.map(item=>({turnId:turn.id,item}))}
    } else if(method==='thread/queue/add') {
      const text=params.input[0].text
      const turn=record(text,params.clientUserMessageId)
      deliveries.push({sessionId:params.threadId,text,turn})
      result={queuedSubmission:{id:randomUUID(),clientUserMessageId:params.clientUserMessageId}}
    } else if(method==='turn/steer') {
      // The request reached Desktop, but its reply has no matching turn receipt.
      uncertainInputs.push(params.input[0].text)
    } else if(method!=='initialize') unexpected.push(method)
    client.send(JSON.stringify({id,result}))
  }))
  control.listen(socket)
  await once(control,'listening')
  chmodSync(socket,0o600)

  function accounts(_home,{changed}) {
    return {
      state:()=>({accounts:connected ? [{provider,profileId,status:'ready',canInfer:true,
        models:[{id:model,label:'Phase 5 fixture model'}]}] : []}),
      execute(action) {
        assert.deepEqual(action,{type:'connectOpenRouter',key:fixtureKey})
        connected=true
        changed()
        return {profileId}
      },
      provider(id,profile) {
        if(!connected || id!==provider || profile!==profileId) return
        return {id,async *streamTurn(turn) {
          const text=turn.messages.at(-1).text
          modelCalls.push({text,model:turn.model,conversation:turn.conversationId,messages:structuredClone(turn.messages)})
          if(text===heldText) await hold.promise
          yield {type:'completed',actualModel:model,responseId:randomUUID(),text:answer(text),toolCalls:[],
            continuation:{},opaqueCharacters:0}
        }}
      },
      close() {},
    }
  }
  const forbidden=()=>{throw Error('The fixture may not launch any native process')}
  app=createWorkbenchServer(home,socket,{dir:join(home,'claude-registry')},
    {claudeProjects:join(home,'claude-history'),antigravityBrain:join(home,'agy-history')},forbidden,forbidden,accounts)
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const origin='http://127.0.0.1:'+app.server.address().port
  const snapshot=async()=> (await fetch(origin+'/api/state')).json()
  const find=async name=> (await snapshot()).projects.find(p=>p.name===name)
  async function post(route,action,status=200) {
    const response=await fetch(origin+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({requestId:randomUUID(),...action})})
    const value=await response.json()
    assert.equal(response.status,status,value.error)
    return value
  }
  async function until(label,read) {
    const deadline=Date.now()+12_000
    do {
      const result=await read()
      if(result) return result
      await wait(25)
    } while(Date.now()<deadline)
    assert.fail(label)
  }

  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  const context=await browser.newContext({viewport:{width:1280,height:800}})
  const page=await context.newPage()
  page.setDefaultTimeout(12_000)
  page.on('pageerror',error=>pageErrors.push(error.message))
  await context.route('**/*',route=>{
    const request=route.request()
    const url=new URL(request.url())
    if(url.origin!==origin) {
      unexpected.push(url.origin)
      return route.abort()
    }
    if(request.method()==='POST') requests.push({route:url.pathname,action:request.postDataJSON()})
    return route.continue()
  })
  const modal=page.getByRole('dialog')
  const modelDialog=page.getByRole('dialog',{name:'自建 Coordinator'})
  const composer=page.locator('#write textarea')
  const center=page.locator('#timeline')
  const workers=page.locator('#workers')
  const child=workers.locator('.child-write textarea')
  const handoff=page.locator('.lead-handoff')
  const row=name=>page.locator('#projects .project-row').filter({has:page.getByRole('button',{name,exact:true})})
  async function create(name) {
    await page.getByRole('button',{name:'新建项目',exact:true}).click()
    await modal.getByLabel('项目名称').fill(name)
    await modal.getByRole('button',{name:'创建项目',exact:true}).click()
    await modal.waitFor({state:'hidden'})
    await row(name).waitFor()
    return find(name)
  }
  async function configure(first=false) {
    const save=modelDialog.getByRole('button',{name:'保存设置',exact:true})
    await modelDialog.getByLabel('服务',{exact:true}).selectOption(provider)
    if(first) {
      assert.equal(await save.isDisabled(),true)
      await modelDialog.getByRole('button',{name:'添加 OpenRouter 账号',exact:true}).click()
      await modelDialog.getByLabel('OpenRouter 密钥',{exact:true}).fill(fixtureKey)
      await modelDialog.getByRole('button',{name:'连接',exact:true}).click()
    }
    await modelDialog.getByLabel('账号',{exact:true}).selectOption(profileId)
    await modelDialog.getByLabel('模型',{exact:true}).selectOption(model)
    const consent=modelDialog.locator('[name=consent]')
    await consent.check()
    return save
  }
  const send=async (input,text)=>{await input.fill(text);await input.press('Enter')}
  await page.goto(origin)
  return {page,composer,center,child,workers,modal,modelDialog,handoff,row,create,configure,find,post,until,
    send,original,deliveries,record,finish,uncertainInputs,modelCalls,requests,holdModel(text){heldText=text;return hold.resolve}}
}

test('phase 5 keeps project drafts, model and conversation across mode and Codex role changes',{timeout:70_000},async t=>{
  const f=await fixture(t)
  const {page,composer,center,child,workers,modal,modelDialog,handoff,modelCalls,requests,deliveries}=f
  const newName='第五阶段新项目'
  const project=await f.create(newName)
  assert.equal(project.coordinationVersion,5)
  const initial='新项目的合成草稿'
  await composer.fill(initial)
  await composer.press('Enter')
  const draft=await composer.inputValue()
  assert.match(draft,/\n/u)
  await page.reload()
  await page.locator('#write [data-setup-draft]').waitFor()
  assert.equal(await composer.inputValue(),draft)
  assert.deepEqual(modelCalls,[])
  assert.equal(requests.filter(row=>row.action.type==='send').length,0)
  await page.getByRole('button',{name:'设置自建 Coordinator',exact:true}).click()
  const firstSave=await f.configure(true)
  await firstSave.click()
  await modelDialog.waitFor({state:'hidden'})
  await page.locator('#write form[data-lead]:not([data-lead=""])').waitFor()
  assert.equal(await composer.inputValue(),draft)
  assert.deepEqual(modelCalls,[])
  assert.deepEqual(deliveries,[])
  const release=f.holdModel(initial)
  await composer.press('Enter')
  await f.until('first request did not reach the model',()=>modelCalls.length===1)
  assert.equal(modelCalls[0].text,initial)
  const before=await f.find(newName)
  assert.equal(before.coordination.turns[0].status,'running')
  const work=page.getByRole('button',{name:'持续工作',exact:true})
  await work.click()
  await page.getByText(/下一轮按计划和验收推进/u).waitFor()
  assert.equal((await f.find(newName)).lead.conversation,before.lead.conversation)
  assert.equal((await f.find(newName)).coordination.turns[0].status,'running')
  release()
  await center.getByText(answer(initial),{exact:true}).waitFor()
  const follow='同一会话接着核对范围'
  await f.send(composer,follow)
  await center.getByText(answer(follow),{exact:true}).waitFor()
  assert.deepEqual(modelCalls.map(call=>[call.text,call.model,call.conversation]),
    [[initial,model,before.lead.conversation],[follow,model,before.lead.conversation]])
  assert.deepEqual(deliveries,[])

  const oldName='第五阶段已有项目'
  const legacy=await f.post('/api/action',{type:'createProject',name:oldName,path:f.original.cwd})
  await f.post('/api/action',{type:'bindCoordinator',projectId:legacy.id,sessionId:f.original.id,expectedSessionId:null})
  await page.reload()
  await f.row(oldName).getByRole('button',{name:oldName,exact:true}).click()
  await center.getByText('接管前的原 Desktop 历史。',{exact:true}).waitFor()
  const originalTurn=f.record('Desktop 中正在处理的合成问题')
  const uncertain='原主会话中结果待核对的补充'
  await composer.fill(uncertain)
  await composer.press('Control+Enter')
  const unchecked=await f.until('Desktop steering did not leave an unknown receipt',async()=>{
    const state=await f.find(oldName)
    return state?.handoffCheck?.items.length===1 ? state : null
  })
  const unresolved=unchecked.handoffCheck.items[0]
  assert.equal(unchecked.messages.find(m=>m.id===unresolved.id).delivery,'unknown')
  f.finish(originalTurn,'旧 Desktop 轮次已结束。')
  await page.getByRole('button',{name:'自建 Coordinator',exact:true}).click()
  const save=await f.configure()
  const adopt=modelDialog.getByRole('checkbox',{name:'确认把原 Codex 主会话改为常驻成员'})
  assert.equal(await adopt.isChecked(),false)
  assert.equal(await save.isDisabled(),true)
  await adopt.check()
  assert.equal(await save.isDisabled(),true)
  const checks=modelDialog.getByRole('group',{name:'结果待核对 · 1 条'})
  await checks.getByText(uncertain,{exact:true}).waitFor()
  assert.equal(await checks.locator('time').getAttribute('datetime'),new Date(unresolved.createdAt).toISOString())
  await checks.getByRole('checkbox',{name:/我已在原会话核对这些记录/u}).check()
  f.original.status.type='active'
  await save.click()
  await modelDialog.getByRole('alert').getByText(/无法确认原 Codex 已空闲/u).waitFor()
  assert.equal((await f.find(oldName)).lead,undefined)
  f.original.status.type='idle'
  await save.click()
  await modelDialog.waitFor({state:'hidden'})
  const adopted=await f.until('Desktop did not become a resident',async()=>{
    const state=await f.find(oldName)
    return state?.lead?.handoff?.role==='member' ? state : null
  })
  const threadId=adopted.lead.handoff.threadId
  assert.equal(adopted.threads.find(row=>row.id===threadId).sessionId,f.original.id)
  assert.equal(adopted.lead.residents?.length??0,0)
  assert.equal(adopted.handoffCheck,undefined)
  assert.equal(adopted.messages.find(m=>m.id===unresolved.id).delivery,'unknown')
  const adoption=requests.findLast(row=>row.action.type==='configure').action
  assert.equal(adoption.handoffStamp,unchecked.handoffCheck.stamp)
  assert.doesNotMatch(JSON.stringify(adoption),new RegExp(uncertain,'u'))
  await page.getByRole('button',{name:'全部历史',exact:true}).click()
  await center.getByText('接管前的原 Desktop 历史。',{exact:true}).waitFor()
  await workers.locator('.thread-row[data-id="'+threadId+'"]').click()
  const privateText='只给原 Codex 的合成私聊'
  const privateReply='原 Codex 私聊回复。'
  await f.send(child,privateText)
  await f.until('resident private chat was not delivered',()=>deliveries.length===1)
  assert.equal(deliveries[0].sessionId,f.original.id)
  const privateRequest=requests.findLast(row=>row.action.type==='sendThread').action
  assert.equal(privateRequest.roleVersion,adopted.lead.version)
  assert.equal(privateRequest.threadId,threadId)
  assert.equal(await center.getByText(privateText,{exact:true}).count(),0)

  await handoff.click()
  const restore=modal.getByRole('button',{name:'临时恢复原 Codex',exact:true})
  await restore.click()
  await modal.getByRole('alert').getByText(/执行中、排队或结果待核对|无法确认原 Codex 已空闲/u).waitFor()
  assert.equal((await f.find(oldName)).lead.handoff.role,'member')
  f.finish(deliveries[0].turn,privateReply)
  await workers.locator('.timeline').getByText(privateReply,{exact:true}).waitFor()
  await restore.click()
  await modal.waitFor({state:'hidden'})
  await page.getByText('原 Codex 临时担任主会话',{exact:true}).waitFor()
  assert.equal(await child.isVisible(),false)
  const restored=await f.find(oldName)
  assert.equal(restored.lead.handoff.role,'coordinator')
  await f.post('/api/send',{...privateRequest,requestId:randomUUID(),text:'旧标签页右栏待发'},409)
  assert.equal(deliveries.length,1)

  const nativeText='临时主会话的合成问题'
  await f.send(composer,nativeText)
  await f.until('temporary coordinator did not receive its prompt',()=>deliveries.length===2)
  assert.equal(deliveries[1].sessionId,f.original.id)
  const nativeRequest=requests.findLast(row=>row.action.type==='sendCoordinator').action
  assert.equal(nativeRequest.roleVersion,restored.lead.version)
  await handoff.click()
  const giveBack=modal.getByRole('button',{name:'回到自建 Coordinator',exact:true})
  await giveBack.click()
  await modal.getByRole('alert').getByText(/执行中、排队或结果待核对|无法确认原 Codex 已空闲/u).waitFor()
  f.finish(deliveries[1].turn,'临时主会话的 Desktop 回复。')
  await center.getByText('临时主会话的 Desktop 回复。',{exact:true}).waitFor()
  await giveBack.click()
  await modal.waitFor({state:'hidden'})
  const returned=await f.find(oldName)
  assert.equal(returned.lead.handoff.role,'member')
  assert.equal(returned.lead.conversation,adopted.lead.conversation)
  assert.equal(returned.threads.find(row=>row.id===threadId).sessionId,f.original.id)
  await child.waitFor()
  await f.post('/api/send',{...nativeRequest,requestId:randomUUID(),text:'旧标签页中栏待发'},409)
  await f.send(composer,'回到同一个自建主会话')
  await center.getByText(answer('回到同一个自建主会话'),{exact:true}).waitFor()
  assert.equal(modelCalls.at(-1).conversation,adopted.lead.conversation)
  assert.equal(modelCalls.at(-1).model,model)
  assert.equal(deliveries.length,2)
  assert.deepEqual(f.uncertainInputs.map(text=>text.slice(-uncertain.length)),[uncertain])
  assert.ok(!JSON.stringify(modelCalls).includes(uncertain))
  assert.ok(!JSON.stringify(modelCalls).includes(privateText))
  assert.ok(!JSON.stringify(modelCalls).includes(privateReply))
})
