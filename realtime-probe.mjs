// Transport-only probe. Each endpoint pushes its own burst without waiting for
// the first incoming frame or any acknowledgement. No prompts, files or model.
import {randomUUID} from 'node:crypto'
import {connectPeer} from './realtime.mjs'

const count=16
export async function probe(role){
  const peer=await connectPeer(role)
  const mine=randomUUID(),pending=new Map(),latencies=[]
  let started=false,received=0,remote,echoed=false
  const done=Promise.withResolvers()
  let timer
  function limit(ms){
    clearTimeout(timer)
    timer=setTimeout(()=>done.reject(Error('Peer timeout')),ms)
  }
  function send(type,n,nonce){
    const id=peer.send(JSON.stringify({type,n,nonce}))
    pending.set(id,performance.now())
  }
  function start(){
    if(started)return
    started=true
    limit(15000)
    for(let i=0;i<count;i++)send('burst',i,mine)
  }
  function onEvent(e){
    if(e.type==='presence'){
      if(!e.online)throw Error('Peer disconnected')
      start()
      return
    }
    if(e.type==='receipt'){
      if(e.status!=='received'||!pending.has(e.id))throw Error('Missing or rejected message')
      latencies.push(performance.now()-pending.get(e.id))
      pending.delete(e.id)
    }else if(e.type==='message'){
      const {type,n,nonce}=JSON.parse(e.text)
      if(!started||typeof nonce!=='string'||nonce.length!==36)throw Error('Invalid probe frame')
      if(received<count){
        remote??=nonce
        if(type!=='burst'||n!==received||nonce!==remote||nonce===mine)throw Error('Invalid burst')
        if(++received===count)send('echo',count,remote)
      }else{
        if(type!=='echo'||n!==count||nonce!==mine||echoed)throw Error('Invalid echo')
        echoed=true
      }
    }
    if(echoed&&!pending.size)done.resolve()
  }
  peer.on('event',e=>{
    try{onEvent(e)}catch{done.reject(Error('Invalid exchange or lost connection'))}
  })
  peer.on('close',()=>done.reject(Error('Coordinator disconnected')))
  try{
    if(peer.online)start()
    else{
      console.log('Connected. Waiting for the second endpoint.')
      limit(role==='codex'?14400000:30000)
    }
    await done.promise
    latencies.sort((a,b)=>a-b)
    console.log(JSON.stringify({role,sent:count,received,echoed,receipts:latencies.length,
      medianReceiptMs:+latencies[Math.floor(latencies.length/2)].toFixed(2),
      maxReceiptMs:+latencies.at(-1).toFixed(2)}))
  }finally{
    clearTimeout(timer)
    peer.close()
  }
}
