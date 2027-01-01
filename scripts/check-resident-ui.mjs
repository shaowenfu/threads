// Node 24 + Chromium. Uses a temporary workbench and synthetic Desktop sockets only.
import assert from 'node:assert/strict'
import {showOrder} from './check-dispatch-panel.mjs'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {createConnection} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {after,before,test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {WebSocketServer} from 'ws'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {callBridgeRpc} from '../packages/adapters/src/antigravity-session.ts'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
let browser
before(async()=>{browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})})
after(()=>browser?.close())

async function fixture(t,accounts) {
  const root=mkdtempSync(join(tmpdir(),'threads-resident-ui-'))
  const home=join(root,'workbench'), pathA=join(root,'a'), pathB=join(root,'b')
  for (const path of [home,pathA,pathB]) mkdirSync(path,{mode:0o700})
  const socket=join(home,'codex.sock')
  const control=createServer()
  const desktop=new WebSocketServer({server:control})
  const codexA={id:randomUUID(),name:'同名 Codex',cwd:pathA,source:'vscode',status:{type:'idle'}}
  const codexTwin={...codexA,id:randomUUID()}
  const codexB={...codexA,id:randomUUID(),cwd:pathB}
  const gravityA={id:randomUUID(),name:'同名 Antigravity',status:'idle',provider:'antigravity'}
  const gravityTwin={...gravityA,id:randomUUID()}
  const codexAvailable=new Set([codexTwin.id,codexA.id,codexB.id])
  const gravityAvailable=new Set([gravityTwin.id,gravityA.id])
  const codexSends=[],gravitySends=[],requests=[],unexpected=[],pageErrors=[]
  const heldInvites=new Map()
  let app,sidecar,context
  t.after(async()=>{
    for (const hold of heldInvites.values()) hold.release()
    await context?.close()
    sidecar?.destroy()
    if (app?.server.listening) {
      const closed=once(app.server,'close')
      app.close()
      await closed
    }
    for (const connection of desktop.clients) connection.terminate()
    desktop.close()
    await new Promise(resolve=>control.close(resolve))
    rmSync(root,{recursive:true,force:true})
    assert.deepEqual(unexpected,[])
    assert.deepEqual(pageErrors,[])
  })

  desktop.on('connection',connection=>connection.on('message',data=>{
    const {id,method,params}=JSON.parse(data)
    if (method==='initialized') return
    let result={}
    if (method==='thread/list') {
      result={data:[codexTwin,codexA,codexB].filter(row=>codexAvailable.has(row.id))}
    } else if (method==='thread/queue/add') {
      codexSends.push({sessionId:params.threadId,messageId:params.clientUserMessageId,
        text:params.input[0].text,turnId:randomUUID(),startedAt:Date.now()/1000})
      result={queuedSubmission:{id:randomUUID(),clientUserMessageId:params.clientUserMessageId}}
    } else if (method==='thread/queue/list') result={data:[]}
    else if (method==='thread/turns/list') {
      result={data:codexSends.filter(row=>row.sessionId===params.threadId).toReversed().map(row=>
        ({id:row.turnId,startedAt:row.startedAt,status:'completed'}))}
    } else if (method==='thread/items/list') {
      const row=codexSends.find(entry=>entry.sessionId===params.threadId && entry.turnId===params.turnId)
      result={data:row?[{turnId:row.turnId,item:params.sortDirection==='asc'?
        {type:'userMessage',clientId:row.messageId}:
        {type:'agentMessage',phase:'final_answer',text:'Codex 回信：'+row.text}}]:[]}
    } else if (method!=='initialize') unexpected.push(method)
    connection.send(JSON.stringify({id,result}))
  }))
  control.listen(socket)
  await once(control,'listening')
  chmodSync(socket,0o600)
  const forbidden=()=>{throw Error('Resident fixture must not launch a native process or a model')}
  app=createWorkbenchServer(home,socket,{dir:join(home,'empty-registry')},
    {claudeProjects:join(home,'empty-claude'),antigravityBrain:join(home,'empty-agy')},forbidden,forbidden,accounts??forbidden)
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const origin='http://127.0.0.1:'+app.server.address().port
  const state=async()=> (await fetch(origin+'/api/state')).json()
  const project=async id=>(await state()).projects.find(item=>item.id===id)
  async function post(action,status=200,endpoint='/api/action') {
    const response=await fetch(origin+endpoint,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({requestId:randomUUID(),...action})})
    const value=await response.json()
    assert.equal(response.status,status,value.error)
    return value.id
  }
  async function until(label,predicate) {
    const end=Date.now()+12_000
    while(Date.now()<end) {
      const snapshot=await state()
      if(predicate(snapshot)) return snapshot
      await wait(40)
    }
    assert.fail(label)
  }

  async function connectGravity() {
    sidecar=createConnection(app.antigravitySocketPath)
    await once(sidecar,'connect')
    const peer=sidecar
    const reader=createInterface({input:peer,crlfDelay:Infinity})
    reader.on('line',line=>{
      const {id,method,params}=JSON.parse(line)
      const list=[gravityTwin,gravityA].filter(row=>gravityAvailable.has(row.id))
      let result={}
      if (method==='antigravity/sessions') result={sessions:list}
      else if (method==='antigravity/session') result={session:list.find(row=>row.id===params.sessionId)??null}
      else if (method==='antigravity/send') gravitySends.push(params)
      else unexpected.push(method)
      peer.write(JSON.stringify({id,result})+'\n')
    })
    peer.write(JSON.stringify({method:'sidecar/hello',params:{provider:'antigravity'}})+'\n')
    await until('synthetic Antigravity sidecar did not connect',s=>s.antigravityConnected)
  }
  async function disconnectGravity() {
    sidecar.destroy()
    await until('synthetic Antigravity sidecar did not disconnect',s=>!s.antigravityConnected)
  }
  const replyGravity=(sessionId,messageId,text)=>callBridgeRpc(app.antigravitySocketPath,'antigravity/reply',
    {sessionId,messageId,reply:text})
  const holdInvite=id=>{
    const seen=Promise.withResolvers(), pending=Promise.withResolvers()
    const hold={seen:seen.promise,arrived:seen.resolve,wait:pending.promise,release:pending.resolve}
    heldInvites.set(id,hold)
    return hold
  }
  context=await browser.newContext({viewport:{width:1400,height:850}})
  const page=await context.newPage()
  page.setDefaultTimeout(12_000)
  page.on('pageerror',error=>pageErrors.push(error.message))
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if (url.origin!==origin) {
      unexpected.push(url.origin)
      return route.abort()
    }
    if (route.request().method()==='POST') {
      const action=route.request().postDataJSON()
      requests.push(action)
      const hold=heldInvites.get(action.sessionId)
      if (action.type==='inviteMember' && hold) {
        hold.arrived()
        await hold.wait
        heldInvites.delete(action.sessionId)
      }
    }
    return route.continue()
  })
  const modal=page.getByRole('dialog')
  const panel=modal.locator('.resident-members')
  const row=name=>page.locator('#projects .project-row').filter({has:page.getByRole('button',{name,exact:true})})
  const openProject=name=>row(name).getByRole('button',{name,exact:true}).click()
  const settings=name=>row(name).getByRole('button',{name:'项目设置',exact:true}).click()
  async function create(name,path) {
    await page.getByRole('button',{name:'新建项目',exact:true}).click()
    await modal.getByRole('button',{name:'本机目录',exact:true}).click()
    await modal.locator('#project-path').fill(path)
    await modal.getByLabel('项目名称').fill(name)
    await modal.getByRole('button',{name:'创建项目',exact:true}).click()
    await modal.waitFor({state:'hidden'})
    await row(name).waitFor()
    return (await state()).projects.find(item=>item.name===name).id
  }
  async function list(provider) {
    await panel.getByText('邀请已有会话',{exact:true}).click()
    await panel.locator('[data-service="'+provider+'"]').click()
  }
  const inviteButton=id=>panel.locator('.repo-list button[title="'+id+'"]')
  const releaseButton=id=>panel.locator('.line:has(span[title="'+id+'"]) [data-release]')
  const composer=page.locator('#workers .child-write textarea')
  const connection=page.locator('#workers .member-state[role=status]')
  const openMember=id=>page.locator('#workers .thread-row[data-id="'+id+'"]').click()
  const waitComposer=id=>page.locator('#workers form[data-external-session="'+id+'"] textarea').waitFor()
  async function send(text) {
    await composer.fill(text)
    await composer.press('Enter')
    await page.locator('#workers .timeline').getByText(text,{exact:true}).waitFor()
    assert.equal(requests.at(-1).type,'sendThread')
    return requests.at(-1)
  }
  const confirm=accept=>page.once('dialog',dialog=>accept?dialog.accept():dialog.dismiss())
  await page.goto(origin)
  return {page,modal,panel,row,settings,list,inviteButton,releaseButton,waitComposer,openMember,openProject,connection,
    send,confirm,state,project,post,until,create,connectGravity,disconnectGravity,replyGravity,holdInvite,
    codexA,codexTwin,codexB,codexAvailable,codexSends,gravityA,gravityTwin,gravityAvailable,gravitySends,requests,pathA,pathB}
}

