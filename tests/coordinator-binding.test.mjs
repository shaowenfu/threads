import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync, mkdtempSync, rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads'
import {WebSocketServer} from 'ws'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {openWorkbench, readRequest} from '../apps/web/src/workbench-store.ts'
import {callBridgeRpc} from '../packages/adapters/src/antigravity-session.ts'

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'threads-coordinator-binding-'))
  const store = openWorkbench(home)
  t.after(() => {
    store.close()
    rmSync(home, {recursive:true, force:true})
  })
  const first = store.state().projects[0].id
  const second = store.action(readRequest({
    type:'createProject', requestId:randomUUID(), name:'第二项目',
  })).id
  const path = store.location(first)
  store.action(readRequest({
    type:'editProject', requestId:randomUUID(), projectId:second, name:'第二项目', path,
  }))
  return {home, store, first, second, path, sessionId:randomUUID()}
}

function bind(store, projectId, sessionId, path, name = 'Coordinator') {
  return store.action(readRequest({
    type:'bindCoordinator', requestId:randomUUID(), projectId, sessionId,
  }), sessionId ? {path, session:{id:sessionId,name}} : undefined)
}

function addNote(store, projectId) {
  return store.action(readRequest({
    type:'message', requestId:randomUUID(), projectId, text:'本地记录',
  })).id
}

function start(store, coordinatorId) {
  return store.cli.request('start', {
    coordinatorId, requestId:randomUUID(), title:'离线测试任务', text:'检查测试数据',
    model:'sonnet', effort:'medium',
  })
}

function createChild(store, projectId, path, sessionId) {
  const {id} = store.action(readRequest({
    type:'createThread', requestId:randomUUID(), projectId, title:'已绑定的桌面成员',
  }))
  bindChild(store, projectId, id, path, sessionId)
  return id
}

function bindChild(store, projectId, threadId, path, sessionId) {
  return store.action(readRequest({
    type:'bindThread', requestId:randomUUID(), projectId, threadId, provider:'antigravity', sessionId,
  }), sessionId ? {path,session:{id:sessionId,name:'Antigravity'}} : undefined)
}

function sendCoordinator(store, projectId, path, sessionId) {
  return store.action(readRequest({
    type:'sendCoordinator', requestId:randomUUID(), projectId, sessionId, mode:'queue', text:'已授权的目标',
  }), {path,session:{id:sessionId,name:'Coordinator'}}).id
}

function manage(store,projectId,path,id) {
  store.action(readRequest({type:'createCoordinator',requestId:randomUUID(),projectId}),
    {path,session:{id,name:'托管主会话',managed:true}})
  store.identifyLead(projectId,id,randomUUID())
}

function assertConflict(error) {
  assert.equal(error.status,409)
  assert.match(error.message,/本地记录/u)
  return true
}

