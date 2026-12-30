import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync,symlinkSync,renameSync,unlinkSync} from 'node:fs'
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
test('a late question starts a separate confirmation window',async t=>{
  const {dir,write,read,question}=sample(t)
  write(2,question)
  const waiting=watch(dir,0,40)
  write(4,{...read(3),received:true})
  assert.equal(await waiting,'receipt-matched')
})
test('a watcher stops on a replaced directory, a new round or a missing reply',async t=>{
  const first=sample(t)
  const waiting=watch(first.dir,40)
  renameSync(first.dir,first.dir+'-old')
  const second=sample(t)
  renameSync(second.dir,first.dir)
  first.write(2,second.question)
  await assert.rejects(waiting)
  assert.equal(existsSync(first.path(3)),false)

  const third=sample(t)
  const listening=watch(third.dir,40)
  writeFileSync(join(third.dir,'01.md'),readFileSync(join(first.dir,'01.md')))
  third.write(2,second.question)
  await assert.rejects(listening)
  assert.equal(existsSync(third.path(3)),false)

  const last=sample(t)
  last.write(2,last.question)
  const confirming=watch(last.dir,0,40)
  unlinkSync(last.path(3))
  await assert.rejects(confirming)
  assert.equal(existsSync(last.path(3)),false)
})
test('long waits are bounded and only watch accepts a duration',async t=>{
  const {dir,path}=sample(t)
  const cli=fileURLToPath(new URL('./peer-check.mjs',import.meta.url))
  for(const args of [['watch',dir,'86401'],['watch',dir,'0'],['reply',dir,'60']]){
    await assert.rejects(promisify(execFile)(process.execPath,[cli,...args],{timeout:3000}),{code:1})
  }
  assert.equal(existsSync(path(3)),false)
})
test('a separate CLI watcher receives a synthetic question and confirms a return receipt',async t=>{
  const {dir,write,read,question,path}=sample(t)
  const cli=fileURLToPath(new URL('./peer-check.mjs',import.meta.url))
  write(2,question)
  const watcher=promisify(execFile)(process.execPath,[cli,'watch',dir,'14400'],{timeout:8000})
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
