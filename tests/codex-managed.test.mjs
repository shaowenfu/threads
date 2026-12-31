import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,chmodSync,rmSync,writeFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createServer} from 'node:http'
import {WebSocketServer} from 'ws'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {callBridgeRpc} from '../packages/adapters/src/antigravity-session.ts'

async function wait(read,until) {
  for(let n=0;n<150;n++) {
    const state=await read()
    if(until(state)) return state
    await delay(20)
  }
  assert.fail('Timed out waiting for a local event')
}

async function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'lead-'))
  const socket=join(home,'codex.sock')
  const server=createServer()
  const ws=new WebSocketServer({server})
  server.listen(socket)
  await once(server,'listening')
  chmodSync(socket,0o600)
  const ids=new Map(),turns=[],interrupts=[],jobs=[]
  const flags={pause:false,wrong:false,limit:false,inspect:null,replay:false,results:[]}
  ws.on('connection',client=>{
    const send=msg=>client.send(JSON.stringify(msg))
    client.on('message',raw=>{
      const {method,id,params:p,result}=JSON.parse(raw.toString())
      const ok=result=>send({id,result})
      if(!method) {
        if(result) flags.results.push({id,result})
        return
      }
      if(method==='model/list') return ok({data:[{model:'test-sol',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]})
      if(method==='account/rateLimits/read') return ok({ordinaryUsageAllowed:!flags.limit,accountId:'do-not-send',rateLimits:{primary:{usedPercent:40}}})
      if(method==='thread/start'||method==='thread/resume') {
        const key=p.threadId??randomUUID()
        if(method==='thread/resume') assert.equal(ids.get(key).cwd,p.cwd)
        else ids.set(key,p)
        const role=!!ids.get(key).dynamicTools
        jobs.push({role,key,...p})
        return ok({thread:{cwd:p.cwd,id:flags.wrong?randomUUID():key},model:p.model??'test-sol',sandbox:{type:role?'readOnly':'workspaceWrite',networkAccess:false}})
      }
      if(method==='turn/steer') {
        assert.equal(client,flags.owner.client)
        assert.equal(p.threadId,flags.owner.threadId)
        assert.equal(p.expectedTurnId,flags.owner.turnId)
        flags.steers.push(p)
        return ok({turnId:p.expectedTurnId})
      }
      if(method==='turn/interrupt') {interrupts.push(p);return ok({})}
      if(method!=='turn/start') return ok({data:[]})
      const turnId=randomUUID()
      const role=!!ids.get(p.threadId).dynamicTools
      turns.push({turnId,role,...p})
      const post=(method,data,request)=>send({method,id:request,params:{threadId:p.threadId,turnId,...data}})
      ok({turn:{id:turnId}})
      if(role && flags.holdLeader) {
        flags.owner={client,turnId,threadId:p.threadId,finish(){
          post('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:'combined'}})
          post('turn/completed',{turn:{id:turnId,status:'completed'}})
        }}
        return
      }
      if(!role && flags.pause) return
      if(role && turns.length===1) {
        const tool={tool:'threads_delegate',callId:'repeat',arguments:{title:'new module',agent:'codex-cli',goal:'create a module',mode:'workspace',difficulty:'routine'}}
        if(flags.replay) tool.arguments.projectTest='node'
        post('item/tool/call',tool,53)
        post('item/tool/call',tool,54)
      }
      if(role && flags.reuse) {
        post('item/tool/call',{tool:'threads_delegate',callId:'follow',arguments:{
          threadId:flags.reuse,title:'next step',agent:'codex-cli',mode:'workspace',goal:'verify the module'}},55)
      }
      if(role && flags.inspect) {
        for(const [i,threadId] of [flags.inspect,randomUUID()].entries()) {
          post('item/tool/call',{tool:'threads_member',callId:'inspect'+i,arguments:{action:'inspect',threadId}},60+i)
        }
      }
      if(!role) {
        writeFileSync(join(p.cwd,'demo.mjs'),'export const value=7\n')
        if(flags.replay) writeFileSync(join(p.cwd,'demo.test.mjs'),
          "import test from 'node:test'; import {value} from './demo.mjs'; test('demo',()=>{if(value!==7)throw Error()})")
        for(const i of [1,1,2]) post('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:i*12},last:{inputTokens:12,outputTokens:3}}})
        post('item/completed',{item:{type:'commandExecution',command:'private command'}})
      }
      post('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:role?'assigned':'ready'}})
      send({method:'item/completed',params:{threadId:randomUUID(),turnId,item:{type:'agentMessage',text:'wrong project'}}})
      post('turn/completed',{turn:{id:turnId,status:'completed'}})
    })
  })
  let svc,url,projectId,coordinatorId
  async function start(){
    svc=createWorkbenchServer(home,socket,{dir:join(home,'absent')})
    svc.server.listen(0,'127.0.0.1')
    await once(svc.server,'listening')
    url='http://127.0.0.1:'+svc.server.address().port
    await wait(()=>existsSync(svc.antigravitySocketPath),Boolean)
  }
  async function stop(){
    const closed=once(svc.server,'close')
    svc.close()
    await closed
  }
  t.after(async()=>{await stop();ws.close();server.close();rmSync(home,{recursive:true,force:true})})
  await start()
  async function act(type,obj={}){
    const r=await fetch(url+'/api/action',{method:'POST',headers:{origin:url,'content-type':'application/json'},
      body:JSON.stringify({projectId,type,requestId:randomUUID(),...obj})})
    const result=await r.json()
    if(!r.ok) throw new Error(result.error)
    return result.id
  }
  const get=async path=>fetch(url+path)
  const state=async()=>(await (await get('/api/state')).json()).projects.find(p=>p.id===projectId)
  const rpc=(method,data)=>callBridgeRpc(svc.antigravitySocketPath,method,{coordinatorId,requestId:randomUUID(),...data})
  projectId=await act('createProject',{name:'empty',path:''})
  const requestId=randomUUID()
  await act('createCoordinator',{requestId})
  await act('createCoordinator',{requestId})
  const p=await state()
  assert.ok(p.path.startsWith(home))
  assert.equal(p.coordinator.managed,true)
  assert.equal(turns.length,0)
  coordinatorId=p.coordinator.id
  return {flags,get,state,act,rpc,jobs,turns,interrupts,restart:async()=>{await stop();await start()},
    ask:text=>act('sendCoordinator',{text,sessionId:coordinatorId,mode:'queue'})}
}

test('empty project keeps a durable lead, dispatches a single independent worker, resumes and archives',async t=>{
  const f=await fixture(t)
  await f.restart()
  await f.ask('start')
  const p=await wait(f.state,p=>p.threads[0]?.lastDelivery==='answered')
  const [thread]=p.threads
  assert.equal(p.threads.length,1)
  assert.equal(thread.provider,'codex-cli')
  assert.equal(thread.execution,'workspace')
  assert.equal(thread.effort,'medium')
  assert.equal(thread.model,'test-sol')
  assert.deepEqual(thread.usage,{model:'test-sol',input:24,output:6})
  assert.deepEqual(thread.workspace.paths,['demo.mjs'])
  assert.equal(thread.workspace.status,'unverified')
  assert.equal(existsSync(join(p.path,'demo.mjs')),false)
  assert.doesNotMatch(JSON.stringify(p),/private command|wrong project/)
  const patch=await f.get('/api/workspace.patch?message='+thread.workspace.messageId)
  assert.equal(patch.status,200)
  assert.match(await patch.text(),/export const value=7/)
  const caps=await (await f.get('/api/codex-capabilities')).json()
  assert.doesNotMatch(JSON.stringify(caps),/do-not-send/)
  assert.equal(caps.windows[0].usedPercent,40)
  await f.rpc('team/archive',{threadId:thread.id})
  await f.restart()
  assert.equal((await f.state()).threads[0].status,'done')
  await f.rpc('team/restore',{threadId:thread.id})
  const next=await f.rpc('team/follow',{threadId:thread.id,text:'verify again'})
  await wait(f.state,p=>p.messages.some(m=>m.id===next.messageId&&m.delivery==='answered'))
  await f.ask('status')
  await wait(f.state,p=>p.messages.filter(m=>!m.threadId&&m.delivery==='answered').length===2)
  assert.equal(f.jobs[0].key,f.jobs[3].key)
  assert.equal(f.jobs[1].key,f.jobs[2].key)
  assert.equal(f.jobs[1].cwd,f.jobs[2].cwd)
  assert.notEqual(f.jobs[1].cwd,p.path)
  assert.equal(f.jobs[1].config.permissions.threads.filesystem[f.jobs[1].cwd],'write')
  assert.equal(f.jobs[1].config.permissions.threads.network.enabled,false)
  assert.equal(f.jobs[1].dynamicTools,undefined)
})

test('managed lead can request Node replay and inspect only its member, without private paths or raw test logs',async t=>{
  const f=await fixture(t)
  f.flags.replay=true
  await f.ask('start')
  const p=await wait(f.state,p=>p.threads[0]?.lastDelivery==='answered')
  f.flags.inspect=p.threads[0].id
  await f.ask('inspect')
  const results=await wait(()=>f.flags.results,value=>value.some(r=>r.id===61))
  const read=results.find(r=>r.id===60).result
  assert.equal(read.success,true)
  const report=JSON.parse(read.contentItems[0].text)
  assert.deepEqual(report.files,['demo.mjs','demo.test.mjs'])
  assert.equal(report.answer,'ready')
  assert.equal(report.verification,'unverified')
  if(report.projectTest) assert.equal(report.projectTest,'pass')
  else assert.match(report.reason,/隔离/u)
  assert.doesNotMatch(JSON.stringify(report),/TAP version|task-workspaces|patchPath|private command/)
  assert.equal(results.find(r=>r.id===61).result.success,false)
})

test('a known quota refusal prevents starting a native turn, recovery requires a fresh request',async t=>{
  const f=await fixture(t)
  f.flags.limit=true
  const id=await f.ask('blocked')
  const p=await wait(f.state,p=>p.messages.some(m=>m.id===id && m.delivery==='failed'))
  assert.match(p.messages.find(m=>m.id===id).error,/额度/u)
  assert.equal(f.jobs.length,0)
  assert.equal(f.turns.length,0)
  f.flags.limit=false
  await f.ask('retry')
  await wait(f.state,p=>p.threads[0]?.lastDelivery==='answered')
  assert.equal(f.turns.length,2)
})

test('cancel only interrupts owned turn, blocks blind replay, and rejects wrong resume identity',async t=>{
  const f=await fixture(t)
  f.flags.pause=true
  await f.ask('start')
  await wait(()=>f.turns,x=>x.length===2)
  const [member]=(await f.state()).threads
  const messageId=(await f.state()).messages.find(x=>x.threadId===member.id&&x.delivery==='running').id
  await f.rpc('team/cancel',{messageId})
  await wait(()=>f.interrupts,x=>x.length===1)
  assert.deepEqual(f.interrupts[0],{threadId:member.sessionId,turnId:f.turns[1].turnId})
  await wait(f.state,s=>s.threads[0].lastDelivery==='unknown')
  await f.restart()
  await assert.rejects(f.rpc('team/follow',{threadId:member.id,text:'retry'}))
  await f.rpc('team/resolve',{threadId:member.id,messageId})
  f.flags.wrong=true
  await f.rpc('team/follow',{threadId:member.id,text:'confirm'})
  await wait(f.state,p=>p.threads[0].lastDelivery==='failed')
  assert.equal(f.turns.length,2)
  assert.equal((await f.state()).threads[0].sessionId,member.sessionId)
})

test('a restarted lead sees waiting members and delegates back to their original conversation and workspace',async t=>{
  const f=await fixture(t)
  await f.ask('first assignment')
  const p=await wait(f.state,p=>p.threads[0]?.lastDelivery==='answered')
  const threadId=p.threads[0].id
  await f.rpc('team/state',{threadId,state:'waiting_user',reason:'Please confirm.'})
  await f.restart()
  assert.equal((await f.state()).threads[0].lifecycle,'waiting_user')
  f.flags.reuse=threadId
  await f.ask('confirmed, please continue')
  const result=await wait(f.state,p=>p.messages.filter(m=>m.threadId===threadId&&m.delivery==='answered').length===2)
  assert.equal(result.threads.length,1)
  assert.equal(result.threads[0].lifecycle,'idle')
  assert.equal(f.jobs[1].key,f.jobs[3].key)
  assert.equal(f.jobs[1].cwd,f.jobs[3].cwd)
  const prompt=f.turns[2].input[0].text
  assert.ok(prompt.includes(threadId))
  assert.match(prompt,/waiting_user.*Please confirm/)
  assert.doesNotMatch(prompt,/private command|task-workspaces/)
})

test('managed Coordinator steers through the owning connection even before history is available',async t=>{
  const f=await fixture(t)
  f.flags.holdLeader=true
  f.flags.steers=[]
  await f.ask('original')
  const project=await wait(f.state,p=>p.messages.some(m=>m.delivery==='running'))
  for (const mode of ['auto','steer']) {
    const data={mode,sessionId:project.coordinator.id,text:mode,requestId:randomUUID()}
    const id=await f.act('sendCoordinator',data)
    assert.equal(await f.act('sendCoordinator',data),id)
    assert.equal(f.flags.steers.at(-1).clientUserMessageId,id)
    assert.equal(f.flags.steers.at(-1).input[0].text,mode)
  }
  assert.equal(f.flags.steers.length,2)
  assert.equal(f.turns.length,1)
  f.flags.owner.finish()
  const after=await wait(f.state,p=>p.messages.some(m=>m.delivery==='answered'))
  assert.equal(after.messages.filter(m=>m.delivery==='steered').length,2)
  assert.equal(after.messages.filter(m=>m.text==='combined').length,1)
  await assert.rejects(f.act('sendCoordinator',{sessionId:project.coordinator.id,text:'late',mode:'steer'}),/当前没有/)
  assert.equal(f.turns.length,1)
})