test('project settings invite exact same-name Desktop members, reconnect and release queues safely',{timeout:60_000},async t=>{
  const f=await fixture(t)
  const projectA=await f.create('常驻成员项目',f.pathA)
  const projectB=await f.create('另一个项目',f.pathB)
  await f.openProject('常驻成员项目')
  await f.settings('常驻成员项目')
  await f.list('codex-desktop')
  await f.inviteButton(f.codexTwin.id).waitFor()
  await f.inviteButton(f.codexA.id).waitFor()
  assert.equal(await f.inviteButton(f.codexB.id).count(),0)
  const unedited=f.requests.length
  const name=f.modal.getByLabel('项目名称')
  await name.fill('尚未保存的名称')
  await f.inviteButton(f.codexA.id).click()
  await f.panel.getByRole('alert').getByText(/请先保存项目设置/u).waitFor()
  assert.equal(f.requests.length,unedited)
  await name.fill('常驻成员项目')
  await f.inviteButton(f.codexA.id).click()
  await f.waitComposer(f.codexA.id)
  assert.deepEqual(f.requests.at(-1),{type:'inviteMember',projectId:projectA,provider:'codex-desktop',
    sessionId:f.codexA.id,requestId:f.requests.at(-1).requestId})
  const codexThread=(await f.project(projectA)).threads.find(row=>row.sessionId===f.codexA.id)
  f.codexAvailable.delete(f.codexA.id)
  await f.connection.getByText(/等待打开原会话 · 可排队/u).waitFor()
  const codexText='仅发给当前绑定的同名 Codex。'
  const codexRequest=await f.send(codexText)
  assert.deepEqual([codexRequest.projectId,codexRequest.threadId,codexRequest.sessionId,codexRequest.mode],
    [projectA,codexThread.id,f.codexA.id,'queue'])
  assert.deepEqual(f.codexSends,[])
  f.codexAvailable.add(f.codexA.id)
  await f.page.locator('#workers .timeline').getByText('Codex 回信：'+codexText,{exact:true}).waitFor()
  assert.deepEqual(f.codexSends.map(row=>[row.sessionId,row.text]),[[f.codexA.id,codexText]])

  await f.connectGravity()
  await f.settings('常驻成员项目')
  await f.list('antigravity')
  await f.inviteButton(f.gravityTwin.id).waitFor()
  await f.inviteButton(f.gravityA.id).click()
  await f.waitComposer(f.gravityA.id)
  const gravityThread=(await f.project(projectA)).threads.find(row=>row.sessionId===f.gravityA.id)
  assert.equal(f.requests.at(-1).sessionId,f.gravityA.id)
  await f.connection.getByText('空闲',{exact:true}).waitFor()
  f.gravityA.status='active'
  await f.connection.getByText('Antigravity Desktop 处理中 · 可排队',{exact:true}).waitFor()
  f.gravityA.status='idle'
  f.gravityAvailable.delete(f.gravityA.id)
  await f.connection.getByText('Antigravity Desktop 等待打开原会话 · 可排队',{exact:true}).waitFor()
  const gravityText='仅发给当前绑定的同名 Antigravity。'
  const gravityRequest=await f.send(gravityText)
  assert.deepEqual([gravityRequest.projectId,gravityRequest.threadId,gravityRequest.sessionId,gravityRequest.mode],
    [projectA,gravityThread.id,f.gravityA.id,'queue'])
  assert.deepEqual(f.gravitySends,[])
  await f.disconnectGravity()
  await f.connection.getByText('Antigravity Desktop 未连接 · 可排队',{exact:true}).waitFor()
  await f.connectGravity()
  await f.connection.getByText('Antigravity Desktop 等待打开原会话 · 可排队',{exact:true}).waitFor()
  assert.deepEqual(f.gravitySends,[])
  f.gravityAvailable.add(f.gravityA.id)
  await f.until('Antigravity original member never received the queued message',s=>
    s.projects.find(p=>p.id===projectA)?.messages.some(row=>row.threadId===gravityThread.id && row.delivery==='running'))
  const [delivery]=f.gravitySends
  assert.deepEqual(f.gravitySends.map(row=>[row.sessionId,row.text]),[[f.gravityA.id,gravityText]])
  assert.deepEqual(await f.replyGravity(f.gravityA.id,delivery.messageId,'Antigravity 的原会话回信。'),{updated:true})
  await f.page.locator('#workers .timeline').getByText('Antigravity 的原会话回信。',{exact:true}).waitFor()

  await f.settings('另一个项目')
  await f.list('antigravity')
  await f.inviteButton(f.gravityA.id).click()
  await f.panel.getByRole('alert').getByText(/已担任 Coordinator 或已加入项目/u).waitFor()
  assert.equal(f.requests.at(-1).projectId,projectB)
  assert.deepEqual((await f.project(projectB)).threads,[])
  await f.page.keyboard.press('Escape')
  await f.settings('另一个项目')
  await f.list('codex-desktop')
  const hold=f.holdInvite(f.codexB.id)
  await f.inviteButton(f.codexB.id).click()
  await hold.seen
  await f.page.keyboard.press('Escape')
  await f.openProject('常驻成员项目')
  hold.release()
  await f.until('the invitation did not stay in its selected project',s=>
    s.projects.find(p=>p.id===projectB)?.threads.some(row=>row.sessionId===f.codexB.id))
  await f.page.locator('#toast').getByText('已加入常驻成员',{exact:true}).waitFor()
  assert.equal(f.requests.at(-1).projectId,projectB)
  assert.equal((await f.project(projectA)).threads.some(row=>row.sessionId===f.codexB.id),false)
  assert.match(await f.row('常驻成员项目').getAttribute('class'),/selected/u)

  await f.settings('常驻成员项目')
  const before=f.requests.length
  const cancelled=f.page.waitForEvent('dialog')
  f.confirm(false)
  await f.releaseButton(f.gravityA.id).click()
  assert.match((await cancelled).message(),/原会话和已保存记录会保留/u)
  assert.equal(f.requests.length,before)
  // A concurrent tab changes the binding while this project settings form is open.
  await f.post({type:'bindThread',projectId:projectA,threadId:gravityThread.id,
    provider:'antigravity',sessionId:f.gravityTwin.id})
  f.confirm(true)
  await f.releaseButton(f.gravityA.id).click()
  await f.panel.getByRole('alert').getByText(/成员已变化/u).waitFor()
  assert.equal(f.requests.at(-1).expectedSessionId,f.gravityA.id)
  assert.equal((await f.project(projectA)).threads.find(row=>row.id===gravityThread.id).sessionId,f.gravityTwin.id)

  await f.page.keyboard.press('Escape')
  await f.disconnectGravity()
  await f.openMember(gravityThread.id)
  await f.waitComposer(f.gravityTwin.id)
  const pending='解除绑定前尚未发出的消息。'
  await f.send(pending)
  await f.settings('常驻成员项目')
  f.confirm(true)
  await f.releaseButton(f.gravityTwin.id).click()
  await f.modal.waitFor({state:'hidden'})
  const current=await f.project(projectA)
  assert.equal(current.threads.find(row=>row.id===gravityThread.id).sessionId,undefined)
  assert.equal(current.messages.find(row=>row.text===pending).delivery,'withdrawn')
  assert.ok(current.messages.some(row=>row.text==='Antigravity 的原会话回信。'))
  assert.deepEqual(f.gravitySends.map(row=>row.sessionId),[f.gravityA.id])
})

