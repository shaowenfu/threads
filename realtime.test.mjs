import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {execFile} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startHub,connectPeer} from './realtime.mjs'

const options={timeout:10000,skip:process.platform!=='linux'&&'Requires Linux or WSL'}

async function room(t){
  const root=await mkdtemp(join(tmpdir(),'threads-duplex-'))
  const active=new Set()
  let hub
  async function shutdown(){
    if(hub)await hub.close()
    hub=null
  }
  t.after(async()=>{
    for(const peer of active)peer.close()
    try{await shutdown()}finally{await rm(root,{recursive:true,force:true})}
  })
  hub=await startHub(root)

  async function joinPeer(role){
    const peer=await connectPeer(role,root)
    active.add(peer)
    peer.once('close',()=>active.delete(peer))
    assert.equal(peer.role,role)
    // Record immediately so a burst delivered in one tick cannot lose events.
    const log=[]
    peer.on('event',event=>log.push(event))
    const events=type=>log.filter(e=>e.type===type)
    async function until(ready){
      while(!ready()){
        assert.ok(active.has(peer),'peer closed before expected event')
        await once(peer,'event',{signal:t.signal})
      }
    }
    return {
      peer,events,until,
      send:text=>({id:peer.send(text),text,from:role}),
      receipt:async(id,status='received')=>{
        const matches=()=>events('receipt').filter(e=>e.id===id)
        await until(()=>matches().length)
        assert.deepEqual(matches().map(e=>e.status),[status])
      }
    }
  }
  async function pair(){
    const a=await joinPeer('codex'),b=await joinPeer('antigravity')
    await Promise.all([a,b].map(p=>p.until(()=>p.peer.online)))
    return [a,b]
  }
  return {root,joinPeer,pair,shutdown}
}

function messages(client){
  return client.events('message').map(({id,text,from})=>({id,text,from}))
}

test('both peers send 12 messages before waiting, in order with one receipt per ID',options,async t=>{
  const {pair}=await room(t)
  const [a,b]=await pair()
  const left=[],right=[]
  for(let i=0;i<12;i++){
    left.push(a.send('A '+i))
    right.push(b.send('B '+i))
  }
  assert.equal(new Set([...left,...right].map(m=>m.id)).size,24)
  for(const [client,sent,incoming] of [[a,left,right],[b,right,left]]){
    await client.until(()=>client.events('receipt').length>=12&&messages(client).length>=12)
    assert.deepEqual(messages(client),incoming)
    assert.equal(client.events('receipt').length,12)
    for(const {id} of sent)await client.receipt(id)
  }
})

test('offline messages are rejected and never replayed on reconnection',options,async t=>{
  const {pair,joinPeer}=await room(t)
  const [a,b]=await pair()
  const closed=once(b.peer,'close')
  b.peer.close()
  await closed
  await a.until(()=>!a.peer.online)
  assert.equal(a.events('presence').at(-1).online,false)
  await a.receipt(a.send('missed').id,'offline')
  const replacement=await joinPeer('antigravity')
  await a.until(()=>a.peer.online)
  assert.equal(a.events('presence').at(-1).online,true)
  const fresh=a.send('new')
  await a.receipt(fresh.id)
  assert.deepEqual(messages(replacement),[fresh])
})

test('a duplicate role cannot displace the connected peer',options,async t=>{
  const {pair,joinPeer}=await room(t)
  const [a,b]=await pair()
  await assert.rejects(joinPeer('codex'))
  await assert.rejects(joinPeer('antigravity'))
  const sent=b.send('original connection')
  await b.receipt(sent.id)
  assert.deepEqual(messages(a),[sent])
})

test('a peer without an event subscriber is busy and does not receive a replay',options,async t=>{
  const [a,b]=await (await room(t)).pair()
  b.peer.removeAllListeners('event')
  await a.receipt(a.send('unread').id,'busy')
  const delivered=[]
  b.peer.on('event',e=>{if(e.type==='message')delivered.push(e.id)})
  const fresh=a.send('now listening')
  await a.receipt(fresh.id)
  assert.deepEqual(delivered,[fresh.id])
})

test('a sender closing with a pending message settles it once as unknown',options,async t=>{
  const [a]=await (await room(t)).pair()
  const closed=once(a.peer,'close')
  const sent=a.send('pending')
  a.peer.close()
  await closed
  assert.deepEqual(a.events('receipt').map(({id,status})=>({id,status})),
    [{id:sent.id,status:'unknown'}])
  assert.throws(()=>a.peer.send('closed'))
})

test('the same roles in different roots only reach their own room',options,async t=>{
  const [a,b]=await (await room(t)).pair()
  const [c,d]=await (await room(t)).pair()
  const first=a.send('first room'),second=c.send('second room')
  await Promise.all([a.receipt(first.id),c.receipt(second.id)])
  assert.deepEqual(messages(b),[first])
  assert.deepEqual(messages(d),[second])
})

test('send rejects empty and oversized UTF-8 text while accepting exactly 4096 bytes',options,async t=>{
  const [a,b]=await (await room(t)).pair()
  const limit='🧵'.repeat(1024)
  assert.equal(Buffer.byteLength(limit),4096)
  assert.throws(()=>a.peer.send(''))
  assert.throws(()=>a.peer.send('  \t\n'))
  assert.throws(()=>a.peer.send(limit+'a'))
  const sent=a.send(limit)
  await a.receipt(sent.id)
  assert.deepEqual(messages(b),[sent])
})

test('closing the hub releases both active peers',options,async t=>{
  const {pair,shutdown}=await room(t)
  const [a,b]=await pair()
  const closed=[once(a.peer,'close'),once(b.peer,'close')]
  await Promise.all([shutdown(),...closed])
})

test('two independent probe clients exchange simultaneous bursts and random echoes',options,async t=>{
  const {root}=await room(t)
  const entry=fileURLToPath(new URL('./realtime.mjs',import.meta.url))
  await Promise.all(['codex','antigravity'].map(async role=>{
    const {stdout}=await promisify(execFile)(process.execPath,[entry,'probe',role],{cwd:root,env:{},timeout:8000})
    const summary=JSON.parse(stdout.trim().split('\n').at(-1))
    assert.equal(summary.role,role)
    assert.equal(summary.sent,16)
    assert.equal(summary.received,16)
    assert.equal(summary.receipts,17)
    assert.equal(summary.echoed,true)
    assert.ok(summary.maxReceiptMs>=summary.medianReceiptMs)
  }))
})
