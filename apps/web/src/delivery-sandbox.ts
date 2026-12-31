import {execFile} from 'node:child_process'
import {mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'

export type ReplayResult={status:'pass'|'fail'|'error';detail:string}

// Classic seccomp BPF for Linux x86-64. Default to EPERM; only libc/Node
// startup, memory, threads, clocks and event-loop operations are allowed.
// Landlock limits execve to the runtime and file access to read-only runtime
// files. No sockets, fork/vfork, process signalling, ptrace or io_uring.
function filter() {
  const rows:Buffer[]=[]
  function op(code:number,k:number,yes=0,no=0) {
    const row=Buffer.alloc(8)
    row.writeUInt16LE(code);row[2]=yes;row[3]=no;row.writeUInt32LE(k,4)
    rows.push(row)
  }
  const load=0x20,eq=0x15,bits=0x45,ret=0x06,allow=0x7fff0000,deny=0x50001
  op(load,4) // seccomp_data.arch
  op(eq,0xc000003e,1)
  op(ret,0x80000000)
  op(load,0) // syscall number
  op(eq,435,0,1) // clone3: force glibc to use clone with inspectable flags
  op(ret,0x50026)
  op(eq,56,0,4)
  op(load,16)
  op(bits,0x10000,1) // CLONE_THREAD
  op(ret,deny)
  op(ret,allow)
  op(eq,302,0,4) // prlimit64: only the current process (pid = 0)
  op(load,16)
  op(eq,0,1)
  op(ret,deny)
  op(ret,allow)
  const syscalls=[
    0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,19,20,21,22,23,24,25,27,28,32,33,35,39,
    59,60,63,72,79,89,96,97,98,99,102,104,107,108,110,125,126,131,157,158,186,202,204,217,218,
    228,229,230,231,232,233,257,262,267,269,270,271,273,281,290,291,292,293,318,332,334,441,444,445,446
  ]
  for (const syscall of syscalls) {
    op(eq,syscall,0,1)
    op(ret,allow)
  }
  op(ret,deny)
  return Buffer.concat(rows)
}

const failure=(detail:string):ReplayResult=>({status:'error',detail})
const unavailable=failure('受限环境不可用或进程异常，请检查 Linux x64、Node 24、Landlock 和 setpriv。')

// Both trees use the same fixed launcher. No paths, command arguments,
// environment variables or stdout from members cross into the parent.
export async function replay(files:{path:string;content:string}[],entry:string):Promise<ReplayResult> {
  if (process.platform!=='linux' || process.arch!=='x64') return unavailable
  const dir=await mkdtemp('/tmp/threads-replay-')
  try {
    const policy=join(dir,'filter')
    await writeFile(policy,filter(),{mode:0o600,flag:'wx'})
    const node=await realpath(process.execPath)
    const runner=await readFile(new URL('./delivery-runner.mjs',import.meta.url),'utf8')
    const args=[
      '--as=1073741824','--cpu=2','--core=0','--','/usr/bin/setpriv','--no-new-privs',
      '--landlock-access','fs',
      '--landlock-rule','path-beneath:read-file,execute:'+node,
      '--landlock-rule','path-beneath:read-file,execute:/lib64/ld-linux-x86-64.so.2',
      '--landlock-rule','path-beneath:read-file:/usr/lib/x86_64-linux-gnu',
      '--landlock-rule','path-beneath:read-file:/dev/null',
      '--landlock-rule','path-beneath:read-file:'+policy,
      '--seccomp-filter',policy,'--',node,
      '--openssl-config=/dev/null','--permission','--no-addons','--disable-sigusr1','--jitless',
      '--max-old-space-size=64','--disallow-code-generation-from-strings','--no-warnings',
      '--experimental-vm-modules','--input-type=module','--eval',runner
    ]
    return await new Promise<ReplayResult>(resolve=>{
      const child=execFile('/usr/bin/prlimit',args,{
        cwd:'/',env:{},timeout:3500,killSignal:'SIGKILL',maxBuffer:4096
      },(error,out,err)=>{
        if (error || err) {
          resolve(error?.killed || error?.signal ? failure('测试超时或资源超限。') : unavailable)
          return
        }
        try {
          const {status,detail}=JSON.parse(out)
          if (['pass','fail','error'].includes(status) && typeof detail==='string' && detail.length<=512) {
            resolve({status,detail})
            return
          }
        } catch {}
        resolve(unavailable)
      })
      child.stdin?.on('error',()=>{}).end(JSON.stringify({files,entry}))
    })
  } finally {
    await rm(dir,{recursive:true,force:true})
  }
}