test('the right-side connection selector cannot unbind a member replaced in another tab',{timeout:30_000},async t=>{
  const f=await fixture(t)
  const projectId=await f.create('并发换绑项目',f.pathA)
  await f.settings('并发换绑项目')
  await f.list('codex-desktop')
  await f.inviteButton(f.codexA.id).click()
  await f.waitComposer(f.codexA.id)
  const threadId=(await f.project(projectId)).threads.find(row=>row.sessionId===f.codexA.id).id
  await f.page.locator('#workers .composer [data-action=thread-sessions]').click()
  const local=f.modal.locator('[data-action=bind-thread]').filter({hasText:'本地记录'})
  await local.waitFor()
  await f.post({type:'bindThread',projectId,threadId,provider:'codex-desktop',sessionId:f.codexTwin.id})
  const response=f.page.waitForResponse(reply=>reply.request().method()==='POST' &&
    reply.request().postDataJSON()?.type==='bindThread')
  f.confirm(true)
  await local.click()
  const result=await response
  const action=result.request().postDataJSON()
  const saved=(await f.project(projectId)).threads.find(row=>row.id===threadId).sessionId
  assert.deepEqual({expectedSessionId:action.expectedSessionId,expectedProvider:action.expectedProvider,code:result.status(),saved},
    {expectedSessionId:f.codexA.id,expectedProvider:'codex-desktop',code:409,saved:f.codexTwin.id})
})

