import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFile,mkdtemp,open,readFile,readdir,realpath,rename,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {isAbsolute,join} from 'node:path'
import {promisify} from 'node:util'

const exec=promisify(execFile)
const limit=48*1024
const changed='改动或分支已变化，请重新测试和复核'
const sensitive=/(^|\/)(?:\.env(?:\..*)?|\.envrc|\.npmrc|\.netrc|\.git-credentials|\.ssh|\.aws|id_(?:rsa|dsa|ecdsa|ed25519)|\.?(?:credentials?|secrets?)(?:\..*)?|[^/]+\.(?:key|pem|p8|p12|pfx|jks|keystore|ppk))(?:\/|$)/i
const secretText=/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{20,}/

function runner(cwd){
  // Local Git variables inherited from a parent hook must never redirect this checkout.
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(GIT_|CHAT_KEY$|CHAT_URL$)/i.test(key)))
  Object.assign(env,{GIT_TERMINAL_PROMPT:'0',GIT_EDITOR:':',GIT_NO_REPLACE_OBJECTS:'1'})
  async function git(...args){
    try{
      const {stdout}=await exec('git',args,{cwd,env,encoding:'buffer',maxBuffer:limit,timeout:30000,windowsHide:true})
      return new TextDecoder('utf-8',{fatal:true}).decode(stdout)
    }catch(e){
      if(e.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')throw Error('变更超过 48 KiB，请拆分后复核')
      // Errors from Git and hooks can contain private paths, code and credentials.
      throw Error(args[0]==='hook'?'Git 提交钩子未通过':'Git 操作失败，请检查工作区、提交身份和文件编码')
    }
  }
  return {git,env}
}

async function identity(git){
  const ref=(await git('rev-parse','--symbolic-full-name','HEAD')).trim()
  if(!ref.startsWith('refs/heads/'))throw Error('工作区处于分离 HEAD 状态，请先切换分支')
  return {branch:ref.slice('refs/heads/'.length),head:(await git('rev-parse','HEAD')).trim()}
}

const patch=(git,head,staged=false)=>git('diff',...(staged?['--cached']:[]),
  '--no-color','--no-textconv','--no-ext-diff','--no-renames','--full-index','--ignore-submodules=none',head,'--','.')

async function snapshot(cwd,git){
  const {head,branch}=await identity(git)
  const status=await git('status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignore-submodules=none')
  const files=[]
  for(const row of status.split('\0').filter(Boolean)){
    const file=row.slice(3)
    if(sensitive.test(file))throw Error('存在环境配置或密钥文件，请移出变更后再复核')
    if(/[\x00-\x1f\x7f]/.test(file))throw Error('文件名包含控制字符，无法安全显示')
    if(files.includes(file)||(row[0]!==' '&&row[1]!==' '&&!row.startsWith('??'))){
      throw Error('同一文件存在冲突或部分暂存的改动，请先手动处理')
    }
    files.push(file)
  }
  // Include new files in the patch without staging their contents in the real index.
  if(files.length)await git('add','--intent-to-add','--all','--','.')
  const diff=await patch(git,head)
  if(secretText.test(diff))throw Error('检测到疑似密钥，请移出变更后再复核')
  if(diff.includes('\0')||/^(?:Binary files |[-+]Subproject commit |(?:index [a-f0-9.]+|(?:new file|deleted file|old|new) mode) (?:160000|120000))/m.test(diff)||
    /^-\t-\t/m.test(await git('diff','--numstat','--no-renames','--no-textconv','--no-ext-diff',head,'--','.'))){
    throw Error('请单独处理二进制文件、链接或子模块变更')
  }
  if(files.length&&!diff)throw Error('无法生成完整的改动预览')
  const token=createHash('sha256').update(JSON.stringify([cwd,head,branch,status,diff])).digest('hex')
  return {token,head,branch,files,diff}
}

async function checkout(path,request){
  try{return await review(path,request)}
  catch(e){
    if(e.code)throw Error('工作区文件操作失败，请检查目录和读写权限')
    throw e
  }
}

async function review(path,request){
  if(typeof path!=='string'||!isAbsolute(path))throw Error('请选择工作区根目录')
  const cwd=await realpath(path).catch(()=>{throw Error('工作区不存在')})
  const {git,env}=runner(cwd)
  const top=(await git('rev-parse','--show-toplevel')).trimEnd()
  if(await realpath(top)!==cwd)throw Error('请选择工作区根目录')
  const metadata=(await git('rev-parse','--absolute-git-dir')).trimEnd()
  const index=join(metadata,'index'), lock=index+'.lock'
  const temp=await mkdtemp(join(tmpdir(),'threads-review-'))
  let locked=false
  try{
    if(request){
      const handle=await open(lock,'wx').catch(()=>{throw Error('Git 索引忙，请稍后重试')})
      locked=true
      await handle.close()
      if((await readdir(metadata)).some(name=>/^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-apply|rebase-merge|sequencer)$/.test(name))){
        throw Error('请先完成正在进行的 Git 操作')
      }
    }
    env.GIT_INDEX_FILE=join(temp,'index')
    await copyFile(index,env.GIT_INDEX_FILE)
    const preview=await snapshot(cwd,git)
    if(!request)return preview
    const {head,branch,files,diff,token}=preview
    if(!branch.startsWith('threads/'))throw Error('只能提交到 Threads 工作分支')
    if(token!==request.token)throw Error(changed)
    if(!files.length)throw Error('没有可提交的改动')

    // Run the repository's hooks, but do not let a hook publish a different tree.
    await git('add','--all','--','.')
    const tree=(await git('write-tree')).trim()
    if(await patch(git,head,true)!==diff)throw Error(changed)
    const hook=(name,...args)=>git('hook','run','--ignore-missing',name,'--',...args)
    const msg=join(temp,'COMMIT_EDITMSG')
    await hook('pre-commit')
    await writeFile(msg,request.message.trim()+'\n')
    await hook('prepare-commit-msg',msg,'message')
    await hook('commit-msg',msg)
    if((await git('write-tree')).trim()!==tree||await patch(git,head)!==diff)throw Error(changed)
    const commit=(await git('commit-tree',tree,'-p',head,'-F',msg)).trim()
    const now=await identity(git)
    if(now.branch!==branch||now.head!==head)throw Error(changed)
    await writeFile(lock,await readFile(env.GIT_INDEX_FILE))
    await git('update-ref','-m','commit: Threads','refs/heads/'+branch,commit,head)
    const result={commit,head,branch,files}
    try{
      await rename(lock,index)
      locked=false
      delete env.GIT_INDEX_FILE
    }catch{
      result.warning='已提交，但工作区索引未能更新，请检查暂存区'
    }
    try{await hook('post-commit')}catch{result.warning='已提交，但 post-commit 钩子执行失败'}
    return result
  }finally{
    if(locked)await rm(lock,{force:true})
    await rm(temp,{recursive:true,force:true})
  }
}

export function inspectChanges(path){
  return checkout(path)
}

export async function commitChanges(path,{token,message}={}){
  if(typeof token!=='string'||!token)throw Error('请先复核改动')
  if(typeof message!=='string'||!message.trim()||message.length>500||message.includes('\0'))throw Error('请输入 1 到 500 个字符的提交说明')
  return checkout(path,{token,message})
}
