import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads'
import {openWorkbench, readRequest} from '../apps/web/src/workbench-store.ts'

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
    const note = addNote(store,second)
    const original = addNote(store,first)
    const raw = new DatabaseSync(join(home,'workbench.sqlite'))
    raw.prepare('INSERT INTO coordinators VALUES (?,?,?)').run(second,sessionId,'Legacy Coordinator')
    raw.close()

    const reopened = openWorkbench(home)
    t.after(() => reopened.close())
    const before = reopened.state()
    assert.throws(() => start(reopened,sessionId), /本地记录/u)
    assert.throws(() => reopened.brief.read({coordinatorId:sessionId}), /本地记录/u)
    assert.deepEqual(bind(reopened,first,sessionId,path),{id:first,changed:false})
    assert.deepEqual(reopened.state(),before)
    assert.equal(bind(reopened,second,null,path).changed,true)
    assert.equal(bind(reopened,second,null,path).changed,false)
    assert.deepEqual(reopened.state().projects.map(project=>project.messages[0].id),[original,note])
    assert.deepEqual(reopened.bindings().map(row=>row.projectId),[first])
    assert.equal(start(reopened,sessionId).task.projectId,first)
  })
}