test('the Coordinator dispatches an approved Antigravity assignment across a sidecar reconnect',
    {timeout:50_000},async t=>{
  const profileId=randomUUID(),provider='codex-subscription',model='synthetic-coordinator'
  const calls=[]
  let target
  const question='请让常驻成员核对合成库存。',result='合成库存准确值为 181 件。'
  const summary='常驻成员已完成合成库存核对，结果为 181 件。'
  const privateQuestion='只在右侧查看补充条件。',privateAnswer='私下增加五件。'
  const accounts=()=>({
    state:()=>({accounts:[{provider,profileId,status:'ready',canInfer:true,models:[{id:model,label:model}]}]}),
    provider:(id,profile)=>id===provider && profile===profileId?{id,async *streamTurn(turn) {
      calls.push(structuredClone(turn.messages))
      const input=turn.messages.at(-1)
      const dispatch=input.role==='user' && input.text===question
      const job={key:'count',title:'库存核对',agent:'antigravity',mode:'desktop',member:target,
        goal:'复算 126 + 55',scope:'只处理合成题。',deliverable:'给出件数。',acceptance:'核对加法。'}
      const toolCalls=dispatch?[{name:'dispatch',callId:randomUUID(),arguments:JSON.stringify(job)}]:[]
      const text=dispatch?'':JSON.stringify(turn.messages).includes(result)?summary:'派单等待批准。'
      yield {type:'completed',responseId:randomUUID(),actualModel:model,continuation:{},toolCalls,text,
        opaqueCharacters:JSON.stringify(toolCalls).length}
    }}:undefined,
    close() {},
  })
  const f=await fixture(t,accounts)
  const {page,gravityA:original,gravitySends:sends}=f
  const name='常驻派发',project=await f.create(name,f.pathA)
  await f.connectGravity()
  await f.settings(name)
  await f.list('antigravity')
  await f.inviteButton(original.id).click()
  await f.waitComposer(original.id)
  target=(await f.project(project)).threads.find(row=>row.sessionId===original.id).id
  await page.locator('#write [data-action=lead-setup]:visible, #coordinator-setup [value=lead]:visible').first().click()
  await page.locator('#lead-profile').selectOption(profileId)
  await page.locator('#lead-model').selectOption(model)
  await page.locator('.lead-setup [data-lead-members] > summary').click()
  await page.locator('#lead-policy').selectOption('auto')
  const check=page.locator('input[name=resident]')
  assert.equal(await check.count(),1)
  assert.equal(await check.isChecked(),false)
  await check.check()
  await page.locator('.lead-setup [name=consent]').check()
  await page.locator('.lead-setup [type=submit]').click()
  await page.locator('.lead-setup[open]').waitFor({state:'detached'})
  const input=page.locator('#write form[data-lead]:not([data-lead=""]) textarea')
  await input.fill(question)
  await input.press('Enter')
  await page.locator('#timeline .lead-task [data-action=lead-approve]').click()
  const preview=page.locator('#dialog-form .lead-dispatch-preview')
  await preview.waitFor()
  assert.ok((await preview.innerText()).includes(original.id.slice(-8)))
  const order=(await f.project(project)).coordination.orders[0]
  assert.ok((await preview.textContent()).includes(order.dispatchText))
  assert.equal(sends.length,0)
  await f.disconnectGravity()
  await page.locator('#dialog-form button[type=submit]').click()
  await f.until('not scheduled',s=>s.projects.find(p=>p.id===project)?.coordination.orders[0]?.status==='scheduled')
  assert.equal(sends.length,0)
  await f.connectGravity()
  await f.until('not sent to original session',()=>sends.length===1)
  const first=sends[0]
  assert.equal(first.sessionId,original.id)
  assert.equal(first.sender,'coordinator')
  assert.equal(first.text,order.dispatchText)
  await f.send(privateQuestion)
  assert.equal(sends.length,1)
  await f.replyGravity(original.id,first.messageId,result)
  await page.locator('#timeline').getByText(summary,{exact:true}).waitFor()
  await f.until('direct chat did not resume',()=>sends.length===2)
  assert.equal(sends[1].sender,'user')
  await f.replyGravity(original.id,sends[1].messageId,privateAnswer)
  await page.locator('#workers .timeline').getByText(privateAnswer,{exact:true}).waitFor()
  const child=page.locator('#workers .exchange-entry')
  assert.equal(await child.count(),2)
  assert.equal(await child.locator('.exchange-body:visible').count(),0)
  assert.equal(await page.locator('#timeline').getByText(result,{exact:true}).isVisible(),false)
  assert.ok(!JSON.stringify(calls).includes(original.id))
  assert.ok(!JSON.stringify(calls).includes(privateQuestion))
  assert.ok(!JSON.stringify(calls).includes(privateAnswer))
  const done=await f.project(project)
  assert.equal(done.coordination.turns.filter(r=>r.origin==='reports').length,1)
  const completed=done.coordination.orders.find(row=>row.id===order.id)
  assert.equal(completed.status,'review')
  assert.ok(!completed.verdict)
  const card=await showOrder(page,order.id)
  assert.equal(await card.locator('[data-action=lead-review]').count(),0)
  // Import a historical decision through the legacy action, never the chat UI.
  const evidence='已复算 126 + 55。'
  await f.post({type:'review',projectId:project,version:done.lead.version,id:order.id,
    messageId:completed.messageId,taskVersion:completed.version,verdict:'accept',text:evidence},200,'/api/lead')
  const accepted=await showOrder(page,order.id)
  await accepted.locator('[data-status=accepted]').waitFor()
  const details=accepted.locator('details[data-record="'+order.id+'"]')
  await details.locator(':scope > summary').click()
  const note=details.locator('details[data-record="review-'+order.id+'"]')
  await note.locator(':scope > summary').click()
  assert.equal(await note.locator('.lead-original').textContent(),evidence)
  assert.equal(sends.length,2)
})

