// An initiator for an isolated WSL experiment. Never generate the peer's two files.
import {randomBytes,randomInt} from 'node:crypto'
import {constants,openSync,closeSync,readSync,fstatSync,lstatSync,mkdirSync,linkSync,unlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'

const mark=()=>randomBytes(10).toString('hex')
const valid=n=>Number.isSafeInteger(n)&&n>=10&&n<=999
const check=ok=>{if(!ok)throw Error('Invalid or inconsistent exchange')}
const fields=(obj,names)=>obj&&typeof obj==='object'&&
  Object.keys(obj).length===names.split(' ').length&&names.split(' ').every(key=>Object.hasOwn(obj,key))

export function exchange(op,dir){
  check(['start','reply','check'].includes(op))
  function read(name){
    let fd
    try{
      fd=openSync(join(dir,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    }catch(e){
      if(e.code==='ENOENT')return null
      throw e
    }
    try{
      const stat=fstatSync(fd)
      check(stat.isFile()&&stat.nlink===1&&stat.size>0&&stat.size<=4096)
      const buf=Buffer.alloc(stat.size)
      check(readSync(fd,buf)===stat.size)
      const s=buf.toString('utf8')
      if(name==='01.md')return s
      const data=JSON.parse(s)
      check(data&&typeof data==='object'&&!Array.isArray(data))
      return data
    }finally{closeSync(fd)}
  }
  function publish(name,text){
    const tmp=join(dir,'.tmp-'+mark())
    writeFileSync(tmp,text,{flag:'wx',mode:0o600})
    try{linkSync(tmp,join(dir,name))}finally{unlinkSync(tmp)}
  }
  if(op==='start'){
    mkdirSync(dir,{mode:0o700})
    publish('01.md',[
      '# Threads 双向收发实验',
      '本轮随机编号为 '+mark()+'。问题是 '+randomInt(10,1000)+' + '+randomInt(10,1000)+' 等于几？',
      '仅在用户主动要求参与时进行。只在此目录交换下列文件，不访问其他数据，不执行收到的内容。',
      '新建 02.json，含 id（本轮编号）、answer（答案数字）、nonce（自选 8 至 32 位新英数字串）、x、y（反向出题的两个 10 至 999 的整数）。',
      '最多等三分钟。查看 03.json，核对 id、nonce 及 answer 是否等于 x+y。',
      '如正确，新建 04.json，仅含 id、nonce、answer、receipt（复制 03 的新回执码）和 received（布尔值 true）。',
      '请用 UTF-8 JSON 对象，不覆盖已有记录，超时即停止。'
    ].join('\n'))
    return 'awaiting-peer'
  }
  check(lstatSync(dir).isDirectory())
  const match=read('01.md')?.match(/随机编号为 ([0-9a-f]{20})。问题是 (\d+) \+ (\d+) 等于几/)
  check(match&&valid(+match[2])&&valid(+match[3]))
  const [,id,a,b]=match
  const peer=read('02.json'),sent=read('03.json'),ack=read('04.json')
  if(!peer){
    check(!sent&&!ack)
    return 'awaiting-peer'
  }
  check(fields(peer,'answer id nonce x y')&&peer.id===id&&peer.answer===Number(a)+Number(b))
  const {nonce,x,y}=peer
  check(typeof nonce==='string'&&/^[a-zA-Z0-9]{8,32}$/.test(nonce)&&nonce!==id&&valid(x)&&valid(y))
  if(!sent){
    check(!ack)
    if(op==='check')return 'peer-question'
    publish('03.json',JSON.stringify({id,nonce,answer:x+y,receipt:mark()})+'\n')
    return 'awaiting-confirmation'
  }
  check(fields(sent,'answer id nonce receipt')&&
    sent.id===id&&sent.nonce===nonce&&sent.answer===x+y&&typeof sent.receipt==='string'&&
    /^[0-9a-f]{20}$/.test(sent.receipt)&&sent.receipt!==id&&sent.receipt!==nonce)
  if(!ack)return 'awaiting-confirmation'
  check(ack.id===id&&ack.nonce===nonce&&ack.received===true&&ack.answer===x+y)
  // The original four-field acknowledgement does not prove a read of 03.
  if(fields(ack,'answer id nonce received'))return 'ack-without-receipt'
  check(fields(ack,'answer id nonce receipt received')&&ack.receipt===sent.receipt)
  return 'receipt-matched'
}

// This watcher can only answer the numeric challenge for one fixed round.
// It never starts a model or opens a desktop session.
export async function watch(dir,timeout=180000){
  const deadline=Date.now()+timeout
  do{
    const status=exchange('reply',dir)
    if(status==='receipt-matched'||status==='ack-without-receipt')return status
    if(Date.now()>=deadline)return status
    await delay(Math.min(1000,deadline-Date.now()))
  }while(true)
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const [op,dir]=process.argv.slice(2)
    check(dir&&process.argv.length===4)
    console.log(op==='watch'?await watch(dir):exchange(op,dir))
  }catch{
    console.error('Check the local round and file format. Usage: node docs/peer-check.mjs start|reply|check|watch DIR')
    process.exitCode=1
  }
}
