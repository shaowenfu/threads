import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {createServer,createConnection,Socket} from 'node:net'
import {tmpdir} from 'node:os'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {text} from 'node:stream/consumers'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {startWorkbenchServer} from '../apps/web/src/index.ts'
import {lockWorkbenchServer,openWorkbench} from '../apps/web/src/workbench-store.ts'

const options={skip:process.platform==='win32',timeout:15000}
const entry=fileURLToPath(new URL('../apps/web/src/index.ts',import.meta.url))
const readyLine=/^Threads 工作台 (http:\/\/127\.0\.0\.1:\d+)$/u
function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'threads-start-'))
  const bridge=join(home,'antigravity-bridge.sock')
  const db=join(home,'workbench.sqlite')
  const children=[]
  function run(embedded=false) {
    const child=spawn(process.execPath,[entry],{env:{
      PATH:process.env.PATH,HOME:home,THREADS_HOME:home,CODEX_HOME:home,CLAUDE_CONFIG_DIR:home,PORT:'0',
      ...(embedded?{THREADS_DESKTOP_EMBEDDED:'1'}:{}),
    }})
    const exit=once(child,'close')
    const listening=Promise.withResolvers()
    createInterface({input:child.stdout,crlfDelay:Infinity}).on('line',line=>{
      const origin=readyLine.exec(line)?.[1]
      if(origin) listening.resolve(origin)
    })
    const result={child,exit,stderr:text(child.stderr),ready:Promise.race([listening.promise,exit.then(()=>null)])}
    children.push(result)
    return result
  }
  t.after(async()=>{
    for(const {child,exit} of children) {
      if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL')
      await exit
    }
    rmSync(home,{recursive:true,force:true})
  })
  return {home,bridge,db,run}
}

function startupProblem(stderr) {
  if(stderr.includes('已有服务')) return 'directory busy'
  if(stderr.includes('已被占用')) return 'port busy'
  if(stderr.includes('桥接')) return 'bridge check failed'
  if(stderr.includes('无法打开工作台数据或启动服务')) return 'data or startup failure'
  return /\b(?:ERR_[A-Z_]+|EACCES|EPERM|ENOENT)\b/u.exec(stderr)?.[0] ??
    (stderr.trim()?'unclassified startup error':'no startup error')
}

async function winningAttempt(attempts) {
  const origins=await Promise.all(attempts.map(item=>item.ready))
  const readyCount=origins.filter(Boolean).length
  if(readyCount!==1) {
    const diagnostics=await Promise.all(attempts.map(async ({child,stderr},index)=>({
      ready:!!origins[index],code:child.exitCode,signal:child.signalCode,
      problem:child.exitCode!==null || child.signalCode!==null?startupProblem(await stderr):'still running',
    })))
    assert.equal(readyCount,1,'Concurrent CLI startup: '+JSON.stringify(diagnostics))
  }
  const winner=attempts[origins.findIndex(Boolean)]
  const loser=attempts[origins.indexOf(null)]
  assert.deepEqual(await loser.exit,[1,null])
  assert.equal(startupProblem(await loser.stderr),'directory busy')
  return winner
}

async function stop(service) {
  const done=once(service.server,'close')
  service.close()
  await done
}

test('a busy port or a live legacy bridge rejects startup before touching the workbench database',options,async t=>{
  const {home,bridge,db}=fixture(t)
  const busy=createServer().listen(0,'127.0.0.1')
  await once(busy,'listening')
  const {port}=busy.address()
  try {
    await assert.rejects(startWorkbenchServer(port,home),/端口.*已被占用/u)
    assert.deepEqual(readdirSync(home),[])
  } finally {busy.close()}
  writeFileSync(db,'',{mode:0o600})
  const old=new DatabaseSync(db)
  old.exec('CREATE TABLE legacy(value TEXT)')
  old.close()
  const original=readFileSync(db)
  const connections=[]
  const owner=createServer(socket=>{ connections.push(socket); socket.resume() }).listen(bridge)
  await once(owner,'listening')
  try {
    await assert.rejects(startWorkbenchServer(port,home),/已有服务/u)
    assert.deepEqual(readFileSync(db),original)
    assert.deepEqual(readdirSync(home).sort(),['antigravity-bridge.sock','workbench.sqlite'])
    const client=createConnection(bridge)
    await once(client,'connect')
    client.destroy()
    assert.equal(connections.length,2)
    assert.ok(connections.every(socket=>socket.bytesRead===0))
    const retry=createServer().listen(port,'127.0.0.1')
    await once(retry,'listening')
    retry.close()
  } finally {
    for(const socket of connections) socket.destroy()
    owner.close()
  }
})

