import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync,mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {createServer as createSocket} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {WebSocketServer} from 'ws'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

function paths() {
  const home=mkdtempSync(join(tmpdir(),'threads-directory-'))
  const folder=join(home,'original'),copy=join(home,'copy'),alias=join(home,'alias')
  mkdirSync(folder)
  mkdirSync(copy)
  symlinkSync(folder,alias,'dir')
  return {home,folder,copy,alias}
}

async function web(service) {
  service.server.listen(0,'127.0.0.1')
  await once(service.server,'listening')
  const origin='http://127.0.0.1:'+service.server.address().port
  return {
    async action(data,status=200) {
      const response=await fetch(origin+'/api/action',{method:'POST',headers:{origin,'content-type':'application/json'},
        body:JSON.stringify({requestId:randomUUID(),...data})})
      const body=await response.json()
      assert.equal(response.status,status,body.error)
      return body.id
    },
    async directory(query,status=200) {
      const response=await fetch(origin+'/api/session-directory?'+new URLSearchParams(query))
      const body=await response.json()
      assert.equal(response.status,status,body.error)
      assert.equal(response.headers.get('cache-control'),'no-store')
      return body
    }
  }
}

test('session directory separates same-name native Codex sessions, refreshes metadata and retains original bindings offline',async t=>{
  const {home,folder,alias,copy}=paths()
  const socket=join(home,'control.sock')
  const control=createServer()
  const ws=new WebSocketServer({server:control})
  const service=createWorkbenchServer(home,socket,{dir:home})
  t.after(()=>{
    service.close()
    for (const peer of ws.clients) peer.terminate()
    ws.close()
    control.close()
    rmSync(home,{recursive:true,force:true})
  })
  control.listen(socket)
  await once(control,'listening')
  chmodSync(socket,0o600)
  const {action,directory}=await web(service)
  const makeProject=(name,path)=>action({type:'createProject',name,path,environment:'WSL'})
  const projectId=await makeProject('Original project',folder)
  const second=await makeProject('Separate checkout',copy)
  const aliasProject=await makeProject('Alias project',alias)
  const provider='codex-desktop'
  const session={id:randomUUID(),name:'Same title',cwd:alias,source:'vscode',originator:'Codex Desktop',status:{type:'idle'},
    preview:'fixture raw prompt text',path:'/fixture/raw-transcript.jsonl',turns:[{content:'fixture raw response text'}]}
  const host={...session,id:randomUUID(),cwd:folder}
  const outsider={...session,id:randomUUID(),cwd:copy}
  let live=true, entries=[session,host,outsider], hold
  const methods=[]
  ws.on('connection',peer=>peer.on('message',raw=>{
    const {id,method,params}=JSON.parse(raw)
    if(method==='initialized') return
    methods.push(method)
    const reply=result=>peer.send(JSON.stringify({id,result}))
    if(method==='initialize') reply({})
    else if(method==='thread/list') {
      if (!live) return peer.terminate()
      if (params.cwd) return reply({data:entries.filter(row=>row.cwd===params.cwd)})
      if (params.includedThreadIds) return reply({data:entries.filter(row=>params.includedThreadIds.includes(row.id))})
      const result=params.cursor ? {data:entries} : {data:entries.slice(0,1),nextCursor:'second-page'}
      if (hold) {
        const resume=hold
        hold=undefined
        return resume(()=>reply(result))
      }
      reply(result)
    } else {
      assert.ok(['thread/queue/list','thread/turns/list'].includes(method),method)
      reply({data:[]})
    }
  }))
  const lookup=data=>directory({projectId,provider,...data})
  const byId=(page,id)=>page.sessions.find(item=>item.id===id)
  const initial=await lookup()
  assert.equal(initial.connected,true)
  assert.equal(initial.sessions.length,3)
  assert.equal(byId(initial,session.id).role,'available')
  assert.equal(byId(initial,session.id).cwd,folder)
  assert.equal(byId(initial,outsider.id).role,'other')
  assert.equal(byId(initial,outsider.id).projectId,second)
  assert.deepEqual(new Set(methods),new Set(['initialize','thread/list']))
  const forbidden=/raw prompt|raw response|raw-transcript|preview|turns/u
  assert.doesNotMatch(JSON.stringify(initial),forbidden)

  const threadId=await action({type:'inviteMember',projectId,provider,sessionId:session.id})
  await action({type:'inviteMember',projectId,provider,sessionId:outsider.id},409)
  await action({type:'inviteMember',projectId:aliasProject,provider,sessionId:session.id},409)
  await action({type:'bindCoordinator',projectId,sessionId:host.id})
  const hostLookup=await lookup({sessionId:host.id})
  assert.equal(hostLookup.sessions.length,1)
  assert.equal(hostLookup.sessions[0].role,'coordinator')
  const db=new DatabaseSync(join(home,'workbench.sqlite'))
  try {
    db.prepare("INSERT INTO lead_control(project_id,role,kind) VALUES (?,'member','legacy')").run(projectId)
  } finally {db.close()}
  assert.equal(byId(await lookup({sessionId:host.id}),host.id).role,'retained')
  await action({type:'inviteMember',projectId,provider,sessionId:host.id},409)
  assert.equal(byId(await lookup(),session.id).threadId,threadId)
  assert.equal(byId(await lookup({projectId:aliasProject}),session.id).role,'other')
  assert.equal(byId(await lookup({projectId:aliasProject}),session.id).projectId,projectId)
  assert.doesNotMatch(JSON.stringify(await lookup()),forbidden)

  entries=[{...session,name:'Refreshed title',status:{type:'active'}},host,outsider]
  const refreshed=byId(await lookup(),session.id)
  assert.equal(refreshed.name,'Refreshed title')
  assert.equal(refreshed.status,'active')
  assert.equal(refreshed.threadId,threadId)
  entries=[{...session,cwd:copy},host,outsider]
  const moved=byId(await lookup(),session.id)
  assert.equal(moved.role,'member')
  assert.equal(moved.online,false)
  assert.equal(moved.current,false)
  assert.equal(moved.threadId,threadId)

  live=false
  const offline=await lookup()
  assert.equal(offline.connected,false)
  assert.equal(offline.sessions.length,2)
  assert.equal(byId(offline,session.id).online,false)
  assert.equal(byId(offline,session.id).current,true)
  assert.equal(byId(offline,session.id).role,'member')
  assert.equal(byId(offline,session.id).threadId,threadId)
  assert.equal(byId(offline,host.id).role,'retained')

  live=true
  const paused=new Promise(resolve=>{hold=resolve})
  const racing=directory({projectId:aliasProject,provider},409)
  const resume=await paused
  try {
    await action({type:'editProject',projectId:aliasProject,name:'Changed location',path:copy,environment:'WSL'})
  } finally {resume()}
  await racing
  const rerun=await lookup({projectId:aliasProject})
  assert.equal(byId(rerun,outsider.id).role,'available')
})

