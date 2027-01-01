import {execFile} from 'node:child_process'
import {access,realpath} from 'node:fs/promises'
import {dirname,join} from 'node:path'

export type WorkspaceTest = {status:'pass'|'assertion'|'fail'|'unavailable';detail:string;exitCode?:number}

const unavailable:WorkspaceTest={status:'unavailable',detail:'需要可用的 Linux 用户、网络及进程命名空间和 Bubblewrap。'}
export const missingNpm='未找到可用的系统 npm，未运行项目测试。请在工作台所在环境安装开发工具。'
const node='/runtime/node'
const accepted='/project/.threads-acceptance.mjs'

// Keep ordinary sockets inside the private network namespace. Other families
// such as AF_VSOCK can reach host services independently of that namespace.
function socketPolicy() {
  const x64=process.arch==='x64'
  const load=0x20,equals=0x15,bits=0x45,ret=0x06,allow=0x7fff0000,deny=0x50001
  const rows=[
    [load,0,0,4], [equals,1,0,x64?0xc000003e:0xc00000b7], [ret,0,0,0x80000000],
    [load,0,0,0], [bits,0,1,0x40000000], [ret,0,0,deny],
    [equals,0,1,425], [ret,0,0,deny], // io_uring_setup can bypass socket filtering
    [equals,1,0,x64?41:198], [ret,0,0,allow], // socket
    [load,0,0,16], [equals,3,0,1], [equals,2,0,2], [equals,1,0,10],
    [ret,0,0,deny], [ret,0,0,allow]
  ]
  const policy=Buffer.alloc(8*rows.length)
  rows.forEach(([op,yes,no,value],index)=>{
    const offset=8*index
    policy.writeUInt16LE(op,offset)
    policy[offset+2]=yes
    policy[offset+3]=no
    policy.writeUInt32LE(value,offset+4)
  })
  return policy
}

async function execute(sandbox:string[],command:string[],policy:Buffer,timeout=90_000) {
  return new Promise<{exitCode?:number;output:string;limit:boolean}>((resolve)=>{
    const child=execFile('/usr/bin/prlimit',[
      '--as=4294967296','--cpu=40','--core=0','--fsize=67108864','--nproc=1024','--',
      '/usr/bin/bwrap',...sandbox,'--seccomp','0','--',...command
    ],{cwd:'/',env:{},timeout,killSignal:'SIGKILL',maxBuffer:256*1024},(error,stdout,stderr)=>{
      resolve({exitCode:error?(typeof error.code==='number'?error.code:undefined):0,
        output:[stdout,stderr].filter(Boolean).join('\n'),limit:Boolean(error?.killed || error?.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')})
    })
    child.stdin?.on('error',()=>{}).end(policy)
  })
}

export async function runWorkspaceTest(path:string,check:'acceptance'|'node'|'npm',acceptance?:string):Promise<WorkspaceTest> {
  if (process.platform!=='linux' || !['x64','arm64'].includes(process.arch)) return unavailable
  const executable=await realpath(process.execPath)
  // Mount the interpreter, OS runtime, and disposable replay tree. The host
  // home, workbench sockets, WSL mounts, and inherited environment stay out.
  const sandbox=[
    '--unshare-all','--unshare-user','--disable-userns','--cap-drop','ALL','--new-session','--die-with-parent','--clearenv',
    '--ro-bind','/usr/bin','/usr/bin','--ro-bind','/usr/lib','/usr/lib','--ro-bind-try','/usr/lib64','/usr/lib64',
    '--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--proc','/proc','--dev','/dev','--size',String(64*1024*1024),'--tmpfs','/tmp',
    '--ro-bind',executable,node,'--symlink',node,'/runtime/bin/node','--ro-bind',path,'/project',
    '--setenv','PATH','/runtime/bin:/usr/bin:/bin','--setenv','HOME','/tmp','--setenv','TMPDIR','/tmp',
    // Use checked Wasm bounds instead of reserving more address space than
    // the replay's 4 GiB limit, including in child Node test processes.
    '--setenv','NODE_OPTIONS','--disable-wasm-trap-handler',
    '--setenv','LANG','C.UTF-8','--setenv','NPM_CONFIG_USERCONFIG','/tmp/user.npmrc',
    '--setenv','NPM_CONFIG_GLOBALCONFIG','/tmp/global.npmrc','--chdir','/project'
  ]
  const policy=socketPolicy()
  const probe=await execute(sandbox,[node,'--eval','process.exit(process.cwd() === "/project" ? 0 : 2)'],policy)
  if (probe.exitCode!==0) return unavailable
  let command=[node,'--test','--test-reporter=tap','--test-concurrency=2']
  if (check==='acceptance' && acceptance) {
    // The mount is read-only. The path inside the replay lets the Coordinator
    // fixture import relative project modules on both revisions.
    sandbox.push('--ro-bind',acceptance,accepted)
    command.push(accepted)
  } else if (check==='npm') {
    // The portable desktop contains Node and SQLite. Allow the bundled
    // interpreter's sibling or OS installations, never an npm from the project.
    const roots=[join(dirname(executable),'../lib/node_modules/npm'),'/usr/local/lib/node_modules/npm','/usr/lib/node_modules/npm']
    let npm:string|undefined
    for(const root of new Set(roots)) {
      if(await access(join(root,'bin/npm-cli.js')).then(()=>true,()=>false)) { npm=root;break }
    }
    if (npm) {
      sandbox.push('--ro-bind',npm,'/runtime/npm','--symlink','/runtime/npm/bin/npm-cli.js','/runtime/bin/npm')
      command=[node,'/runtime/npm/bin/npm-cli.js','--offline','--ignore-scripts','--no-audit','--no-fund','test']
    } else if (await access('/usr/share/nodejs/npm/bin/npm-cli.js').then(()=>true,()=>false)) {
      sandbox.push('--ro-bind','/usr/share/nodejs','/usr/share/nodejs','--symlink','/usr/share/nodejs/npm/bin/npm-cli.js','/runtime/bin/npm')
      command=[node,'/usr/share/nodejs/npm/bin/npm-cli.js','--offline','--ignore-scripts','--no-audit','--no-fund','test']
    } else {
      return {status:'unavailable',detail:missingNpm}
    }
  }
  // A full project suite can take longer than a focused acceptance script.
  // Keep the same per-process CPU, memory, disk, output and network limits.
  const {exitCode,output,limit}=await execute(sandbox,command,policy,check==='npm'?240_000:90_000)
  if (/^(?:bwrap|prlimit):/u.test(output)) return unavailable
  const detail=limit?'验收超时或输出超过上限。':output.replace(/[^\P{C}\n\t]/gu,'').slice(-8000)
  if (!limit && exitCode===0 && !(check==='node' && /^# tests 0$/mu.test(output))) return {status:'pass',detail,exitCode}
  const assertion=check==='acceptance' && exitCode===1 && /(?:\bcode: ['"]ERR_ASSERTION['"]|\bAssertionError \[ERR_ASSERTION\])/u.test(output)
  return {status:assertion?'assertion':'fail',detail,exitCode}
}
