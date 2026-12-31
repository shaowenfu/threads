import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {dirname,isAbsolute,join,relative,sep} from 'node:path'
import {promisify} from 'node:util'
import {replay} from './delivery-sandbox.ts'

type Baseline = {root:string;base:string}
export type DeliveryMember = {
  threadId:string;taskId:string;version:number;messageId:string
  role:'code'|'test';paths:string[];text:string
}
type Batch = Baseline & {home:string;members:DeliveryMember[]}
type File = {path:string;content:string}
type Source = {path:string;content:string|null}
const execute=promisify(execFile)
const limit=64*1024
const sha=(input:unknown)=>createHash('sha256').update(JSON.stringify(input)).digest('hex')

function checkPaths(paths:string[],max:number) {
  if (!Array.isArray(paths) || !paths.length || paths.length>max) throw new Error('请指定交付文件范围。')
  const seen=new Set<string>()
  for (const path of paths) {
    if (typeof path!=='string' || path.length>200 || path.split('/').length>12 || !path.endsWith('.mjs') ||
      !path.split('/').every(part=>/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part) &&
        !part.endsWith('.') && part.toLowerCase()!=='node_modules')) throw new Error('仅支持相对路径的 .mjs 文件。')
    const key=path.toLowerCase()
    if (seen.has(key) || [...seen].some(p=>key.startsWith(p+'/') || p.startsWith(key+'/'))) {
      throw new Error('同批交付文件范围有冲突。')
    }
    seen.add(key)
  }
}

function checkText(text:unknown):asserts text is string {
  if (typeof text!=='string' || !text.isWellFormed() || Buffer.byteLength(text)>limit ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)) {
    throw new Error('交付仅支持不超过 64 KiB 的 UTF-8 文本。')
  }
}

// Read Git objects, never the working tree, index, checkout filters or remotes.
async function git(root:string,...args:string[]) {
  try {
    const {stdout}=await execute('/usr/bin/git',['--no-replace-objects','--literal-pathspecs',...args],{
      cwd:root,encoding:'buffer',timeout:5000,maxBuffer:limit,killSignal:'SIGKILL',
      env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
        GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0'}
    })
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(stdout)
  } catch { throw new Error('无法读取指定 Git 提交或文件，请检查基线和文件大小。') }
}

export async function prepareDelivery({root,base,paths}:Baseline & {paths:string[]}) {
  checkPaths(paths,64)
  if (!isAbsolute(root) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) ||
    await git(root,'rev-parse','--show-toplevel')!==await realpath(root)+'\n' ||
    await git(root,'cat-file','-t',base)!=='commit\n' ||
    await git(root,'rev-parse','--verify',base)!==base+'\n') throw new Error('请指定 Git 项目根目录和完整基线提交编号。')

  // Include parent entries to distinguish missing paths from symlinks and submodules.
  const levels:Set<string>[]=[]
  for (const path of paths) {
    const parts=path.split('/')
    parts.forEach((_,i)=>(levels[i]??=new Set()).add(parts.slice(0,i+1).join('/')))
  }
  let tree=''
  for (const entries of levels) tree+=await git(root,'ls-tree','-z',base,'--',...entries)
  const blobs=new Map<string,string>()
  for (const item of tree.split('\0').filter(Boolean)) {
    const [meta,path]=item.split('\t')
    const [mode,type,oid]=meta.split(' ')
    if (!paths.includes(path) && type==='tree') continue
    if (!paths.includes(path) || !['100644','100755'].includes(mode) || type!=='blob') {
      throw new Error('基线路径必须是普通文件，不能穿过符号链接或子模块。')
    }
    blobs.set(path,oid)
  }
  const files:Source[]=[]
  let total=0
  for (const path of paths) {
    const oid=blobs.get(path)
    const content=oid ? await git(root,'cat-file','blob',oid) : null
    if (content!==null) {
      checkText(content)
      if ((total+=Buffer.byteLength(content))>8*limit) throw new Error('基线文件总量超过 512 KiB。')
    }
    files.push({path,content})
  }
  return {base,files}
}

