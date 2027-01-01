import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync,mkdtempSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {WebSocketServer} from 'ws'
import {createWorkbenchServer} from '../apps/web/src/index.ts'

test('HTTP resident dispatch needs individual approval and keeps queued direct chat outside the lead',
    {timeout:30000},async t=>{
  const home=mkdtempSync(join(tmpdir(),'threads-resident-dispatch-'))
  const socket=join(home,'fixture.sock'),control=createServer(),ws=new WebSocketServer({server:control})
  const sessionId=randomUUID(),other=randomUUID(),agent='codex-desktop'
  const profileId=randomUUID(),provider='codex-subscription',model='fixture'
  const sent=[],calls=[],plans=new Map()
  const evidence='Approved task evidence',direct='Private direct question',reply='Private direct answer'
  let service,projectId
  t.after(async()=>{
    if(service) {
      const stopped=once(service.server,'close')
      service.close()
      await stopped
    }
    for(const peer of ws.clients) peer.terminate()
    ws.close()
    await new Promise(resolve=>control.close(resolve))
    rmSync(home,{recursive:true,force:true})
  })
  control.listen(socket)
  await once(control,'listening')
  chmodSync(socket,0o600)
  ws.on('connection',peer=>peer.on('message',frame=>{
    const {id,method,params}=JSON.parse(frame)
    if(method==='initialized') return
    let result={}
    if(method==='thread/list') result={data:[other,sessionId].map(id=>({
      id,name:'Same name',cwd:home,source:'vscode',status:{type:'idle'}}))}
    else if(method==='thread/queue/add') {
      assert.equal(params.threadId,sessionId)
      const text=params.input[0].text
      const receipt={id:randomUUID(),clientUserMessageId:params.clientUserMessageId}
      sent.push({receipt,text,answer:text===direct?reply:null})
      result={queuedSubmission:receipt}
    } else if(method==='thread/queue/list') result={data:sent.filter(x=>!x.answer).map(x=>x.receipt)}
    else if(method==='thread/turns/list') result={data:sent.filter(x=>x.answer).reverse().map(x=>({
      id:x.receipt.id,status:'completed'}))}
    else if(method==='thread/items/list') {
      const {turnId,sortDirection}=params
      const entry=sent.find(x=>x.receipt.id===turnId)
      const item=sortDirection==='asc'?{type:'userMessage',clientId:entry.receipt.clientUserMessageId}:
        {type:'agentMessage',phase:'final_answer',text:entry.answer}
      result={data:[{turnId,item}]}
    } else assert.equal(method,'initialize')
    peer.send(JSON.stringify({id,result}))
  }))
  const accounts=()=>({
    state:()=>({accounts:[{provider,profileId,status:'ready',canInfer:true,models:[{id:model,label:model}]}]}),
    provider:(id,profile)=>id===provider && profile===profileId?{id,async *streamTurn(turn) {
      const messages=structuredClone(turn.messages),last=messages.at(-1)
      calls.push({messages,last,tools:turn.tools.map(tool=>tool.name)})
      const jobs=last.role==='user'?plans.get(last.text)??[]:[]
      const toolCalls=jobs.map(job=>({name:'dispatch',callId:randomUUID(),arguments:JSON.stringify(job)}))
      yield {type:'completed',responseId:randomUUID(),actualModel:model,continuation:{},toolCalls,
        opaqueCharacters:JSON.stringify(toolCalls).length,text:jobs.length?'':'Fixture response'}
    }}:undefined,
    close() {},
  })
  const noCli=()=>assert.fail('Resident dispatch must never launch a CLI')
  service=createWorkbenchServer(home,socket,{dir:home},{claudeProjects:home,antigravityBrain:home},noCli,noCli,accounts)
  service.server.listen(0,'127.0.0.1')
  await once(service.server,'listening')
  const origin='http://127.0.0.1:'+service.server.address().port
  async function api(path,input) {
    const response=await fetch(origin+'/api/'+path,input?{method:'POST',headers:{origin,'Content-Type':'application/json'},
      body:JSON.stringify({projectId,requestId:randomUUID(),...input})}:{})
    const body=await response.json()
    assert.equal(response.status,200,path+' '+body.error)
    return body
  }
  const lead=input=>api('lead',{version:1,...input})
  const action=input=>api('action',input)
  const project=async()=> (await api('state')).projects.find(p=>p.id===projectId)
  async function until(label,check) {
    const deadline=Date.now()+12000
    for(;;) {
      const p=await project()
      if(check(p)) return p
      if(Date.now()>deadline) assert.fail(label+' '+JSON.stringify(p.coordination))
      await wait(40)
    }
  }
  projectId=(await action({type:'createProject',path:home,name:'Example',environment:'Test'})).id
  const invite=sessionId=>action({type:'inviteMember',provider:agent,sessionId})
  const {id:threadId}=await invite(sessionId),{id:ungranted}=await invite(other)
  await api('lead/accounts')
  await lead({type:'configure',version:0,expectedOwner:null,consent:true,config:{
    provider,profileId,model,effort:'default',policy:'auto',maxParallel:2,agents:[],shareReports:false,shareMembers:false,
    residents:[{threadId,provider:agent,sessionId}]}})
  const job={key:'review',title:'Check the fixture',agent,member:threadId,mode:'desktop',goal:'Review synthetic text',
    scope:'Only the supplied example',deliverable:'List findings',acceptance:'Cite specific evidence'}
  plans.set('Plan',[job,{...job,key:'other',goal:'Independent check'}])
  const {id:turn}=await lead({type:'send',text:'Plan'})
  const ready=await until('planning',p=>p.coordination.turns.some(r=>r.id===turn && !['queued','running'].includes(r.status)))
  assert.equal(ready.coordination.turns[0].status,'completed',JSON.stringify(ready.coordination.turns[0].error))
  assert.ok(calls[0].tools.includes('dispatch'))
  assert.ok(JSON.stringify(calls[0].messages).includes(threadId))
  assert.ok(!JSON.stringify(calls[0].messages).includes(ungranted))
  assert.deepEqual(ready.coordination.orders.map(o=>o.status),['suggested','suggested'])
  assert.equal(sent.length,0)
  const first=ready.coordination.orders.find(o=>o.key===job.key)
  const approval={type:'approve',ids:[first.id],requestId:randomUUID()}
  assert.deepEqual(await lead(approval),await lead(approval))
  const pending=await until('accepted by original Desktop',p=>sent.length===1 &&
    p.messages.some(m=>m.id===sent[0].receipt.clientUserMessageId && m.delivery==='queued'))
  const order=pending.coordination.orders.find(o=>o.id===first.id)
  assert.equal(order.threadId,threadId)
  assert.equal(order.messageId,sent[0].receipt.clientUserMessageId)
  assert.equal(pending.messages.find(m=>m.id===order.messageId).sender,'coordinator')
  assert.ok(sent[0].text.includes(job.goal))
  const second=pending.coordination.orders.find(o=>o.key==='other')
  assert.equal(second.status,'suggested')
  await lead({type:'cancel',id:second.id})
  const chat=await action({type:'sendThread',mode:'queue',provider:agent,threadId,sessionId,text:direct})
  assert.equal((await project()).messages.find(m=>m.id===chat.id).delivery,'scheduled')
  assert.equal(sent.length,1)
  sent[0].answer=evidence
  const done=await until('task report and direct answer',p=>p.messages.some(m=>m.threadId===threadId && m.text===reply) &&
    p.coordination.turns.some(r=>r.origin==='reports' && r.status==='completed'))
  assert.deepEqual(sent.map(s=>s.receipt.clientUserMessageId),[order.messageId,chat.id])
  assert.notEqual(done.messages.find(m=>m.id===chat.id).sender,'coordinator')
  assert.equal(done.coordination.orders.find(o=>o.id===first.id).status,'review')
  assert.equal(done.coordination.orders.find(o=>o.id===second.id).status,'withdrawn')
  plans.set('Unapproved member',[{...job,key:'forbidden',member:ungranted}])
  const denied=await lead({type:'send',text:'Unapproved member'})
  const final=await until('reject ungranted ID',p=>p.coordination.turns.find(r=>r.id===denied.id)?.status==='failed')
  assert.equal(final.coordination.turns.find(r=>r.id===denied.id).error.code,'invalid_tool')
  assert.equal(final.coordination.orders.length,2)
  assert.deepEqual(final.coordination.turns.flatMap(r=>r.events).map(e=>e.messageId),[order.messageId])
  const reports=calls.filter(c=>c.last.text?.includes(evidence))
  assert.equal(reports.length,1)
  assert.deepEqual(reports[0].tools,['inspect'])
  assert.ok(!JSON.stringify(calls).includes(direct) && !JSON.stringify(calls).includes(reply))
  assert.equal(sent.length,2)
})