test('right header invites existing desktop sessions by name and UUID without creating a conversation',async t=>{
  const f=await fixture(t)
  const id=await f.create('邀请入口',f.pathA)
  await f.connectGravity()
  const invite=f.page.locator('#workers header').getByRole('button',{name:'邀请',exact:true})
  await invite.click()
  const query=f.modal.getByRole('searchbox')
  await query.fill('同名 codex')
  await f.inviteButton(f.codexA.id).waitFor()
  await f.inviteButton(f.codexTwin.id).waitFor()
  assert.equal(await f.inviteButton(f.codexB.id).count(),0)
  await query.fill(f.codexA.id.toUpperCase())
  assert.equal(await f.inviteButton(f.codexTwin.id).count(),0)
  await f.inviteButton(f.codexA.id).click()
  await f.waitComposer(f.codexA.id)
  await invite.click()
  await f.panel.locator('[data-service="antigravity"]').click()
  await query.fill(f.gravityA.id.slice(-12))
  await f.inviteButton(f.gravityA.id).waitFor()
  assert.equal(await f.inviteButton(f.gravityTwin.id).count(),0)
  await f.inviteButton(f.gravityA.id).click()
  await f.waitComposer(f.gravityA.id)
  assert.deepEqual((await f.project(id)).threads.map(t=>t.sessionId),[f.codexA.id,f.gravityA.id])
  assert.deepEqual([...f.gravitySends,...f.codexSends],[])
})
