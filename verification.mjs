import {spawn} from 'node:child_process'
import {mkdtemp,readdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {inspectWorktree} from './worktrees.mjs'
import {inspectChanges,commitChanges} from './changes.mjs'

// Only invoked after an explicit, local user action on a previewed Git snapshot.
// Test code is trusted host code. Never take a shell command from a message.
export async function runTests(cwd,signal,changed=[]){
  const files=(await readdir(cwd,{withFileTypes:true}))
    .filter(f=>f.isFile()&&(f.name==='test.mjs'||f.name.endsWith('.test.mjs')))
    .map(f=>f.name).sort()
  if(!files.length)throw Error('未找到根目录下的 test.mjs 或 *.test.mjs，无法自动验收')
  const selected=files.filter(name=>changed.includes(name))
  let focused
  if(selected.length&&selected.length<files.length){
    focused=await testFiles(cwd,signal,selected)
    if(!focused.passed)return focused
  }
  const suite=await testFiles(cwd,signal,files)
  return {...suite,focused}
}
async function testFiles(cwd,signal,files){
  const args=['--test','--test-reporter=tap',...files.map(name=>name.startsWith('-')?'./'+name:name)]
  const home=await mkdtemp(join(tmpdir(),'threads-tests-'))
  try{
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|SYSTEMROOT|COMSPEC|PATHEXT|LANG|TZ|TEMP|TMP|TMPDIR)$/i.test(k)))
    Object.assign(env,{HOME:home,USERPROFILE:home})
    const stop=AbortSignal.any([signal,AbortSignal.timeout(180000)])
    stop.throwIfAborted()
    return await new Promise((resolve,reject)=>{
      const win=process.platform==='win32'
      const child=spawn(process.execPath,args,{
        cwd,env,stdio:['ignore','pipe','pipe'],windowsHide:true,detached:!win
      })
      let log=''
      for(const pipe of [child.stdout,child.stderr])pipe.setEncoding('utf8').on('data',s=>{log=(log+s).slice(-8192)})
      const kill=()=>{
        if(!child.pid)return
        if(win)spawn('taskkill.exe',['/pid',String(child.pid),'/t','/f'],{windowsHide:true,stdio:'ignore'}).on('error',()=>child.kill())
        else try{process.kill(-child.pid,'SIGKILL')}catch{child.kill()}
      }
      stop.addEventListener('abort',kill,{once:true})
      child.once('error',()=>reject(Error('无法启动本地 Node 测试')))
      child.once('close',code=>{
        stop.removeEventListener('abort',kill)
        if(stop.aborted)return reject(Error('测试已取消或超时'))
        const count=k=>Number(log.match(new RegExp('^# '+k+' (\\d+)$','m'))?.[1]||0)
        resolve({node:process.version,command:['node',...args].join(' '),
          passed:code===0&&count('fail')===0&&count('pass')>0,tests:count('tests'),pass:count('pass'),fail:count('fail'),
          skipped:count('skipped'),exit:code,log:code===0?'':log.slice(-3000)})
      })
    })
  }finally{await rm(home,{force:true,recursive:true})}
}

const changed='改动或任务上下文已变化，请重新测试和复核'
const contextKey=(state,t)=>JSON.stringify([
  state.version,t.briefVersion,t.historyStart??0,t.messages.findLast(m=>m.kind==='input')?.id,t.checkpoint
])
export function createDelivery({state,save,workspace,run}){
  const active=new Map()
  for(const t of state.threads)if(t.checking){
    delete t.checking
    t.verification={status:'interrupted',error:'服务中断，请检查分支后重新验收'}
    save()
  }
  async function snapshot(t,expected){
    const w=await inspectWorktree(workspace(t.id))
    if(!w||w.base!==t.workspace.base||w.branch!==t.workspace.branch)throw Error('工作区不匹配')
    const result=await inspectChanges(w.path)
    if(result.branch!==w.branch||(expected!==undefined&&result.token!==expected))throw Error(changed)
    return {...result,path:w.path}
  }
  async function verify(t,token,signal){
    const v=t.verification
    try{
      const {path,files,diff}=await snapshot(t,token)
      if(!files.length)throw Error('没有改动')
      v.tests=await runTests(path,signal,files)
      if(!v.tests.passed)throw Error('本地测试未通过，请查看输出')
      await snapshot(t,token)
      signal.throwIfAborted()
      if(v.context!==contextKey(state,t))throw Error(changed)
      t.checking='reviewing'
      save()
      const inputs=t.messages.slice(t.historyStart??0).filter(m=>m.kind==='input'&&m.status==='completed'&&!m.stale&&!m.ask&&!m.replyTo)
      const result=await run('codex',{id:t.id,task:inputs[0]?.text,latest:inputs.at(-1)?.text,
        goal:t.brief?.goal,acceptance:t.brief?.acceptance,files,diff,tests:v.tests},signal,{repo:path,review:true})
      await snapshot(t,token)
      signal.throwIfAborted()
      if(v.context!==contextKey(state,t))throw Error(changed)
      v.reply=result.reply.slice(0,6000)
      v.status=result.verdict==='approve'?'approved':'changes'
    }catch(e){
      v.status='failed'
      v.error=signal.aborted?'已取消验收':e.message
    }finally{
      active.delete(t.id)
      delete t.checking
      save()
    }
  }
  return async function delivery({op,id,token,message}){
    const t=state.threads.find(x=>x.id===id)
    if(!t?.id||!t.workspace||!state.repository)throw Error('请选择有工作区的子会话')
    if(op==='cancelCheck'){
      active.get(t.id)?.abort()
      return {}
    }
    if(t.busy||t.queue.length||t.checking)throw Error('此会话正在工作，请稍后再试')
    if(op==='changes'){
      const {path,...preview}=await snapshot(t)
      const v=t.verification
      return {...preview,approved:v?.status==='approved'&&v.token===preview.token&&v.context===contextKey(state,t)}
    }
    if(!state.development||t.engine!=='codex'||!token||typeof token!=='string')throw Error('请启用开发模式并先查看改动')
    if(op==='verify'){
      const ctl=new AbortController()
      active.set(id,ctl)
      t.checking='testing'
      t.verification={token,status:'pending',context:contextKey(state,t)}
      save()
      void verify(t,token,ctl.signal)
      return {started:true}
    }
    const v=t.verification
    if(op!=='commit'||v?.status!=='approved'||v.token!==token||v.context!==contextKey(state,t)){
      throw Error('请先通过当前改动的测试和独立复核')
    }
    t.checking='committing'
    save()
    try{
      const {path}=await snapshot(t,token)
      if(v.context!==contextKey(state,t))throw Error(changed)
      const result=await commitChanges(path,{token,message})
      v.status='committed'
      v.commit=result.commit
      t.lastCommit=result
      return result
    }finally{
      delete t.checking
      save()
    }
  }
}