if (!isMainThread) {
  const {gate,home,projectId,sessionId,path} = workerData
  const store = openWorkbench(home)
  const flag = new Int32Array(gate)
  parentPort.postMessage('ready')
  while (Atomics.load(flag,0) < 2) Atomics.wait(flag,0,1)
  try {
    bind(store,projectId,sessionId,path)
    parentPort.postMessage({status:200,projectId})
  } catch (error) {
    if (error.status !== 409) throw error
    parentPort.postMessage({status:error.status,projectId})
  } finally {
    store.close()
  }
} else {
  test('conflicting bind preserves both existing bindings and history; original owner can dispatch', t => {
    const {store,first,second,path,sessionId} = setup(t)
    bind(store,first,sessionId,path)
    bind(store,second,randomUUID(),path)
    addNote(store,first)
    addNote(store,second)
    store.sync(store.bindings()[0], {
      latest:'turn', turns:[{id:'turn',clients:[],entries:[
        {id:'desktop-prompt',kind:'prompt',text:'桌面历史',createdAt:1,attachments:[]},
      ]}],
    })
    const before = store.state()
    assert.throws(() => bind(store,second,sessionId,path), error => {
      assert.equal(error.status,409)
      assert.match(error.message,/Threads.*本地记录/u)
      return true
    })
    assert.deepEqual(bind(store,first,sessionId,path,'changed name'), {id:first,changed:false})
    assert.deepEqual(store.state(),before)
    const {task} = start(store,sessionId)
    assert.equal(task.projectId,first)
  })

  test('concurrent SQLite writers admit exactly one project', {timeout:10000}, async t => {
    const {home,store,first,second,path,sessionId} = setup(t)
    const gate = new SharedArrayBuffer(4)
    const flag = new Int32Array(gate)
    function contender(projectId) {
      const worker = new Worker(new URL(import.meta.url), {
        workerData:{gate,home,projectId,sessionId,path},
        // This contention test needs two small isolates. Default V8 code
        // reservations can exhaust the workspace runner's address space.
        resourceLimits:{codeRangeSizeMb:32,maxOldGenerationSizeMb:128,maxYoungGenerationSizeMb:8},
      })
      t.after(() => worker.terminate())
      return new Promise((resolve,reject) => {
        worker.on('error',reject)
        worker.on('exit',code => { if (code) reject(new Error('Writer exited with code ' + code)) })
        worker.on('message',result => {
          if (result === 'ready') {
            if (Atomics.add(flag,0,1) === 1) Atomics.notify(flag,0)
          } else resolve(result)
        })
      })
    }
    const results = await Promise.all([contender(first),contender(second)])
    assert.deepEqual(results.map(result=>result.status).sort(),[200,409])
    const winner = results.find(result=>result.status === 200).projectId
    assert.deepEqual(store.bindings().map(row=>row.projectId),[winner])
  })

  test('legacy duplicates survive database open and can be explicitly unbound', t => {
    const {home,store,first,second,path,sessionId} = setup(t)
    bind(store,first,sessionId,path)
    const binding = store.bindings()[0]
    const note = addNote(store,second)
    const original = addNote(store,first)
    const childSession = randomUUID()
    const firstChild = createChild(store,first,path,childSession)
    const secondChild = createChild(store,second,path,randomUUID())
    const {task} = start(store,sessionId)
    const former = sendCoordinator(store,first,path,sessionId)
    const waiting = sendCoordinator(store,first,path,sessionId)
    store.update(store.pending().find(row=>row.messageId===former),{delivery:'answered',reply:'已完成的回复'})
    const scheduled = store.pending().find(row=>row.messageId===waiting)
    const report = {requestId:randomUUID(),sessionId:childSession,text:'桌面成员回报'}
    assert.equal(store.target(sessionId,firstChild).projectId,first)
    assert.equal(store.result(sessionId,task.messageId).delivery,'running')
    const raw = new DatabaseSync(join(home,'workbench.sqlite'))
    raw.prepare('INSERT INTO coordinators VALUES (?,?,?)').run(second,sessionId,'Legacy Coordinator')
    raw.close()

    const reopened = openWorkbench(home)
    t.after(() => reopened.close())
    const before = reopened.state()
    assert.throws(() => start(reopened,sessionId), assertConflict)
    assert.throws(() => reopened.brief.read({coordinatorId:sessionId}), assertConflict)
    assert.throws(() => reopened.children(sessionId), assertConflict)
    for (const child of [firstChild,secondChild]) {
      assert.throws(() => reopened.target(sessionId,child), assertConflict)
    }
    assert.throws(() => reopened.result(sessionId,task.messageId), assertConflict)
    assert.throws(() => sendCoordinator(reopened,first,path,sessionId), assertConflict)
    assert.throws(() => reopened.report(report), assertConflict)
    assert.throws(() => reopened.action(readRequest({
      type:'sendThread',requestId:randomUUID(),projectId:first,threadId:firstChild,sessionId:childSession,text:'改派',
    }), {path,session:{id:childSession,name:'Antigravity'},coordinatorId:sessionId}), assertConflict)
    assert.deepEqual(reopened.bindings(),[])
    assert.equal(reopened.sync(binding,{latest:'turn',turns:[{id:'turn',clients:[],entries:[
      {id:'desktop-prompt',kind:'prompt',text:'旧冲突期间的消息',createdAt:1,attachments:[]},
    ]}]}),false)
    assert.equal(reopened.claim(scheduled),undefined)
    assert.equal(reopened.update(scheduled,{delivery:'answered',reply:'归属不明确'}),false)
    assert.deepEqual(bind(reopened,first,sessionId,path),{id:first,changed:false})
    assert.deepEqual(reopened.state(),before)
    assert.equal(reopened.action(readRequest({
      type:'sendThread',requestId:randomUUID(),projectId:first,threadId:firstChild,sessionId:childSession,
      text:'用户直接发给本项目成员',mode:'queue',
    })).changed,true)
    assert.equal(bind(reopened,second,null,path).changed,true)
    assert.equal(bind(reopened,second,null,path).changed,false)
    const [firstProject,secondProject] = reopened.state().projects
    assert.ok(firstProject.messages.some(message=>message.id===original))
    assert.ok(secondProject.messages.some(message=>message.id===note))
    assert.deepEqual(reopened.bindings().map(row=>row.projectId),[first])
    assert.equal(reopened.target(sessionId,firstChild).projectId,first)
    assert.equal(reopened.target(sessionId,secondChild),undefined)
    assert.equal(reopened.claim(scheduled)?.projectId,first)
    assert.equal(start(reopened,sessionId).task.projectId,first)
  })

  test('managed native IDs and Desktop bindings cannot acquire the same Codex conversation', t => {
    const {home,store,first,second,path,sessionId} = setup(t)
    const nativeId = randomUUID()
    store.action(readRequest({
      type:'createCoordinator',requestId:randomUUID(),projectId:first,
    }),{path,session:{id:sessionId,name:'托管主会话',managed:true}})
    bind(store,second,nativeId,path)
    assert.throws(()=>store.identifyLead(first,sessionId,nativeId),{status:409})
    assert.ok(store.leadId(first,sessionId)==null)
    bind(store,second,null,path)

    const child = createChild(store,second,path,nativeId)
    assert.throws(()=>store.identifyLead(first,sessionId,nativeId),{status:409})
    assert.ok(store.leadId(first,sessionId)==null)
    bindChild(store,second,child,path,null)
    store.identifyLead(first,sessionId,nativeId)
    store.identifyLead(first,sessionId,nativeId)
    assert.equal(store.leadId(first,sessionId),nativeId)
    assert.throws(()=>bind(store,second,nativeId,path),assertConflict)
    assert.deepEqual(bind(store,first,nativeId,path),{id:first,changed:false})
    assert.equal(store.coordinatorFor(first).managed,true)

    // Simulate a binding saved by a version that only checked logical IDs.
    const raw = new DatabaseSync(join(home,'workbench.sqlite'))
    raw.prepare('INSERT INTO coordinators VALUES (?,?,?)').run(second,nativeId,'旧版桌面绑定')
    raw.close()
    assert.throws(()=>store.requireUniqueCoordinator(sessionId),assertConflict)
    assert.throws(()=>store.requireUniqueCoordinator(nativeId),assertConflict)
    assert.throws(()=>sendCoordinator(store,first,path,sessionId),assertConflict)
    assert.throws(()=>sendCoordinator(store,second,path,nativeId),assertConflict)
    assert.deepEqual(store.bindings(),[])

    bind(store,second,null,path)
    assert.doesNotThrow(()=>store.requireUniqueCoordinator(sessionId))
    assert.equal(store.leadId(first,sessionId),nativeId)
    bind(store,first,null,path)
    assert.equal(bind(store,second,nativeId,path).changed,true)
  })

  test('legacy ownership conflict stops Desktop sends and bridge dispatch before contacting a model', async t => {
    const {home,store,first,second,path,sessionId} = setup(t)
    bind(store,first,sessionId,path)
    const threadId = createChild(store,first,path,randomUUID())
    const raw = new DatabaseSync(join(home,'workbench.sqlite'))
    raw.prepare('INSERT INTO coordinators VALUES (?,?,?)').run(second,sessionId,'旧版桌面绑定')
    raw.close()

    const service = createWorkbenchServer(home,join(home,'unused-desktop.sock'))
    service.server.listen(0,'127.0.0.1')
    await once(service.server,'listening')
    try {
      const origin = 'http://127.0.0.1:' + service.server.address().port
      const post = (route, data) => fetch(origin + route,{
        method:'POST',headers:{'Content-Type':'application/json',origin},
        body:JSON.stringify({...data,requestId:randomUUID()}),
      })
      const refused = await post('/api/send',{
        type:'sendCoordinator',projectId:first,sessionId,mode:'queue',text:'不明确的目标',
      })
      assert.equal(refused.status,409)
      assert.match((await refused.json()).error,/本地记录/u)
      for (const method of ['threads/list','team/follow']) {
        await assert.rejects(callBridgeRpc(service.antigravitySocketPath,method,{
          coordinatorId:sessionId,requestId:randomUUID(),threadId,text:'不明确的目标',
        }),/本地记录/u)
      }
      const unbound = await post('/api/action',{type:'bindCoordinator',projectId:second,sessionId:null})
      assert.equal(unbound.status,200)
      await unbound.json()
      const {threads} = await callBridgeRpc(service.antigravitySocketPath,'threads/list',{coordinatorId:sessionId})
      assert.deepEqual(threads.map(thread=>thread.threadId),[threadId])
    } finally {
      const closed = once(service.server,'close')
      service.close()
      await closed
    }
  })

  test('stale picker writes fail, current rebinds preserve messages and retire former managed deliveries', t => {
    const {store,first,second,path,sessionId} = setup(t)
    manage(store,first,path,sessionId)
    const desktop = randomUUID()
    const rebind = (session,expectedSessionId)=>store.action(readRequest({
      type:'bindCoordinator',requestId:randomUUID(),projectId:first,sessionId:session,expectedSessionId,
    }),session ? {path,session:{id:session,name:'原生桌面'}} : undefined)
    const liveId = sendCoordinator(store,first,path,sessionId)
    assert.ok(store.update(store.pending().find(row=>row.messageId===liveId),{delivery:'running',turnId:randomUUID()}))
    const queuedId = sendCoordinator(store,first,path,sessionId)
    const note = addNote(store,first)
    const before = store.state()
    assert.throws(()=>rebind(desktop,null),{status:409,message:/绑定已变化/})
    assert.throws(()=>rebind(null,desktop),{status:409,message:/绑定已变化/})
    assert.deepEqual(store.state(),before)
    assert.equal(rebind(desktop,sessionId).changed,true)
    assert.equal(store.coordinatorFor(first).id,desktop)
    const messages = store.state().projects.find(project=>project.id===first).messages
    assert.equal(messages.find(m=>m.id===liveId).delivery,'unknown')
    assert.match(messages.find(m=>m.id===liveId).error,/待核对/)
    assert.equal(messages.find(m=>m.id===queuedId).delivery,'withdrawn')
    assert.ok(messages.some(m=>m.id===note))
    assert.equal(store.pending().length,0)
    assert.equal(rebind(null,desktop).changed,true)
    const next = randomUUID()
    manage(store,second,path,next)
    const secondLive = sendCoordinator(store,second,path,next)
    bind(store,second,null,path) // Existing clients may omit the comparison.
    assert.equal(store.state().projects[1].messages.find(m=>m.id===secondLive).delivery,'unknown')
  })

  test('an orphaned delivery with a failed native observation does not block another project queue', {timeout:10000}, async t => {
    const {store,home,first,second,path,sessionId} = setup(t)
    manage(store,first,path,sessionId)
    const orphaned = sendCoordinator(store,first,path,sessionId)
    assert.ok(store.update(store.pending().find(row=>row.messageId===orphaned),{delivery:'running',turnId:randomUUID()}))
    // Reproduce a pre-fix unbind that dropped the native ID but left the delivery.
    const raw = new DatabaseSync(join(home,'workbench.sqlite'))
    raw.prepare('DELETE FROM coordinators WHERE project_id=?').run(first)
    raw.close()
    const desktop = randomUUID()
    bind(store,second,desktop,path)
    const active = sendCoordinator(store,second,path,desktop)
    const turnId = randomUUID()
    assert.ok(store.update(store.pending().find(row=>row.messageId===active),{delivery:'running',turnId}))
    const scheduled = sendCoordinator(store,second,path,desktop)

    const socket = join(home,'control.sock')
    const control = createServer()
    const ws = new WebSocketServer({server:control})
    const sent = Promise.withResolvers()
    const submissions = []
    ws.on('connection',peer=>peer.on('message',data=>{
      const {id,method,params} = JSON.parse(data)
      if (!id) return
      if (method==='thread/turns/list' && params.threadId===sessionId) {
        peer.send(JSON.stringify({id,error:{code:-32602,message:'Conversation missing'}}))
        return
      }
      let result = {}
      if (method==='thread/turns/list') result={data:params.itemsView==='notLoaded'?[{id:turnId,status:'completed'}]:[]}
      if (method==='thread/items/list') result={data:[{turnId,item:{type:'agentMessage',phase:'final_answer',text:'Recovered reply'}}]}
      if (method==='thread/queue/add') {
        submissions.push(params.clientUserMessageId)
        result={queuedSubmission:{id:randomUUID(),clientUserMessageId:params.clientUserMessageId}}
        sent.resolve()
      }
      peer.send(JSON.stringify({id,result}))
    }))
    control.listen(socket)
    await once(control,'listening')
    chmodSync(socket,0o600)
    const service = createWorkbenchServer(home,socket)
    service.server.listen(0,'127.0.0.1')
    await once(service.server,'listening')
    const events = await fetch('http://127.0.0.1:' + service.server.address().port + '/api/events')
    try {
      await sent.promise
      assert.deepEqual(submissions,[scheduled])
      const [one,two] = store.state().projects
      assert.equal(one.messages.find(m=>m.id===orphaned).delivery,'unknown')
      assert.equal(two.messages.find(m=>m.id===active).delivery,'answered')
    } finally {
      await events.body.cancel()
      const closing = once(service.server,'close')
      service.close()
      await closing
      ws.close()
      control.close()
    }
  })
}
