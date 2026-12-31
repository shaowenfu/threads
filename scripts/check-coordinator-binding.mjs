// Run from the Threads repository root with Node.js 24:
// node --test scripts/check-coordinator-binding.mjs
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {chmod,mkdir,mkdtemp,rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {WebSocketServer} from 'ws'

const projectModule=path=>import(pathToFileURL(join(process.cwd(),path)))
const {createWorkbenchServer}=await projectModule('apps/web/src/index.ts')
const {openWorkbench,readRequest}=await projectModule('apps/web/src/workbench-store.ts')
const {callBridgeRpc}=await projectModule('packages/adapters/src/antigravity-session.ts')

test('a conflicting Coordinator bind preserves the original project and allows a different session', {timeout:15_000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'threads-check-binding-'))
  const home=join(root,'workbench'),cwd=join(root,'project'),socket=join(root,'desktop.sock')
  const originalSession=randomUUID(),previousSession=randomUUID(),replacementSession=randomUUID(),childSession=randomUUID()
  const assignments=[],desktopReports=[]
  let service
  const desktop=createServer()
  const peers=new WebSocketServer({server:desktop})
  t.after(async ()=>{
    try {
      if (service?.server.listening) {
        const closed=once(service.server,'close')
        service.close()
        await closed
      }
      for (const peer of peers.clients) peer.terminate()
      peers.close()
      if (desktop.listening) await new Promise(resolve=>desktop.close(resolve))
    } finally { await rm(root,{recursive:true,force:true}) }
  })
  await mkdir(home)
  await mkdir(cwd)

  const store=openWorkbench(home)
  let first,second
  try {
    first=store.state().projects[0].id
    const act=(type,params={},sessionId)=>store.action(readRequest({type,requestId:randomUUID(),...params}),
      sessionId?{path:cwd,session:{id:sessionId,name:'Synthetic child'}}:undefined)
    second=act('createProject',{name:'Second project'}).id
    for (const [projectId,name] of [[first,'First project'],[second,'Second project']]) {
      act('editProject',{projectId,name,path:cwd})
      act('message',{projectId,text:`${name} local history`})
    }
    const {id:threadId}=act('createThread',{projectId:first,title:'Synthetic child reporter'})
    act('bindThread',{projectId:first,threadId,sessionId:childSession,provider:'antigravity'},childSession)
  } finally { store.close() }

  const sessions=[originalSession,previousSession,replacementSession].map((id,index)=>({
    id,cwd,name:`Synthetic desktop ${index+1}`,source:'vscode',status:{type:'idle'}
  }))
  peers.on('connection',peer=>peer.on('message',data=>{
    const {id,method,params}=JSON.parse(data)
    if (id===undefined) return
    let result={}
    if (method==='thread/list') result={data:sessions}
    if (method==='thread/turns/list' || method==='thread/queue/list' || method==='thread/items/list') result={data:[]}
    if (method==='thread/queue/add') {
      const submission={id:randomUUID(),clientUserMessageId:params.clientUserMessageId}
      desktopReports.push({threadId:params.threadId,text:params.input[0].text})
      result={queuedSubmission:submission}
    }
    peer.send(JSON.stringify({id,result}))
  }))
  desktop.listen(socket)
  await once(desktop,'listening')
  await chmod(socket,0o600)

  service=createWorkbenchServer(home,socket,{dir:join(root,'no-claude')},
    {claudeProjects:root,antigravityBrain:root},async (task,progress)=>{
      assignments.push(task.projectId)
      progress('agent','Synthetic session confirmed')
      return `Fixture completion for ${task.projectId}`
    },()=>assert.fail('The fixture should never launch Antigravity CLI'))
  service.server.listen(0,'127.0.0.1')
  await once(service.server,'listening')
  const origin='http://127.0.0.1:'+service.server.address().port
  const state=async()=>(await fetch(origin+'/api/state')).json()
  const bind=async(projectId,sessionId)=>{
    const response=await fetch(origin+'/api/action',{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({type:'bindCoordinator',requestId:randomUUID(),projectId,sessionId})})
    return {status:response.status,body:await response.json()}
  }
  const rpc=(method,params)=>callBridgeRpc(service.antigravitySocketPath,method,{requestId:randomUUID(),...params})
  const brief=coordinatorId=>rpc('threads/brief',{coordinatorId})
  const start=(coordinatorId,title)=>rpc('team/start',{coordinatorId,title,text:`Review ${title}`,model:'sonnet',effort:'medium'})
  async function until(read,done) {
    for (let attempts=0;attempts<100;attempts++) {
      const value=await read()
      if (done(value)) return value
      await wait(50)
    }
    assert.fail('The synthetic delivery did not settle')
  }

  assert.deepEqual(await bind(first,originalSession),{status:200,body:{id:first}})
  assert.deepEqual(await bind(second,previousSession),{status:200,body:{id:second}})
  const initial=await state()
  assert.deepEqual(await bind(first,originalSession),{status:200,body:{id:first}})
  assert.deepEqual(await state(),initial,'Rebinding the same session in its original project must preserve state')

  const conflict=await bind(second,originalSession)
  assert.equal(conflict.status,409,'A second project must receive HTTP 409 when binding the original project’s Coordinator')
  assert.match(conflict.body.error,/本地记录/u)
  assert.deepEqual(await state(),initial,'A rejected bind must preserve both projects, their history, and their current bindings')

  const sent=await start(originalSession,'Original project')
  const finished=value=>value?.delivery && value.delivery!=='running'
  const reply=await until(()=>rpc('threads/result',{coordinatorId:originalSession,...sent}),finished)
  assert.equal(reply.delivery,'answered',reply.error)
  assert.equal(reply.reply,`Fixture completion for ${first}`)
  const reportText='Synthetic report for the original Coordinator'
  const report={requestId:randomUUID(),sessionId:childSession,text:reportText}
  const received=await rpc('threads/sendToCoordinator',report)
  assert.ok(received.messageId)
  assert.deepEqual(await rpc('threads/sendToCoordinator',report),received)
  const firstBrief=await brief(originalSession)
  assert.deepEqual(firstBrief.tasks.map(task=>task.messageId),[sent.messageId])
  assert.equal(firstBrief.inbox.length,1)
  assert.match(JSON.stringify(firstBrief.inbox),new RegExp(reportText))
  assert.deepEqual((await brief(previousSession)).inbox,[])
  await until(()=>desktopReports,items=>items.length>0)
  assert.deepEqual(desktopReports.map(item=>item.threadId),[originalSession])
  assert.ok(desktopReports[0].text.endsWith(reportText))

  assert.deepEqual(await bind(second,replacementSession),{status:200,body:{id:second}})
  assert.deepEqual((await brief(replacementSession)).tasks,[])
  await assert.rejects(brief(previousSession))
  assert.equal(await rpc('threads/result',{coordinatorId:replacementSession,...sent}),null)
  const next=await start(replacementSession,'Second project')
  const nextReply=await until(()=>rpc('threads/result',{coordinatorId:replacementSession,...next}),finished)
  assert.equal(nextReply.delivery,'answered',nextReply.error)
  assert.equal(nextReply.reply,`Fixture completion for ${second}`)
  assert.deepEqual((await brief(replacementSession)).tasks.map(task=>task.messageId),[next.messageId])
  assert.deepEqual((await brief(originalSession)).tasks.map(task=>task.messageId),[sent.messageId])
  assert.deepEqual(assignments,[first,second])
  t.diagnostic('Rebind 200, cross-project conflict 409, original dispatch and Desktop receipt confirmed, replacement session dispatch confirmed.')
})
