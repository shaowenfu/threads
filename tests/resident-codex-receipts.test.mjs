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
import {coordinatorIdle,inspectDelivery} from '../apps/web/src/codex-desktop.ts'
import {createWorkbenchServer} from '../apps/web/src/index.ts'

test('lost Desktop queue receipt is reconciled by client ID after restart without resubmission',
    {timeout:12000},async t=>{
  const home=mkdtempSync(join(tmpdir(),'threads-receipts-'))
  const socket=join(home,'fake-control.sock')
  const control=createServer()
  const ws=new WebSocketServer({server:control})
  const sessionId=randomUUID(), provider='codex-desktop'
  let workbench,origin,projectId,restored=false
  const sends=[]
  const answered=[]
  async function stop() {
    if(!workbench) return
    const stopped=once(workbench.server,'close')
    workbench.close()
    await stopped
    workbench=undefined
  }
  t.after(async()=>{
    await stop()
    for(const peer of ws.clients) peer.terminate()
    ws.close()
    await new Promise(resolve=>control.close(resolve))
    rmSync(home,{recursive:true,force:true})
  })
  control.listen(socket)
  await once(control,'listening')
  chmodSync(socket,0o600)
  ws.on('connection',peer=>peer.on('message',raw=>{
    const {id,method,params}=JSON.parse(raw)
    if(method==='initialized') return
    let result={}
    if(method==='thread/list') {
      result={data:[{id:sessionId,name:'Fixture',source:'vscode',cwd:home,status:{type:'idle'}}]}
    } else if(method==='thread/queue/add') {
      assert.equal(params.threadId,sessionId)
      sends.push(params.clientUserMessageId)
      if(sends.length===1) return peer.terminate() // accepted but the receipt was lost
      return peer.send(JSON.stringify({id,error:{code:-32600,message:'private diagnostic'}}))
    } else if(method==='thread/queue/list') result={data:[]}
    else if(method==='thread/turns/list') {
      assert.equal(params.threadId,sessionId)
      assert.equal(params.itemsView,'notLoaded')
      result=!restored?{data:[]}:params.cursor==='older'?{data:[{id:'original',status:'completed'}]}:
        {data:Array.from({length:params.limit},(_,i)=>({id:'unrelated-'+i,status:'completed'})),nextCursor:'older'}
    } else if(method==='thread/items/list') {
      const {turnId,sortDirection}=params
      if(sortDirection==='desc') answered.push(turnId)
      const item=sortDirection==='asc'?{type:'userMessage',clientId:turnId==='original'?sends[0]:'unrelated'}:
        {type:'agentMessage',phase:'final_answer',text:turnId==='original'?'Late answer':'private history'}
      result={data:[{turnId,item}]}
    } else assert.equal(method,'initialize')
    peer.send(JSON.stringify({id,result}))
  }))
  async function start() {
    workbench=createWorkbenchServer(home,socket,{dir:home},{claudeProjects:home,antigravityBrain:home})
    workbench.server.listen(0,'127.0.0.1')
    await once(workbench.server,'listening')
    origin='http://127.0.0.1:'+workbench.server.address().port
  }
  async function post(input,status=200) {
    const response=await fetch(origin+'/api/action',{method:'POST',headers:{origin,'Content-Type':'application/json'},
      body:JSON.stringify({requestId:randomUUID(),projectId,...input})})
    const body=await response.json()
    assert.equal(response.status,status,body.error)
    return body.id
  }
  const messages=async()=> (await (await fetch(origin+'/api/state')).json()).projects.find(p=>p.id===projectId).messages
  await start()
  projectId=await post({type:'createProject',path:home,name:'Fixture',environment:'Test'})
  const threadId=await post({type:'inviteMember',provider,sessionId})
  const request={type:'sendThread',provider,sessionId,threadId,text:'Fixture request',requestId:randomUUID()}
  const mid=await post(request)
  assert.equal((await messages()).find(m=>m.id===mid).delivery,'sending')
  await post({type:'bindThread',threadId,sessionId:null,expectedSessionId:sessionId},409)
  await stop()
  restored=true
  await start()
  assert.equal(await post(request),mid)
  const events=await fetch(origin+'/api/events')
  try {
    for(let i=0;i<100 && !(await messages()).some(m=>m.id===mid && m.delivery==='answered');i++) await wait(50)
  } finally {await events.body.cancel()}
  assert.deepEqual(sends,[mid])
  assert.deepEqual(answered,['original'])
  assert.deepEqual((await messages()).filter(m=>m.kind==='reply').map(m=>[m.threadId,m.text]),[[threadId,'Late answer']])
  const rejected=await post({...request,requestId:randomUUID()})
  const timeline=await messages()
  assert.equal(timeline.find(m=>m.id===rejected).delivery,'failed')
  assert.deepEqual(sends,[mid,rejected])
  assert.ok(!JSON.stringify(timeline).includes('private'))
})

test('confirmed Desktop turns can be found on later pages or released for manual review',async()=>{
  const d={provider:'codex-desktop',delivery:'running',turnId:'match',sessionId:randomUUID(),
    messageId:randomUUID(),createdAt:Date.now()-180000}
  const calls=[]
  const rpc=async(method,params)=>{
    assert.equal(method,'thread/turns/list')
    calls.push(params.cursor)
    return params.cursor?{data:[{id:'match',status:'inProgress'}]}:{data:[],nextCursor:'older'}
  }
  assert.deepEqual(await inspectDelivery(rpc,d),{delivery:'running',turnId:d.turnId})
  assert.deepEqual(calls,[undefined,'older'])
  let count=0
  const missing=async()=>{count++;return {data:[],nextCursor:'same'}}
  assert.equal((await inspectDelivery(missing,d)).delivery,'unknown')
  assert.equal(count,2)
  assert.equal(await inspectDelivery(missing,{...d,createdAt:Date.now()}),undefined)
  const final=[]
  const completed=async method=>({data:method==='thread/turns/list'?[{id:'match',status:'completed'}]:final})
  const recent={...d,createdAt:Date.now()}
  assert.equal(await inspectDelivery(completed,recent),undefined)
  assert.equal((await inspectDelivery(completed,d)).delivery,'unknown')
  final.push({turnId:'match',item:{type:'agentMessage',phase:'final_answer',text:'Late item'}})
  assert.equal((await inspectDelivery(completed,recent)).reply,'Late item')
})

test('an idle Desktop with no completed turns can already have a native queue',async()=>{
  const cwd=tmpdir(),id=randomUUID()
  const rpc=async method=>({data:method==='thread/list'?[{id,source:'vscode',cwd,status:{type:'idle'}}]:
    method==='thread/queue/list'?[{id:'earlier'}]:[]})
  assert.equal(await coordinatorIdle(rpc,cwd,id),false)
})