test('an unsafe bridge or lock file cannot trigger migration',options,async t=>{
  const {home,bridge,db}=fixture(t)
  writeFileSync(bridge,'keep')
  await assert.rejects(startWorkbenchServer(0,home),/桥接/u)
  assert.equal(readFileSync(bridge,'utf8'),'keep')
  assert.equal(existsSync(db),false)
  const other=fixture(t)
  symlinkSync(bridge,join(other.home,'.workbench-lock.sqlite'))
  await assert.rejects(startWorkbenchServer(0,other.home),/独占/u)
  assert.equal(readFileSync(bridge,'utf8'),'keep')
  assert.equal(existsSync(other.db),false)
})

test('an unresponsive bridge probe times out without opening the store or exposing an API',options,async t=>{
  const {home,bridge,db}=fixture(t)
  const owner=createServer().listen(bridge)
  await once(owner,'listening')
  const reserve=createServer().listen(0,'127.0.0.1')
  await once(reserve,'listening')
  const {port}=reserve.address()
  reserve.close()
  const pending=Promise.withResolvers()
  const connect=Socket.prototype.connect
  const probe=t.mock.method(Socket.prototype,'connect',function(...args) {
    if (args[0]?.[0]?.path===bridge) {
      pending.resolve()
      return this
    }
    return connect.apply(this,args)
  })
  try {
    const result=assert.rejects(startWorkbenchServer(port,home),/桥接/u)
    await pending.promise
    probe.mock.restore()
    await assert.rejects(fetch('http://127.0.0.1:'+port+'/api/desktop'))
    await result
    assert.equal(existsSync(db),false)
  } finally {owner.close()}
})

test('a separate process holds the directory lock before bridge startup, direct store connections stay independent',options,async t=>{
  const {home,db,run}=fixture(t)
  const release=lockWorkbenchServer(home)
  try {
    const losing=run()
    assert.deepEqual(await losing.exit,[1,null])
    assert.match(await losing.stderr,/已有服务/u)
    assert.equal(existsSync(db),false)
    const a=openWorkbench(home),b=openWorkbench(home)
    a.close()
    b.close()
  } finally {release()}
  const service=await startWorkbenchServer(0,home)
  try {assert.throws(()=>lockWorkbenchServer(home),/已有服务/u)}
  finally {await stop(service)}
  lockWorkbenchServer(home)()
})

test('only one CLI wins concurrent startup, then restart recovers the socket and lock after SIGKILL',options,async t=>{
  const {home,bridge,run}=fixture(t)
  const winner=await winningAttempt([run(),run()])
  assert.equal((await fetch(await winner.ready+'/api/desktop')).status,200)
  winner.child.kill('SIGKILL')
  await winner.exit
  assert.ok(existsSync(bridge))
  const next=await startWorkbenchServer(0,home)
  try {
    const origin='http://127.0.0.1:'+next.server.address().port
    assert.equal((await fetch(origin+'/api/desktop')).status,200)
    const client=createConnection(bridge)
    await once(client,'connect')
    client.destroy()
  } finally {await stop(next)}
  assert.equal(existsSync(bridge),false)
})

test('concurrent CLI startup elects one writer while the lock database has a reader',options,async t=>{
  const {home,run}=fixture(t)
  const path=join(home,'.workbench-lock.sqlite')
  writeFileSync(path,'',{mode:0o600})
  const reader=new DatabaseSync(path,{readOnly:true})
  try {
    reader.exec('BEGIN')
    reader.prepare('SELECT count(*) FROM sqlite_schema').get()
    const winner=await winningAttempt([run(),run(true)])
    assert.equal((await fetch(await winner.ready+'/api/desktop')).status,200)
    assert.throws(()=>lockWorkbenchServer(home),/已有服务/u)
  } finally {
    reader.close()
  }
})
