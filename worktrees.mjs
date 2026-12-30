import {execFile} from 'node:child_process'
import {lstat,mkdir,readFile,realpath,writeFile} from 'node:fs/promises'
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path'
import {promisify} from 'node:util'

const exec=promisify(execFile)
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const commit=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const pending=new Map()

async function git(cwd,...args){
  // A service launched by another Git process might inherit its index or work tree.
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)))
  env.GIT_TERMINAL_PROMPT='0'
  const {stdout}=await exec('git',args,{cwd,env,windowsHide:true,timeout:90000})
  return stdout.replace(/\r?\n$/,'')
}

async function stat(path){
  try{return await lstat(path)}
  catch(e){if(e.code!=='ENOENT')throw e}
}

// Resolve symlinks in an existing ancestor even when the root hasn't been created.
async function destination(path){
  if(await stat(path))return realpath(path)
  if(dirname(path)===path)throw Error('工作区根目录不可用')
  return join(await destination(dirname(path)),basename(path))
}

async function verify({repo,path,branch,base,common}){
  if(typeof base!=='string'||!commit.test(base))throw Error('工作区的起始提交无效')
  const info=await git(path,'rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir','--symbolic-full-name','HEAD')
  const [top,gitDir,ref]=info.split(/\r?\n/)
  if(await realpath(top)!==path||await realpath(gitDir)!==common||ref!=='refs/heads/'+branch)
    throw Error('工作区的仓库或分支已变更，请人工核对')
  const entries=await git(repo,'worktree','list','--porcelain','-z')
  const registered=entries.split('\0\0').some(entry=>{
    const [folder,...fields]=entry.split('\0')
    return folder.startsWith('worktree ')&&!relative(folder.slice(9),path)&&fields.includes('branch refs/heads/'+branch)
  })
  if(!registered)throw Error('Git 未登记此工作区，请人工核对')
  await git(path,'merge-base','--is-ancestor',base,'HEAD').catch(()=>{
    throw Error('工作区已偏离起始提交，请人工核对')
  })
  return {path,branch,base}
}

async function open({repo,root,projectId,threadId},create){
  const dir=join(root,projectId), path=join(dir,String(threadId))
  const branch='threads/'+projectId+'/'+threadId
  const parent=await stat(dir)
  if(parent&&!parent.isDirectory())throw Error('工作区父目录异常')
  const record=path+'.json'
  const [entry,owner]=await Promise.all([stat(path),stat(record)])
  if(!entry&&!owner&&!create)return null
  if((entry&&!entry.isDirectory())||(owner&&!owner.isFile()))throw Error('工作区路径异常')
  const info=await git(repo,'rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir','--verify','HEAD^{commit}')
    .catch(()=>{throw Error('请绑定已有提交的 Git 仓库')})
  const [top,gitDir,head]=info.split(/\r?\n/)
  if(await realpath(top)!==repo||!commit.test(head))throw Error('需要 Git 仓库根目录')
  const common=await realpath(gitDir)
  if(owner||entry){
    if(!owner||!entry)throw Error('工作区已移动或路径被占用，不会覆盖现有文件')
    const saved=JSON.parse(await readFile(record,'utf8'))
    if(saved.repo!==repo||saved.branch!==branch)throw Error('此线程已绑定其他仓库或分支，请核对或新建线程')
    return verify({repo,path,branch,base:saved.base,common})
  }
  await mkdir(dir,{recursive:true,mode:0o700})
  // Never reset an existing branch, adopt an unowned checkout, or remove files on failure.
  await git(repo,'worktree','add','--no-track','-b',branch,path,head).catch(()=>{
    throw Error('创建工作区失败，请检查分支 '+branch+'、目标目录和仓库写入权限')
  })
  const result=await verify({repo,path,branch,base:head,common})
  await writeFile(record,JSON.stringify({repo,branch,base:head}),{flag:'wx',mode:0o600})
  return result
}

async function access({repo,root,projectId,threadId},create){
  if(typeof projectId!=='string'||(projectId!=='default'&&!uuid.test(projectId))||
     !Number.isSafeInteger(threadId)||threadId<=0)throw Error('项目或子会话 ID 无效')
  if(![repo,root].every(p=>typeof p==='string'&&isAbsolute(p)&&!/[\r\n\0]/.test(p)))
    throw Error('仓库与工作区需要绝对路径')
  repo=await realpath(repo)
  root=await destination(resolve(root))
  const key=join(root,projectId,String(threadId))
  const rel=relative(repo,key)
  if(!rel||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep)))throw Error('工作区必须在仓库外')
  // Serialize only this thread, including concurrent inspections during creation.
  const previous=pending.get(key)
  const task=(previous||Promise.resolve()).catch(()=>{}).then(()=>open({repo,root,projectId,threadId},create))
  pending.set(key,task)
  try{return await task}
  finally{if(pending.get(key)===task)pending.delete(key)}
}

export const ensureWorktree=options=>access(options,true)
export const inspectWorktree=options=>access(options,false)
