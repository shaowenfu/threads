import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync,mkdtempSync,rmSync} from 'node:fs'
import {createConnection} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

const tempHome=()=>mkdtempSync(join(tmpdir(),'threads-close-'))
const entry=fileURLToPath(new URL('../apps/web/src/index.ts',import.meta.url))

test('SIGTERM exits with a browser preconnect, partial headers/body, SSE and idle peers',
    {skip:process.platform==='win32',timeout:10000},async t=>{
  const home=tempHome()
  const child=spawn(process.execPath,[entry],{env:{PATH:process.env.PATH,HOME:home,
    THREADS_HOME:home,CODEX_HOME:home,CLAUDE_CONFIG_DIR:home,PORT:'0'}})
  const exit=once(child,'exit')
  const sockets=[]
  t.after(async()=>{
    for(const socket of sockets) socket.destroy()
    if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL')
    await exit
    rmSync(home,{recursive:true,force:true})
  })
  const [line]=await Promise.race([once(child.stdout,'data'),exit])
  const {host,port,origin}=new URL(String(line).match(/http:\/\/127\.0\.0\.1:\d+/u)?.[0])
  const bridge=join(home,'antigravity-bridge.sock')
  async function connect(target={host:'127.0.0.1',port}) {
    const socket=createConnection(target)
    sockets.push(socket)
    socket.on('error',()=>{}) // An incomplete request may be reset on shutdown.
    await once(socket,'connect')
    return socket
  }
  await connect()
  await connect(bridge)
  await connect(bridge)
  const headers=await connect()
  headers.write('GET / HTTP/1.1\r\nHost: '+host)
  const partial=await connect()
  const input={type:'createProject',requestId:randomUUID(),name:'Incomplete project'}
  const body=JSON.stringify(input)
  partial.write('POST /api/action HTTP/1.1\r\nHost: '+host+'\r\nOrigin: '+origin+
    '\r\nContent-Type: application/json\r\nExpect: 100-continue\r\nContent-Length: '+(body.length+1)+'\r\n\r\n'+body)
  assert.match(String((await once(partial,'data'))[0]),/100 Continue/u)
  for(const path of ['/api/state','/api/events']) {
    const socket=await connect()
    socket.write('GET '+path+' HTTP/1.1\r\nHost: '+host+'\r\n\r\n')
    assert.match(String((await once(socket,'data'))[0]),/200 OK/u)
  }
  // No client sends EOF. In particular the valid JSON above has no final
  // byte per Content-Length, so it must never be applied during shutdown.
  const start=performance.now()
  child.kill('SIGTERM')
  assert.deepEqual(await exit,[0,null])
  t.diagnostic('SIGTERM to exit with open sockets: '+Math.round(performance.now()-start)+' ms')
  assert.equal(existsSync(bridge),false)
  const restored=openWorkbench(home)
  try {assert.equal(restored.receipt(readRequest(input)).id,undefined)}
  finally {restored.close()}
})

test('a partial pipelined request cannot execute while the first receipt drains',{timeout:6000},async t=>{
  const home=tempHome()
  const started=Promise.withResolvers(),reply=Promise.withResolvers(),tail=Promise.withResolvers()
  const calls=[]
  const models=()=>({
    execute(input) {calls.push(input);started.resolve();return reply.promise},
    close() {},
  })
  const {server,close}=createWorkbenchServer(home,join(home,'offline.sock'),undefined,undefined,
    undefined,undefined,models)
  const stopped=once(server,'close')
  const second=Promise.withResolvers()
  server.once('request',()=>server.once('request',req=>{
    req.once('end',tail.resolve)
    second.resolve()
  }))
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const port=server.address().port
  const host='127.0.0.1:'+port
  const socket=createConnection({host:'127.0.0.1',port})
  t.after(async()=>{
    reply.resolve()
    socket.destroy()
    close()
    await stopped
    rmSync(home,{recursive:true,force:true})
  })
  await once(socket,'connect')
  let data=''
  socket.on('data',chunk=>{data+=chunk})
  const gone=once(socket,'close')
  const post=body=>'POST /api/lead/accounts HTTP/1.1\r\nHost: '+host+'\r\nOrigin: http://'+host+
    '\r\nContent-Type: application/json\r\nContent-Length: '+body.length+'\r\n\r\n'+body
  socket.write(post('{"id":1}')+post('{"id":2}').slice(0,-1))
  await Promise.all([started.promise,second.promise])
  close()
  socket.write('}')
  await tail.promise
  reply.resolve({accepted:true})
  await Promise.all([stopped,gone])
  assert.match(data,/200 OK[\s\S]*"accepted":true/u)
  assert.deepEqual(calls,[{id:1}])
})