test('session directory preserves the native Claude member when its registration stops answering',async t=>{
  const {home,folder,copy}=paths()
  const registry=join(home,'registry')
  mkdirSync(registry)
  const socket=join(home,'claude.sock')
  const peer=createSocket()
  const stopped=new Set()
  const service=createWorkbenchServer(home,join(home,'unused.sock'),{dir:registry,isRunning:pid=>!stopped.has(pid)})
  t.after(()=>{
    service.close()
    peer.close()
    rmSync(home,{recursive:true,force:true})
  })
  peer.listen(socket)
  await once(peer,'listening')
  chmodSync(socket,0o600)
  const {action,directory}=await web(service)
  const projectId=await action({type:'createProject',name:'Claude fixture',path:folder,environment:'WSL'})
  const provider='claude'
  const original=randomUUID(),other=randomUUID()
  for (const [pid,sessionId,cwd] of [[101,original,folder],[102,other,copy]]) {
    writeFileSync(join(registry,pid+'.json'),JSON.stringify({pid,sessionId,cwd,name:'Same title',status:'idle',
      peerProtocol:1,entrypoint:'claude-desktop-3p',messagingSocketPath:socket,private:'fixture raw prompt'}),{mode:0o600})
  }
  let page=await directory({projectId,provider})
  assert.equal(page.sessions.find(row=>row.id===original).role,'available')
  assert.equal(page.sessions.find(row=>row.id===other).role,'unavailable')
  assert.doesNotMatch(JSON.stringify(page),/raw prompt|claude\.sock|messagingSocketPath/u)
  const threadId=await action({type:'inviteMember',projectId,provider,sessionId:original})
  stopped.add(101)
  page=await directory({projectId,provider,sessionId:original})
  assert.equal(page.sessions.length,1)
  assert.equal(page.sessions[0].role,'member')
  assert.equal(page.sessions[0].threadId,threadId)
  assert.equal(page.sessions[0].status,'offline')
})

test('directory mapping cannot grant access after the original folder is missing or its native cwd changes',t=>{
  const {home,folder,copy}=paths()
  const store=openWorkbench(home)
  t.after(()=>{
    store.close()
    rmSync(home,{recursive:true,force:true})
  })
  const act=(data,checked)=>store.action(readRequest({requestId:randomUUID(),...data}),checked).id
  const projectId=act({type:'createProject',name:'Original project',environment:'WSL',path:folder})
  const second=act({type:'createProject',name:'Separate checkout',environment:'WSL',path:copy})
  const id=randomUUID(),nativeProjectId='native-original'
  const native={id,projectId:nativeProjectId,name:'Fixture',status:'idle'}
  const mapping={type:'mapSessionDirectory',projectId,sessionId:id,provider:'antigravity',nativeProjectId,expectedPath:folder}
  act(mapping,{path:folder,session:native,antigravity:native})
  const provider='antigravity', candidate={id,name:native.name,status:native.status,nativeProjectId}
  const [verified]=store.directory.list(projectId,provider,[candidate])
  assert.equal(verified.role,'available')
  assert.equal(verified.cwd,folder)
  assert.equal(store.directory.list(second,provider,[candidate])[0].role,'other')
  assert.throws(()=>store.directory.check(second,native),{status:409})
  assert.throws(()=>store.directory.check(projectId,{...native,cwd:copy}),{status:409})
  assert.equal(store.directory.list(projectId,provider,[{...candidate,cwd:copy}])[0].role,'unavailable')
  const closed=folder+'-closed'
  renameSync(folder,closed)
  assert.deepEqual(store.directory.scopes(projectId),[])
  assert.throws(()=>store.directory.check(projectId,native),{status:409})
  assert.equal(store.directory.list(projectId,provider,[candidate])[0].role,'unavailable')
  assert.equal(store.directory.list(projectId,provider,[candidate])[0].online,false)
  renameSync(closed,folder)
  assert.deepEqual(store.directory.scopes(projectId),[nativeProjectId])
  assert.equal(store.directory.list(projectId,provider,[candidate])[0].role,'available')
})
