// One opt-in, in-memory Coordinator relay per Unix user and canonical project root.
// The socket is an IPC endpoint. No message body or transcript is written to disk.
import {createServer,createConnection} from 'node:net'
import {createHash,randomUUID} from 'node:crypto'
import {EventEmitter,once} from 'node:events'
import {realpathSync,mkdirSync,lstatSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {createInterface} from 'node:readline'

function other(role){
  if(role==='codex')return 'antigravity'
  if(role==='antigravity')return 'codex'
  throw Error('Expected codex or antigravity')
}
function endpoint(root){
  if(process.platform!=='linux')throw Error('This experiment requires Linux or WSL')
  const uid=process.getuid()
  const dir='/tmp/threads-rt-'+uid
  try{mkdirSync(dir,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
  const st=lstatSync(dir)
  if(!st.isDirectory()||st.uid!==uid||(st.mode&0o077))throw Error('Expected an owner-only runtime directory')
  const key=createHash('sha256').update(realpathSync(root)).digest('hex').slice(0,40)
  return dir+'/'+key+'.sock'
}

const valid=text=>typeof text==='string'&&text.trim()!==''&&Buffer.byteLength(text)<=4096
const maxFrame=32768
const maxPending=64
function write(socket,data){
  if(!socket.writable||socket.writableLength>512*1024){
    socket.destroy()
    return false
  }
  socket.write(JSON.stringify(data)+'\n')
  return true
}

// A line may span chunks or share a chunk with the next frame.
async function* frames(socket){
  let pending=''
  socket.setEncoding('utf8')
  for await(const chunk of socket){
    const lines=(pending+chunk).split('\n')
    pending=lines.pop()
    if(pending.length>maxFrame)throw Error('Oversized frame')
    for(const line of lines){
      if(line.length>maxFrame)throw Error('Oversized frame')
      const msg=JSON.parse(line)
      if(!msg||typeof msg.type!=='string')throw Error('Invalid frame')
      yield msg
    }
  }
}

export async function startHub(root=process.cwd()){
  const users=new Map(),sockets=new Set()
  const server=createServer(socket=>{
    sockets.add(socket)
    socket.on('error',()=>socket.destroy())
    socket.setTimeout(5000,()=>socket.destroy())
    let self
    function settle(sender,id,status){
      const timer=sender?.outgoing.get(id)
      if(!timer)return
      clearTimeout(timer)
      sender.outgoing.delete(id)
      write(sender.socket,{type:'receipt',id,status})
    }
    socket.on('close',()=>{
      sockets.delete(socket)
      if(!self)return
      users.delete(self.role)
      for(const timer of self.outgoing.values())clearTimeout(timer)
      const target=users.get(other(self.role))
      if(target){
        for(const id of target.outgoing.keys())settle(target,id,'unknown')
        write(target.socket,{type:'presence',online:false})
      }
    })
    async function receive(){
      for await(const m of frames(socket)){
        if(!self){
          if(m.type!=='hello')throw Error()
          const target=users.get(other(m.role))
          if(users.has(m.role)){
            socket.end('{"type":"rejected"}\n')
            return
          }
          socket.setTimeout(0)
          self={role:m.role,socket,session:randomUUID(),next:1,outgoing:new Map()}
          users.set(m.role,self)
          write(socket,{type:'welcome',session:self.session,online:!!target})
          if(target)write(target.socket,{type:'presence',online:true})
          continue
        }
        const target=users.get(other(self.role))
        if(m.type==='ack'&&['received','busy'].includes(m.status)){
          settle(target,m.id,m.status)
          continue
        }
        if(m.type!=='send'||!valid(m.text)||m.seq!==self.next++)throw Error()
        const id=self.session+'-'+m.seq
        if(!target||self.outgoing.size>=maxPending){
          write(socket,{type:'receipt',id,status:target?'busy':'offline'})
          continue
        }
        const timer=setTimeout(()=>settle(self,id,'unknown'),10000)
        self.outgoing.set(id,timer)
        if(!write(target.socket,{type:'message',id,text:m.text,from:self.role})){
          settle(self,id,'unknown')
        }
      }
    }
    receive().catch(()=>socket.destroy())
  })
  server.maxConnections=12
  server.listen(endpoint(root))
  await once(server,'listening')
  return {close(){
    const closed=new Promise(resolve=>server.close(resolve))
    for(const s of sockets)s.destroy()
    return closed
  }}
}

export async function connectPeer(role,root=process.cwd()){
  other(role)
  const socket=createConnection(endpoint(root))
  socket.on('error',()=>socket.destroy())
  socket.setTimeout(5000,()=>socket.destroy())
  const stream=frames(socket)
  write(socket,{type:'hello',role})
  let hello
  try{
    hello=(await stream.next()).value
    if(hello?.type==='rejected')throw Error('Role already connected')
    if(hello?.type!=='welcome')throw Error('Coordinator handshake failed')
  }catch(e){socket.destroy();throw e}
  socket.setTimeout(0)
  const peer=new EventEmitter(),pending=new Set()
  let seq=0
  peer.role=role
  peer.online=hello.online
  peer.close=()=>socket.destroy()
  peer.send=text=>{
    if(!valid(text))throw Error('Expected nonempty text up to 4096 UTF-8 bytes')
    if(pending.size>=maxPending)throw Error('Too many outstanding messages')
    if(!write(socket,{type:'send',seq:++seq,text}))throw Error('Disconnected')
    const id=hello.session+'-'+seq
    pending.add(id)
    return id
  }
  async function receive(){
    try{
      for await(const event of stream){
        if(event.type==='presence')peer.online=event.online
        else if(event.type==='receipt'){
          if(!pending.delete(event.id))continue
        }else if(event.type==='message'){
          if(!peer.listenerCount('event')||peer.canReceive?.()===false){
            write(socket,{type:'ack',id:event.id,status:'busy'})
            continue
          }
          peer.emit('event',event)
          write(socket,{type:'ack',id:event.id,status:'received'})
          continue
        }else break
        peer.emit('event',event)
      }
    }finally{
      socket.destroy()
      peer.online=false
      for(const id of pending)peer.emit('event',{type:'receipt',id,status:'unknown'})
      peer.emit('close')
    }
  }
  // Give the caller a chance to install handlers before draining buffered frames.
  setImmediate(()=>receive().catch(()=>socket.destroy()))
  return peer
}

async function main(){
  const [op,role]=process.argv.slice(2)
  if(op==='serve'){
    const hub=await startHub()
    console.log('Threads Coordinator ready · local duplex only')
    const shutdown=()=>hub.close()
    process.once('SIGTERM',shutdown)
    process.once('SIGINT',shutdown)
    return
  }
  if(op==='probe'){
    const {probe}=await import('./realtime-probe.mjs')
    return probe(role)
  }
  if(op!=='chat')throw Error('Usage: node realtime.mjs serve | chat ROLE | probe ROLE')
  const peer=await connectPeer(role)
  const input=createInterface({input:process.stdin})
  const log=event=>console.log(JSON.stringify(event))
  log({type:'ready',role,online:peer.online})
  peer.on('event',log)
  peer.once('close',()=>{input.close();process.stdin.pause()})
  input.on('line',text=>{
    try{log({type:'sent',id:peer.send(text)})}
    catch(e){log({type:'error',reason:e.message})}
  })
  input.once('close',()=>peer.close())
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(e=>{
    console.error(e.code==='EADDRINUSE'?'Coordinator endpoint in use':e.code==='ENOENT'||e.code==='ECONNREFUSED'?'Start the local Coordinator first':e.message)
    process.exitCode=1
  })
}