for(const disconnect of [false,true]) test('shutdown preserves one delivery receipt with the browser '+
    (disconnect?'disconnected':'waiting'),{timeout:8000},async t=>{
  const home=tempHome()
  const seed=openWorkbench(home)
  const {id:projectId,path}=seed.state().projects[0]
  const session={id:randomUUID(),name:'Synthetic member',status:'idle',provider:'antigravity'}
  const create=input=>seed.action(readRequest({requestId:randomUUID(),projectId,...input}),{path,session})
  const {id:threadId}=create({type:'createThread',title:'Example',text:''})
  create({type:'bindThread',threadId,sessionId:session.id,provider:session.provider})
  seed.close()
  const service=createWorkbenchServer(home,join(home,'offline.sock'),{dir:home},
    {claudeProjects:home,antigravityBrain:home})
  const {server,close}=service
  const stopped=once(server,'close')
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const origin='http://127.0.0.1:'+server.address().port
  const peer=createConnection(service.antigravitySocketPath)
  const gone=once(peer,'close')
  t.after(async()=>{
    peer.destroy()
    close()
    await stopped
    rmSync(home,{recursive:true,force:true})
  })
  await once(peer,'connect')
  const lines=createInterface({input:peer})[Symbol.asyncIterator]()
  const write=frame=>peer.write(JSON.stringify(frame)+'\n')
  write({method:'sidecar/hello',params:{provider:session.provider}})
  write({id:1,method:'antigravity/pendingForSession',params:{sessionId:session.id}})
  assert.equal(JSON.parse((await lines.next()).value).id,1)
  const input={type:'sendThread',requestId:randomUUID(),projectId,threadId,sessionId:session.id,text:'Test'}
  const abort=new AbortController()
  const result=fetch(origin+'/api/action',{method:'POST',headers:{origin,'Content-Type':'application/json'},
    body:JSON.stringify(input),signal:abort.signal}).then(r=>r.json())
  const check=JSON.parse((await lines.next()).value)
  assert.equal(check.method,'antigravity/session')
  write({id:check.id,result:{session}})
  const verified=JSON.parse((await lines.next()).value)
  assert.equal(verified.method,'antigravity/session')
  assert.equal(verified.params.sessionId,session.id)
  write({id:verified.id,result:{session}})
  const sent=JSON.parse((await lines.next()).value)
  assert.equal(sent.method,'antigravity/send')
  assert.equal(sent.params.sessionId,session.id)
  if(disconnect) {
    abort.abort()
    await assert.rejects(result,{name:'AbortError'})
  }
  close()
  if(disconnect) await stopped
  write({id:sent.id,result:{ok:true}})
  if(!disconnect) assert.deepEqual(await result,{id:sent.params.messageId})
  assert.equal((await lines.next()).done,true)
  await Promise.all([stopped,gone])
  const restored=openWorkbench(home)
  try {
    assert.equal(restored.receipt(readRequest(input)).id,sent.params.messageId)
    assert.deepEqual(restored.pending().map(d=>[d.messageId,d.delivery]),[[sent.params.messageId,'running']])
  } finally {restored.close()}
})
