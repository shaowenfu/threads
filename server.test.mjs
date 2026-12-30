import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {request} from 'node:http'
import {fileURLToPath} from 'node:url'

async function startServer(t){
  const home=await mkdtemp(join(tmpdir(),'threads-http-'))
  const server=spawn(process.execPath,[fileURLToPath(new URL('./server.mjs',import.meta.url))],{
    env:{...process.env,PORT:'0',THREADS_HOME:home},
    stdio:['ignore','pipe','inherit']
  })
  t.after(async()=>{
    if(server.exitCode===null&&server.signalCode===null){
      const closed=once(server,'close')
      server.kill()
      await closed
    }
    await rm(home,{recursive:true,force:true})
  })
  const [banner]=await once(server.stdout,'data')
  const port=Number(banner.toString().match(/127\.0\.0\.1:(\d+)/)[1])
  const ip='127.0.0.1:'+port, local='localhost:'+port
  async function call(host,path,headers={},data={op:'title',text:host}){
    const write=path.split('?')[0]==='/act'
    const req=request({host:'127.0.0.1',port,path,method:write?'POST':'GET',
      headers:{host,'content-type':'application/json',...headers}})
    const response=once(req,'response')
    req.end(write?JSON.stringify(data):undefined)
    const [res]=await response
    const body=await res.setEncoding('utf8').toArray()
    return {status:res.statusCode,body:body.join(''),etag:res.headers.etag}
  }
  return {ip,local,port,call}
}

test('both loopback names load Threads and accept only matching origins', {timeout:15000},async t=>{
  const {ip,local,port,call}=await startServer(t)
  for(const host of [ip,local]){
    const page=await call(host,'/')
    assert.equal(page.status,200)
    assert.match(page.body,/<title>Threads/)
    assert.equal((await call(host,'/act',{origin:'http://'+host})).status,200)
    const state=await call(host,'/state')
    assert.equal(state.status,200)
    assert.equal(JSON.parse(state.body).state.title,host)
  }
  assert.equal((await call('example.org:'+port,'/')).status,400)
  assert.equal((await call('localhost:1','/state')).status,400)
  assert.equal((await call(local,'/state',{'sec-fetch-site':'cross-site'})).status,400)
  assert.equal((await call(ip,'/act',{origin:'http://'+local})).status,400)
  assert.equal((await call(local,'/act')).status,400)
})

test('project selection is per request, including cache checks and writes from different tabs',{timeout:15000},async t=>{
  const {local,call}=await startServer(t)
  const origin='http://'+local
  const created=await call(local,'/act',{origin},{op:'createProject',title:'Separate'})
  assert.equal(created.status,200)
  const {project}=JSON.parse(created.body)
  const query='?project='+project
  const edit=await call(local,'/act'+query,{origin},{op:'memory',version:0,text:'TARGET_ONLY'})
  assert.equal(edit.status,200)
  const main=await call(local,'/state')
  assert.doesNotMatch(main.body,/TARGET_ONLY/)
  assert.equal(JSON.parse(main.body).projects.length,2)
  const selected=await call(local,'/state'+query,{'if-none-match':main.etag})
  assert.equal(JSON.parse(selected.body).state.memory,'TARGET_ONLY')
  assert.equal((await call(local,'/state'+query,{'if-none-match':selected.etag})).status,304)
  assert.equal((await call(local,'/act?project=unknown',{origin})).status,400)
  assert.equal((await call(local,'/state?project=default')).body,main.body)
})
