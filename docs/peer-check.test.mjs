import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync,symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFile} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'
import {exchange,watch} from './peer-check.mjs'

// Only synthetic peers in fresh directories. Never read live exchange files.
function sample(t){
  const root=mkdtempSync(join(tmpdir(),'threads-receipts-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir=join(root,'round')
  const run=(op='check')=>exchange(op,dir)
  assert.equal(run('start'),'awaiting-peer')
  const path=n=>join(dir,'0'+n+'.json')
  const write=(n,o)=>writeFileSync(path(n),JSON.stringify(o))
  const read=n=>JSON.parse(readFileSync(path(n),'utf8'))
  const [,id,a,b]=readFileSync(join(dir,'01.md'),'utf8').match(/([a-f0-9]{20})。问题是 (\d+) \+ (\d+)/)
  const question={id,answer:Number(a)+Number(b),nonce:'SamplePeer',x:15,y:99}
  return {dir,run,path,write,read,question}
}
test('timeout does not simulate a peer and a later watch reuses the original reply',async t=>{
  const {dir,write,read,question,path}=sample(t)
  assert.equal(await watch(dir,0),'awaiting-peer')
  assert.equal(existsSync(path(2)),false)
  write(2,question)
  assert.equal(await watch(dir,0),'awaiting-confirmation')
  const sent=read(3)
  write(4,{...sent,received:true})
  assert.equal(await watch(dir,0),'receipt-matched')
  assert.deepEqual(read(3),sent)
})
test('a separate CLI watcher receives a synthetic question and confirms a return receipt',async t=>{
  const {dir,write,read,question,path}=sample(t)
  const cli=fileURLToPath(new URL('./peer-check.mjs',import.meta.url))
  const watcher=promisify(execFile)(process.execPath,[cli,'watch',dir],{timeout:8000})
  write(2,question)
  for(let i=0;i<100&&!existsSync(path(3));i++)await delay(50)
  if(existsSync(path(3))){
    const response=read(3)
    assert.equal(response.answer,114)
    write(4,{...response,received:true})
  }
  assert.equal((await watcher).stdout.trim(),'receipt-matched')
})
test('initiator replies once and requires a fresh echoed receipt',t=>{
  const {run,path,write,read,question}=sample(t)
  assert.throws(()=>run('start'))
  assert.equal(run('reply'),'awaiting-peer')
  assert.equal(existsSync(path(2)),false)
  write(2,question)
  assert.equal(run(),'peer-question')
  assert.equal(existsSync(path(3)),false)
  assert.equal(run('reply'),'awaiting-confirmation')
  const sent=read(3)
  assert.equal(sent.answer,114)
  assert.equal(run('reply'),'awaiting-confirmation')
  assert.deepEqual(read(3),sent)
  assert.equal(existsSync(path(4)),false)
  const {receipt,...fields}=sent
  write(4,{...fields,received:true})
  assert.equal(run(),'ack-without-receipt')
  write(4,{...fields,received:true,receipt:'stale'})
  assert.throws(()=>run())
  write(4,{...sent,received:true})
  assert.equal(run(),'receipt-matched')
})
test('wrong round, answers, fields, unsafe numbers and early ack cannot cause a reply',t=>{
  const {run,write,path,question}=sample(t)
  for(const change of [{id:'stale'},{answer:-1},{nonce:question.id},{x:8},{y:1.5},{text:'ignored'}]){
    write(2,{...question,...change})
    assert.throws(()=>run('reply'))
  }
  write(2,question)
  write(4,{received:true})
  assert.throws(()=>run('reply'))
  assert.equal(existsSync(path(3)),false)
})
test('malformed, oversized and linked messages fail closed',t=>{
  for(const data of ['{',' '.repeat(4097),null]){
    const {run,path}=sample(t)
    if(data===null)symlinkSync('01.md',path(2))
    else writeFileSync(path(2),data)
    assert.throws(()=>run('reply'))
    assert.equal(existsSync(path(3)),false)
  }
})
