import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {callBridgeRpc,startAntigravitySidecarBridge} from '../packages/adapters/src/antigravity-session.ts'

test('Antigravity binds two projects by native ID, scopes callbacks and keeps targets after restart',async t=>{
  const home=mkdtempSync(join(tmpdir(),'threads-folders-'))
  let server,origin
  const clients=new Set()
  const sent=[]
  async function stop() {
    if(!server) return
    const gone=once(server.server,'close')
    server.close()
    await gone
    server=undefined
  }
  t.after(async()=>{
    for (const client of clients) client.close()
    await stop()
    rmSync(home,{recursive:true,force:true})
  })
  async function open() {
    server=createWorkbenchServer(home,join(home,'no-codex.sock'),{dir:home},{claudeProjects:home,antigravityBrain:home})
    server.server.listen(0,'127.0.0.1')
    await once(server.server,'listening')
    origin='http://127.0.0.1:'+server.server.address().port
  }
  await open()
  const lookup=async(projectId,id='')=>(await fetch(origin+'/api/session-directory?'+new URLSearchParams({
    provider:'antigravity',projectId,...id?{sessionId:id}:{}
  }))).json()
  const action=async (fields,status=200)=>{
    const res=await fetch(origin+'/api/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({requestId:randomUUID(),...fields})})
    const value=await res.json()
    assert.equal(res.status,status,value.error)
    return value.id
  }
  async function project(native) {
    const path=join(home,native)
    mkdirSync(path)
    const projectId=await action({type:'createProject',name:native,path})
    return {projectId,path,native,id:randomUUID()}
  }
  const a=await project('one'),b=await project('two')
  const data=[a,b].map(p=>({id:p.id,metadata:{projectId:p.native},state:{runState:'RUN_STATE_IDLE'},annotations:{title:'Shared name'}}))
  async function attach(p,cwd) {
    const ready=Promise.withResolvers()
    const service={lsAddress:'synthetic',csrfToken:'test',projectId:p.native,projectCwd:cwd,
      fetchImpl:async(url,options)=>{
        const request=JSON.parse(options.body)
        if (url.endsWith('GetConversation')) return Response.json(data.find(row=>row.id===request.conversationId)??{})
        return Response.json({conversations:data})
      },
      execSend:async args=>{sent.push([p.native,args[2]]);return {stdout:'',stderr:''}}}
    const child=startAntigravitySidecarBridge({socketPath:server.antigravitySocketPath,service,reconnectDelayMs:30,
      onConnected:ready.resolve})
    clients.add(child)
    await ready.promise
    return child
  }
  const one=await attach(a,a.path)
  await attach(b)
  async function until(pred) {
    for (let i=0;i<100;i++) {
      if (await pred()) return
      await wait(30)
    }
    assert.fail('Directory or session did not update')
  }
  await until(async()=>(await lookup(a.projectId)).sessions.length===2)
  const select=(p,s=p)=>({projectId:p.projectId,sessionId:s.id,nativeProjectId:s.native})
  const invite=(p,s=p,status)=>action({type:'inviteMember',provider:'antigravity',...select(p,s)},status)
  const confirm=(p,s=p,status)=>action({type:'mapSessionDirectory',expectedPath:p.path,...select(p,s)},status)
  const rows=(await lookup(a.projectId)).sessions
  assert.deepEqual(rows.map(s=>[s.id,s.role]),[[a.id,'available'],[b.id,'unconfirmed']])
  assert.equal((await lookup(b.projectId,a.id)).sessions[0].projectId,a.projectId)
  await invite(b,a,409)
  await confirm(b,a,409)
  await invite(b,b,409)
  await action({type:'mapSessionDirectory',expectedPath:a.path,...select(b)},409)
  await confirm(b)
  await confirm(a,b,409)
  const first=await invite(a)
  const second=await invite(b)
  assert.deepEqual(sent,[])
  assert.equal((await lookup(a.projectId,b.id)).sessions[0].role,'other')
  await stop()
  await open()
  await until(async()=>(await lookup(b.projectId)).sessions.filter(r=>r.online).length===2)
  const send=(p,threadId,text,mode)=>action({type:'sendThread',provider:'antigravity',threadId,sessionId:p.id,projectId:p.projectId,text,mode})
  const [x,y]=await Promise.all([send(a,first,'A'),send(b,second,'B')])
  assert.deepEqual(sent.sort(),[[a.native,a.id],[b.native,b.id]])
  const reply=(sessionId,messageId,projectId)=>callBridgeRpc(server.antigravitySocketPath,'antigravity/reply',
    {sessionId,messageId,projectId,reply:'Done'})
  assert.equal((await reply(a.id,x,b.native)).updated,false)
  assert.equal((await reply(a.id,y,a.native)).updated,false)
  assert.equal((await reply(b.id,y,b.native)).updated,true)
  assert.equal((await reply(a.id,x,a.native)).updated,true)
  assert.equal((await reply(a.id,x,a.native)).updated,false)
  one.close()
  await until(async()=>!(await lookup(a.projectId,a.id)).sessions[0]?.online)
  await attach(a,b.path)
  await until(async()=>(await lookup(a.projectId,a.id)).sessions[0]?.cwd===b.path)
  await send(a,first,'wait for the right folder','queue')
  await wait(100)
  assert.equal(sent.length,2)
  assert.equal((await lookup(a.projectId,a.id)).sessions[0].online,false)
  assert.equal((await lookup(b.projectId,a.id)).sessions[0].role,'other')
})
