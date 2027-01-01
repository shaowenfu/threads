import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

test('resident exchanges retain each dispatch recipient across rebind, detach and restart',t=>{
  const home=mkdtempSync(join(tmpdir(),'threads-exchange-residents-'))
  let store=openWorkbench(home)
  t.after(()=>{
    store.close()
    rmSync(home,{recursive:true,force:true})
  })
  const projectId=store.state().projects[0].id
  const action=(fields,checked)=>store.action(readRequest({projectId,requestId:randomUUID(),...fields}),checked)
  const checked=(id,name)=>({path:home,session:{id,name}})
  const coordinatorId=randomUUID()
  action({type:'editProject',name:'Synthetic',path:home})
  action({type:'bindCoordinator',sessionId:coordinatorId},checked(coordinatorId,'Synthetic owner'))
  const original=randomUUID()
  const {id:threadId}=action({type:'inviteMember',provider:'codex-desktop',sessionId:original},checked(original,'Original'))
  const expected=[]
  function dispatch(provider,sessionId,name,label=name) {
    const target=checked(sessionId,name)
    if(sessionId!==original) action({type:'bindThread',threadId,provider,sessionId},target)
    const {id}=action({type:'sendThread',threadId,provider,sessionId,text:'Same request'}, {...target,coordinatorId})
    const pending=store.pending().find(d=>d.messageId===id)
    assert.equal(store.update(pending,{delivery:'answered',reply:'Same reply'}),true)
    expected.push([id,'assignment','Coordinator',label],[id,'report',label,'Coordinator'])
  }
  function verify() {
    const messages=store.state().projects.find(p=>p.id===projectId).messages
    const exchanges=messages.filter(m=>m.threadId===threadId && m.exchange).map(m=>m.exchange)
    assert.deepEqual(exchanges.map(e=>[e.runId,e.kind,e.from,e.to]),expected)
  }
  dispatch('codex-desktop',original,'Original')
  dispatch('antigravity',randomUUID(),'Second reviewer')
  dispatch('codex-desktop',randomUUID(),'Third reviewer')
  verify()
  // Missing names must not expose a native ID or imply the original recipient.
  dispatch('antigravity',randomUUID(),'  ','桌面成员')
  const unnamed=randomUUID()
  dispatch('codex-desktop',unnamed,unnamed,'桌面成员')
  action({type:'bindThread',threadId,sessionId:null})
  verify()
  store.close()
  store=openWorkbench(home)
  verify()
})
