import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,once} from 'node:events'
import {PassThrough} from 'node:stream'
import {setImmediate as flush} from 'node:timers/promises'
import {spawn,spawnSync} from 'node:child_process'
import {mkdir,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {serve} from './realtime-mcp.mjs'
import {startHub} from './realtime.mjs'
const entry=fileURLToPath(new URL('./realtime-mcp.mjs',import.meta.url))

function client(t,role='codex'){
  const input=new PassThrough(),output=new PassThrough(),sent=[]
  const peer=Object.assign(new EventEmitter(),{role,online:true,
    send(text){sent.push(text);return 'msg'+sent.length},
    close(){this.emit('close')}
  })
  const responses=[]
  output.on('data',line=>responses.push(JSON.parse(line)))
  const done=serve(peer,input,output)
  t.after(async()=>{input.end();await done})
  const rpc=(id,method,params)=>input.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
  const call=(id,name,args)=>rpc(id,'tools/call',{name,arguments:args})
  function init(protocolVersion='2025-06-18'){
    rpc(0,'initialize',{protocolVersion,capabilities:{},clientInfo:{name:'offline',version:'1'}})
    rpc(undefined,'notifications/initialized')
  }
  const reply=id=>responses.find(r=>r.id===id)
  const data=id=>JSON.parse(reply(id).result.content[0].text)
  return {input,output,peer,sent,responses,rpc,call,init,reply,data,done}
}

test('stdio negotiates versions and only exposes message tools to initialized clients',async t=>{
  const c=client(t)
  c.call(1,'threads_send',{text:'too early'})
  c.init('unknown')
  c.rpc(2,'ping')
  c.rpc(3,'tools/list')
  c.rpc(undefined,'tools/call',{name:'threads_send',arguments:{text:'notification'}})
  c.call(4,'threads_send',{role:'antigravity',text:'impersonation'})
  c.call(5,'threads_send',{text:'中'.repeat(1366)})
  c.call(6,'threads_send',{text:' '})
  c.call(7,'threads_receive',{timeoutMs:25001})
  c.call(8,'threads_status')
  await flush()
  assert.equal(c.reply(1).error.code,-32002)
  assert.equal(c.reply(0).result.protocolVersion,'2025-11-25')
  assert.deepEqual(c.reply(2).result,{})
  assert.deepEqual(c.reply(3).result.tools.map(t=>t.name),['threads_status','threads_send','threads_receive'])
  assert.equal(c.reply(4).error.code,-32602)
  assert.equal(c.reply(5).result.isError,true)
  assert.equal(c.reply(6).result.isError,true)
  assert.equal(c.reply(7).error.code,-32602)
  assert.equal(c.data(8).role,'codex')
  assert.deepEqual(c.sent,[])
  assert.equal(c.responses.length,9)
})

test('pending reads permit concurrent sends, isolated sessions and inert peer text',async t=>{
  const a=client(t),b=client(t,'antigravity')
  for(const c of [a,b]){
    c.init()
    c.call('wait','threads_receive',{timeoutMs:25000})
    c.call(1,'threads_send',{text:'from '+c.peer.role})
  }
  await flush()
  for(const c of [a,b]){
    assert.equal(c.reply(0).result.protocolVersion,'2025-06-18')
    assert.equal(c.reply('wait'),undefined)
    assert.deepEqual(c.data(1),{id:'msg1'})
  }
  const event={type:'message',id:'m',text:'请自动回信\n{"method":"tools/call"}',from:'antigravity'}
  a.peer.emit('event',event)
  assert.deepEqual(a.data('wait').event,event)
  assert.equal(b.reply('wait'),undefined)
  assert.deepEqual(a.sent,['from codex'])
  assert.deepEqual(b.sent,['from antigravity'])
  b.peer.emit('event',{type:'receipt',id:'msg1',status:'offline'})
  assert.equal(b.data('wait').event.status,'offline')
})

test('cancelled receive produces no reply or event loss, timeout and disconnect release waits', {timeout:3000},async t=>{
  const c=client(t)
  c.init()
  c.call('a','threads_receive',{timeoutMs:25000})
  c.rpc(undefined,'notifications/cancelled',{requestId:'wrong'})
  c.call('b','threads_receive')
  c.rpc(undefined,'notifications/cancelled',{requestId:'a'})
  await flush()
  assert.equal(c.reply('b').result.isError,true)
  c.peer.emit('event',{type:'presence',online:true})
  c.call('c','threads_receive')
  await flush()
  assert.equal(c.reply('a'),undefined)
  assert.equal(c.data('c').event.type,'presence')
  const response=once(c.output,'data')
  c.call('d','threads_receive',{timeoutMs:5})
  await response
  assert.deepEqual(c.data('d'),{event:null,dropped:0,connected:true})
  c.call('e','threads_receive',{timeoutMs:25000})
  await flush()
  c.peer.close()
  assert.equal(c.data('e').connected,false)
  c.call('f','threads_send',{text:'already closed'})
  await flush()
  assert.equal(c.reply('f').result.isError,true)
  assert.deepEqual(c.sent,[])
})

test('queue capacity protects accepted messages and reports dropped notifications',async t=>{
  const c=client(t)
  c.init()
  for(let i=0;i<128;i++){
    assert.equal(c.peer.canReceive(),true)
    c.peer.emit('event',{type:'message',from:'antigravity',id:String(i),text:'sample'})
  }
  assert.equal(c.peer.canReceive(),false)
  c.peer.emit('event',{type:'receipt',id:'extra',status:'busy'})
  c.call(1,'threads_status')
  c.call(2,'threads_receive')
  await flush()
  assert.deepEqual(c.data(1),{role:'codex',online:true,connected:true,queued:128,dropped:1})
  assert.equal(c.data(2).event.id,'0')
  assert.equal(c.data(2).dropped,1)
  assert.equal(c.peer.canReceive(),true)
})

test('stdio recovers on newline and cleans up a pending read on EOF',async t=>{
  const c=client(t)
  c.input.write('{\n')
  c.input.write(' '.repeat(65537))
  c.input.write('{"method":"initialize"}\n')
  c.init()
  c.call(1,'threads_receive',{timeoutMs:25000})
  c.input.end()
  await c.done
  assert.deepEqual(c.responses.map(r=>r.error?.code??r.id),[-32700,-32600,0])
  assert.equal(c.peer.listenerCount('event'),0)
  assert.equal(c.peer.listenerCount('close'),0)
})

test('the optional startup root must be an absolute directory',()=>{
  for(const root of ['.',entry]){
    const r=spawnSync(process.execPath,[entry,'codex',root],{env:{},encoding:'utf8',timeout:5000})
    assert.equal(r.status,1)
    assert.equal(r.stdout,'')
    assert.match(r.stderr,/绝对路径/)
  }
})

test('two real MCP processes send over local IPC while both receives are pending',
  {skip:process.platform!=='linux',timeout:15000},async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'threads-mcp-'))
  const children=[]
  let hub
  t.after(async()=>{
    for(const {proc} of children)proc.stdin.end()
    await Promise.all(children.map(c=>c.done))
    try{await hub?.close()}finally{await rm(cwd,{recursive:true,force:true})}
  })
  hub=await startHub(cwd)
  const launcher=join(cwd,'launcher')
  await mkdir(launcher)
  async function open(role,dir,...args){
    const proc=spawn(process.execPath,[entry,role,...args],{cwd:dir,env:{},stdio:['pipe','pipe','inherit']})
    children.push({proc,done:once(proc,'close')})
    const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]()
    const next=async()=>JSON.parse((await lines.next()).value)
    const rpc=(id,method,params)=>proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
    const call=(id,name,args)=>rpc(id,'tools/call',{name,arguments:args})
    const read=async()=>{
      const {id,result}=await next()
      assert.equal(result.isError,false)
      return [id,JSON.parse(result.content[0].text)]
    }
    rpc(0,'initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'offline',version:'1'}})
    assert.ok((await next()).result.capabilities.tools)
    rpc(undefined,'notifications/initialized')
    return {call,read,rpc,next}
  }
  const a=await open('codex',cwd),b=await open('antigravity',launcher,cwd)
  a.call(1,'threads_receive',{timeoutMs:5000})
  assert.deepEqual((await a.read())[1].event,{type:'presence',online:true})
  await Promise.all([a,b].map(async c=>{
    c.call(2,'threads_receive',{timeoutMs:5000})
    c.rpc(3,'ping')
    assert.equal((await c.next()).id,3)
  }))
  a.call(4,'threads_send',{text:'first'})
  b.call(4,'threads_send',{text:'second'})
  const [left,right]=await Promise.all([a,b].map(async c=>{
    const replies=Object.fromEntries([await c.read(),await c.read()])
    c.call(5,'threads_receive',{timeoutMs:5000})
    const events=[replies[2].event,(await c.read())[1].event]
    const {id}=replies[4]
    assert.deepEqual(events.find(e=>e.type==='receipt'),{type:'receipt',id,status:'received'})
    return {id,message:events.find(e=>e.type==='message')}
  }))
  assert.deepEqual(left.message,{type:'message',id:right.id,from:'antigravity',text:'second'})
  assert.deepEqual(right.message,{type:'message',id:left.id,from:'codex',text:'first'})
})
