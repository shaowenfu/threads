import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

function fixture(t) {
  const dir=mkdtempSync('/tmp/threads-member-resolve-')
  const home=join(dir,'home'), path=join(dir,'project')
  mkdirSync(path)
  let store, runner
  const calls=[]
  const coordinatorId=randomUUID()
  function fake(job,progress) {
    const {promise,resolve}=Promise.withResolvers()
    calls.push({job,progress,resolve})
    progress('agent','Fixture native session confirmed')
    return promise
  }
  function open() {
    store=openWorkbench(home)
    runner=createCliRunner(store.cli,fake,()=>{},fake,fake)
    store.cli.recover()
    runner.drain()
  }
  open()
  t.after(()=>{runner.close();store.close();rmSync(dir,{recursive:true,force:true})})
  const projectId=store.state().projects[0].id
  const state=()=>store.state().projects.find(project=>project.id===projectId)
  const message=id=>state().messages.find(row=>row.id===id)
  function action(type,params,checked) {
    return store.action(readRequest({type,projectId,requestId:randomUUID(),...params}),checked)
  }
  action('editProject',{name:'Member resolve fixture',path})
  action('bindCoordinator',{sessionId:coordinatorId},{path,session:{id:coordinatorId,name:'Fixture owner'}})
  function request(op,params) {
    return runner.request(op,{coordinatorId,requestId:randomUUID(),...params})
  }
  return {action,calls,state,message,projectId,coordinatorId,request,
    get store(){return store},get runner(){return runner},
    start(){return request('start',{title:'Fixture member',text:'Coordinator task',model:'sonnet',effort:'medium'})},
    session(threadId){return state().threads.find(thread=>thread.id===threadId).sessionId},
    otherProject(){
      const path=join(dir,'other')
      mkdirSync(path)
      const projectId=action('createProject',{name:'Other project',path}).id
      const sessionId=randomUUID()
      action('bindCoordinator',{projectId,sessionId},{path,session:{id:sessionId,name:'Other owner'}})
      return projectId
    },
    restart(){runner.close();store.close();open()},
    async waitForDelivery(id,delivery){
      for(let attempt=0;attempt<100;attempt++) {
        if(message(id)?.delivery===delivery) return
        await wait(10)
      }
      assert.equal(message(id)?.delivery,delivery)
    },
  }
}

test('confirmed web resolution closes interrupted direct chat and resumes only the queued messages in order',async t=>{
  const f=fixture(t)
  const {threadId,messageId:formalId}=f.start()
  f.calls[0].resolve('Formal answer')
  await f.waitForDelivery(formalId,'answered')
  const sessionId=f.session(threadId)
  const send=text=>f.action('sendMemberChat',{threadId,sessionId,text}).id
  const original=send('Interrupted direct prompt')
  f.runner.drain()
  const second=send('Queued direct prompt')
  const third=send('Last direct prompt')
  const target={threadId,sessionId,messageId:original,confirmed:true}
  const resolve=(overrides={})=>f.action('resolveMemberChat',{...target,...overrides})
  assert.throws(()=>resolve(),{status:409})

  f.restart()
  assert.equal(f.message(original).delivery,'unknown')
  assert.equal(f.message(second).delivery,'scheduled')
  assert.equal(f.calls.length,2)
  assert.throws(()=>resolve({confirmed:undefined}),{status:400})
  assert.throws(()=>resolve({confirmed:false}),{status:400})
  assert.throws(()=>resolve({confirmed:'true'}),{status:400})
  assert.throws(()=>resolve({sessionId:`pending:${threadId}`}),{status:400})
  assert.throws(()=>resolve({sessionId:randomUUID()}),{status:409})
  assert.throws(()=>resolve({threadId:randomUUID()}),{status:403})
  assert.throws(()=>resolve({messageId:randomUUID()}),{status:403})
  assert.throws(()=>resolve({messageId:second}),{status:409})
  assert.throws(()=>resolve({projectId:f.otherProject()}),{status:403})
  assert.equal(f.message(original).delivery,'unknown')

  const requestId=randomUUID()
  assert.deepEqual(resolve({requestId}),{id:original,changed:true})
  assert.deepEqual(resolve({requestId}),{id:original,changed:false})
  assert.throws(()=>resolve({requestId,messageId:third}),{status:409})
  assert.throws(()=>resolve(),{status:409})
  assert.equal(f.message(original).delivery,'cancelled')
  assert.match(f.message(original).error,/已核对/u)
  assert.equal(f.message('activity-'+original).activity.status,'interrupted')
  assert.equal(f.message(second).delivery,'scheduled')
  assert.equal(f.calls.length,2)

  f.calls[1].resolve('Late original answer')
  f.runner.drain()
  assert.equal(f.calls[2].job.sessionId,sessionId)
  assert.equal(f.calls[2].job.resume,true)
  assert.equal(f.calls[2].job.text,'Queued direct prompt')
  f.calls[2].resolve('Queued answer')
  await f.waitForDelivery(second,'answered')
  assert.equal(f.calls[3].job.sessionId,sessionId)
  assert.equal(f.calls[3].job.text,'Last direct prompt')
  f.calls[3].resolve('Last answer')
  await f.waitForDelivery(third,'answered')
  assert.equal(f.calls.filter(call=>call.job.text==='Interrupted direct prompt').length,1)
  assert.equal(f.state().messages.some(row=>row.text==='Late original answer'),false)
  assert.equal(f.store.result(f.coordinatorId,original),undefined)
  assert.deepEqual(f.state().brief.tasks.map(task=>task.messageId),[formalId])
})

test('web resolution cannot settle a Coordinator task in the same interrupted native session',t=>{
  const f=fixture(t)
  const {threadId,messageId}=f.start()
  const sessionId=f.session(threadId)
  f.restart()
  assert.equal(f.message(messageId).delivery,'unknown')
  assert.throws(()=>f.action('resolveMemberChat',{threadId,sessionId,messageId,confirmed:true}),{status:403})
  assert.equal(f.message(messageId).delivery,'unknown')
  assert.equal(f.state().brief.tasks[0].messageId,messageId)
  f.request('resolve',{threadId,messageId})
  assert.equal(f.message(messageId).delivery,'cancelled')
  assert.equal(f.calls.length,1)
})