function memberFiles(member:DeliveryMember) {
  const {paths,text,role}=member
  checkPaths(paths,8)
  if (!['test','code'].includes(role) || (role==='test' && paths.length!==1) ||
    paths.some(path=>path.endsWith('.test.mjs')!==(role==='test'))) throw new Error('请区分实现文件和独立的 *.test.mjs 测试。')
  if (typeof text!=='string' || text.length>100000) throw new Error('交付原文无效。')
  const body=text.trim()
  const json=body.match(/^```(?:json)?\s*\n([\s\S]+?)\n```$/iu)?.[1] ?? body
  let data
  try { data=JSON.parse(json) } catch { throw new Error('成员须以 JSON 返回指定文件。') }
  if (!Array.isArray(data?.files) || Object.keys(data).length!==1 || data.files.length!==paths.length) {
    throw new Error('交付必须恰好包含指定文件。')
  }
  const files=new Map<string,string>()
  for (const file of data.files) {
    if (!file || Object.keys(file).length!==2 || !paths.includes(file.path) || files.has(file.path)) {
      throw new Error('成员返回了重复或越界的文件。')
    }
    checkText(file.content)
    files.set(file.path,file.content)
  }
  return paths.map(path=>({path,content:files.get(path)!}))
}

async function writeCopy(directory:string,files:Source[]) {
  await mkdir(directory,{mode:0o700})
  for (const {path,content} of files) {
    if (content===null) continue
    const file=join(directory,path)
    await mkdir(dirname(file),{recursive:true,mode:0o700})
    await writeFile(file,content,{mode:0o600,flag:'wx'})
  }
}

// Identity, current task ownership and the path grant come from the Coordinator.
// The reply can only supply file content. Snapshots are never reused as inputs.
async function collect({root,home,base,members}:Batch) {
  if (!Array.isArray(members) || !members.length || members.length>8 || !members.some(m=>m.role==='code')) {
    throw new Error('每批应有 1 到 8 名成员，至少一人交付实现。')
  }
  for (const key of ['taskId','threadId','messageId'] as const) {
    const ids=members.map(m=>m[key])
    if (ids.some(id=>typeof id!=='string' || !id.trim() || id.length>256) || new Set(ids).size!==ids.length) {
      throw new Error('请使用不同成员、任务和派发编号。')
    }
  }
  const deliveries=members.map(m=>{
    if (!Number.isSafeInteger(m.version) || m.version<1) throw new Error('任务版本无效。')
    const {threadId,taskId,version,messageId,role,paths}=m
    const files=memberFiles(m)
    return {files,ref:{threadId,taskId,version,messageId,role,paths,digest:sha(files)}}
  })
  const files:File[]=deliveries.flatMap(d=>d.files)
  if (files.reduce((n,f)=>n+Buffer.byteLength(f.content),0)>8*limit) throw new Error('交付总量超过 512 KiB。')
  const baseline=await prepareDelivery({root,base,paths:files.map(f=>f.path)})
  const previous=new Map(baseline.files.map(f=>[f.path,f.content]))
  if (deliveries.some(d=>d.ref.role==='code' && d.files.every(f=>f.content===previous.get(f.path)))) {
    throw new Error('实现成员未提供实际改动。')
  }
  const rel=relative(await realpath(root),await realpath(home))
  if (!isAbsolute(home) || !(rel==='..' || rel.startsWith('..'+sep))) throw new Error('交付副本必须位于项目外的私有目录。')
  const digest=sha({base,members:deliveries.map(d=>d.ref)})
  const folder=await mkdtemp(join(home,'delivery-'))
  try {
    const directory=join(folder,'candidate')
    await writeCopy(directory,files)
    const refs=[]
    for (const [i,{ref}] of deliveries.entries()) {
      const copy=join(folder,'member-'+(i+1))
      await writeCopy(copy,files.map(f=>ref.paths.includes(f.path)?f:{path:f.path,content:previous.get(f.path)!}))
      refs.push({...ref,directory:copy})
    }
    return {folder,receipt:{base,digest,directory,members:refs},baseline,files}
  } catch (error) {
    await rm(folder,{recursive:true,force:true})
    throw error
  }
}

async function save<T>(folder:string,evidence:T) {
  await writeFile(join(folder,'evidence.json'),JSON.stringify(evidence,null,2),{mode:0o600,flag:'wx'})
  return evidence
}

export async function assembleDelivery(input:Batch) {
  const {folder,receipt}=await collect(input)
  return save(folder,receipt)
}

export async function verifyDelivery(input:Batch) {
  const tests=input.members.filter(m=>m.role==='test')
  if (tests.length!==1) throw new Error('验证需要一名独立测试成员。')
  const {folder,receipt,files,baseline}=await collect(input)
  const reviewer=receipt.members.find(m=>m.role==='test')!
  const entry=reviewer.paths[0]
  const old=baseline.files.map(f=>f.path===entry?files.find(item=>item.path===entry)!:f)
  const before=old.some(f=>f.content===null)
    ? {status:'error' as const,detail:'基线缺少实现文件，无法复现。'}
    : await replay(old as File[],entry)
  const after=await replay(files,entry)
  return save(folder,{...receipt,testDigest:reviewer.digest,before,after,
    passed:before.status==='fail' && after.status==='pass'})
}
