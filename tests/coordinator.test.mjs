import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,chmodSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as wait} from 'node:timers/promises'
import {WebSocketServer} from 'ws'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {inspectDelivery} from '../apps/web/src/codex-desktop.ts'

test('Desktop binding scopes each queue entry and reply to an existing conversation', {timeout:16000}, async t => {
  const home = mkdtempSync(join(tmpdir(),'threads-desktop-'))
  const socketPath = join(home,'control.sock')
  const control = createServer()
  const ws = new WebSocketServer({server:control})
  control.listen(socketPath)
  await once(control,'listening')
  chmodSync(socketPath,0o600)
  let service
  t.after(async () => {
    service.close()
    ws.close()
    control.close()
    rmSync(home,{recursive:true,force:true})
  })
  async function listen() {
    service = createWorkbenchServer(home,socketPath)
    service.server.listen(0,'127.0.0.1')
    await once(service.server,'listening')
    return 'http://127.0.0.1:' + service.server.address().port
  }
  let origin = await listen()
  async function project() {
    const state = await fetch(origin+'/api/state').then(r=>r.json())
    return state.projects[0]
  }
  const {id:projectId, path:cwd} = await project()
  const sessionId = randomUUID(), otherId = randomUUID()
  const queue = []
  let submissions = 0, current
  const requests = []
  const session = {id:sessionId, cwd, name:'Coordinator', source:'vscode', preview:'PRIVATE', status:{type:'notLoaded'}}
  ws.on('connection', peer => peer.on('message', data => {
    const {id,method,params} = JSON.parse(data)
    requests.push(method)
    if (method==='initialized') return
    let result = {}
    if (method==='thread/list') {
      assert.equal(params.cwd,cwd)
      result={data:[session,{...session, id:otherId,cwd:home},{...session,id:randomUUID(),source:'cli'}]}
    } else if (method==='thread/queue/add') {
      assert.equal(params.threadId,sessionId)
      assert.equal(params.input[0].text,'只发给选中的对话')
      const queuedSubmission = {id:randomUUID(), clientUserMessageId:params.clientUserMessageId}
      queue.push(queuedSubmission)
      submissions++
      result={queuedSubmission}
    } else if (method==='thread/queue/list') {
      result={data:queue}
    } else if (method==='thread/queue/delete') {
      assert.equal(params.queuedSubmissionId,queue[0].id)
      queue.shift()
      result={deleted:true}
    } else if (method==='thread/turns/list' && params.itemsView==='summary') {
      assert.equal(params.threadId,sessionId)
      assert.equal(params.deferImages,true)
      result={data:current ? [
        {id:'match',status:'completed',startedAt:10,durationMs:12000,items:[
          {id:'u',type:'userMessage',clientId:current.clientUserMessageId,content:[{type:'text',text:send.text}]},
          {id:'a',type:'agentMessage',phase:'final_answer',text:'对应的回复'}
        ]},
        {id:'native',startedAt:1,items:[
          {id:'p',type:'userMessage',content:[{type:'text',text:'来自桌面'},
            {type:'image',imageRef:{turnId:'native',itemId:'p',index:1}}]},
          {id:'r',type:'agentMessage',phase:'final_answer',text:'**桌面回复**'}
        ]}
      ] : []}
    } else if (method==='thread/images/read') {
      assert.deepEqual(params,{threadId:sessionId,turnId:'native',itemId:'p',index:1})
      result={url:'data:image/png;base64,iVBORw0KGgo='}
    } else if (method==='thread/turns/list') {
      assert.equal(params.itemsView,'notLoaded')
      result={data:[{id:'other',status:'completed'},{id:'match',status:'completed'}]}
    } else if (method==='thread/items/list') {
      const turnId = params.turnId
      if (params.limit===100) {
        assert.equal(turnId,'match')
        return peer.send(JSON.stringify({id,result:{data:[
          {turnId,item:{type:'agentMessage',id:'comment',phase:'commentary',text:'处理中'}},
          {turnId,item:{type:'commandExecution',id:'exec',command:'PRIVATE'}}
        ]}}))
      }
      const match = turnId==='match'
      const item = params.sortDirection==='asc'
        ? {type:'userMessage', clientId:match ? current.clientUserMessageId : 'unrelated'}
        : {type:'agentMessage',phase:'final_answer',text:match ? '对应的回复' : 'PRIVATE'}
      result={data:[{turnId,item}]}
    } else assert.equal(method,'initialize')
    peer.send(JSON.stringify({id,result}))
  }))
  async function post(action, status=200) {
    const response = await fetch(origin+'/api/action',{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({projectId,requestId:randomUUID(),...action})})
    const body=await response.json()
    assert.equal(response.status,status,body.error)
    return body.id
  }
  const list = await fetch(origin+'/api/coordinators?projectId='+projectId).then(r=>r.json())
  assert.deepEqual(list.sessions,[{id:sessionId,name:'Coordinator',status:'notLoaded'}])
  await post({type:'bindCoordinator',sessionId:otherId},409)
  const send = {type:'sendCoordinator',sessionId,text:'只发给选中的对话'}
  await post(send,409)
  await post({type:'bindCoordinator',sessionId})
  assert.equal((await project()).coordinator.id,sessionId)
  assert.equal(submissions,0)
  await post({type:'message',text:'只保存在网页里'})
  assert.equal(submissions,0)
  const first = {...send,requestId:randomUUID()}
  const [a,b] = await Promise.all([post(first),post(first)])
  assert.equal(a,b)
  assert.equal(submissions,1)
  assert.equal((await project()).messages.at(-1).delivery,'queued')
  await post(send,409)
  await post({type:'cancelCoordinator',messageId:a})
  assert.equal((await project()).messages.at(-1).delivery,'cancelled')
  assert.equal(queue.length,0)
  const second = await post(send)
  current = queue.shift()
  assert.equal(current.clientUserMessageId,second)
  service.close()
  await once(service.server,'close')
  origin = await listen()
  assert.equal((await project()).coordinator.id,sessionId)
  for (let i=0;i<60 && !(await project()).messages.some(m=>m.source==='desktop');i++) await wait(100)
  const restored=await project()
  assert.equal(restored.messages.at(-3).delivery,'answered')
  assert.equal(restored.messages.at(-2).kind,'activity')
  assert.equal(restored.messages.at(-2).activity.steps[0].text,'处理中')
  assert.equal(restored.messages.at(-2).activity.status,'completed')
  assert.equal(restored.messages.at(-1).kind,'reply')
  assert.equal(restored.messages.at(-1).text,'对应的回复')
  assert.equal(restored.messages.filter(m=>m.text==='对应的回复').length,1)
  const native = restored.messages.filter(m=>m.source==='desktop' && m.kind!=='activity')
  assert.deepEqual(native.map(m=>m.text),['来自桌面','**桌面回复**'])
  const imagePath = native[0].attachments[0].url
  assert.match(imagePath,/^\/api\/media\/[0-9a-f]{64}$/u)
  assert.equal((await fetch(origin+imagePath)).headers.get('content-type'),'image/png')
  assert.equal(JSON.stringify(restored).includes('PRIVATE'),false)
  assert.equal(submissions,2)
  assert.ok(!requests.some(m=>['thread/start','thread/resume','turn/start','turn/steer'].includes(m)))
  await post({type:'editProject',name:'工作区',path:home})
  assert.equal((await project()).coordinator,null)
  assert.equal((await project()).messages.some(m=>m.source==='desktop'),false)
  assert.equal((await fetch(origin+imagePath)).status,404)
})

test('an in-progress Desktop turn observed from a different server is not a failed turn', async () => {
  const d={turnId:'live',delivery:'running',sessionId:'session'}
  const rpc = async () => ({data:[{id:'live',status:'interrupted',completedAt:null}]})
  assert.deepEqual(await inspectDelivery(rpc,d),{delivery:'running',turnId:'live'})
})
