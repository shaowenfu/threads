import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {cp,lstat,mkdir,mkdtemp,open,readlink,readdir,realpath,rename,rm,symlink,writeFile} from 'node:fs/promises'
import {dirname,isAbsolute,join,normalize,relative,resolve} from 'node:path'
import {researchCitations} from './research-citations.ts'
import {missingNpm,runWorkspaceTest,type WorkspaceTest} from './task-workspace-test.ts'

export type TaskWorkspace = {path:string;base:string;root:string;seal:string;research?:true}
export type WorkspaceOptions = {research?:true;researchBase?:string;acceptanceScript?:string;projectTest?:'node'|'npm'}
export type WorkspaceChanges = {base:string;paths:string[];diff:string;digest:string;patchPath:string}
export type WorkspaceVerification = WorkspaceChanges & {
  status:'passed'|'failed'|'unverified';passed:boolean;reason?:string
  citations?:ReturnType<typeof researchCitations>
  baseline?:WorkspaceTest;candidate?:WorkspaceTest
  project?:{baseline:WorkspaceTest;candidate:WorkspaceTest}
}
type Pin = {research?:true;root:string;base:string;baseline:string;modules:string;acceptance?:string;projectTest?:WorkspaceOptions['projectTest']}
type File = {contents:Buffer;executable:boolean}
type Snapshot = Map<string,File>

const fileLimit=32*1024*1024
const treeLimit=256*1024*1024
const digest=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex')
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
const nofollow=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK
const dependencyNames=new Set(['node_modules','bower_components','vendor','__pycache__'])
const gitEnv={PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0'}

function gitResult(cwd:string,args:string[],input?:Buffer,maxBuffer=treeLimit,exits=[0]) {
  return new Promise<{code:number;stdout:Buffer}>((accept,reject)=>{
    const child=execFile('/usr/bin/git',['--no-replace-objects','--literal-pathspecs',...args],{
      cwd,env:gitEnv,timeout:30_000,killSignal:'SIGKILL',encoding:'buffer',maxBuffer
    },(error,stdout)=>{
      if (!error) accept({code:0,stdout})
      else if (typeof error.code==='number' && exits.includes(error.code)) accept({code:error.code,stdout})
      else reject(new Error(`无法读取 Git ${args[0]}，请检查项目根目录、基线和文件大小。`))
    })
    child.stdin?.on('error',()=>{}).end(input)
  })
}

async function git(...args:Parameters<typeof gitResult>) {
  return (await gitResult(...args)).stdout
}

function exists(path:string) {
  return lstat(path).catch(error=>{
    if (error.code==='ENOENT') return undefined
    throw error
  })
}

function safePath(path:string) {
  if (path.length>4096 || !path.split('/').every(part=>part && part!=='.' && part!=='..' &&
    !/[\\\x00-\x1f\x7f]/u.test(part))) throw new Error('项目含有不安全的相对路径。')
}

function hiddenOrPrivate(name:string) {
  return name.startsWith('.') || /\.(?:pem|key|p12|pfx|jks|kdbx)$/iu.test(name) ||
    /^(?:id_(?:rsa|ecdsa|ed25519)|(?:api[-_]?keys?|client[-_]?secrets?|service[-_]?accounts?|credentials?|secrets?|tokens?)(?:\.(?:json|ya?ml|txt|toml|env|ini))?)$/iu.test(name)
}

const excluded=(path:string)=>path.split('/').some(name=>hiddenOrPrivate(name) || dependencyNames.has(name.toLowerCase()))
const within=(root:string,path:string)=>path===root || (relative(root,path)!=='..' && !relative(root,path).startsWith('../'))

async function readRegular(path:string,max=fileLimit):Promise<File> {
  const handle=await open(path,nofollow)
  try {
    const start=await handle.stat()
    if (!start.isFile() || start.nlink!==1 || start.size>max) throw new Error('工作副本只允许大小受限的普通文件。')
    const contents=Buffer.alloc(start.size+1)
    let offset=0
    while (offset<contents.length) {
      const {bytesRead}=await handle.read(contents,offset,contents.length-offset,offset)
      if (!bytesRead) break
      offset+=bytesRead
    }
    const end=await handle.stat()
    if (offset!==start.size || end.mtimeMs!==start.mtimeMs || end.ctimeMs!==start.ctimeMs || end.nlink!==1) {
      throw new Error('工作副本正在变化，请在成员完成后重新检查。')
    }
    return {contents:contents.subarray(0,offset),executable:Boolean(start.mode&0o111)}
  } finally { await handle.close() }
}

// Hold an open directory descriptor at each level so a concurrent rename or
// symlink cannot race the path checks and make a scan read outside its tree.
async function scan(path:string,visit:(entry:string,path:string,stats:Awaited<ReturnType<typeof lstat>>)=>Promise<boolean>,prefix='') {
  const directory=await open(path,nofollow|constants.O_DIRECTORY)
  try {
    const anchor=`/proc/self/fd/${directory.fd}`
    for (const name of (await readdir(anchor)).sort()) {
      const entry=prefix+name
      safePath(entry)
      const file=join(anchor,name)
      const stats=await lstat(file)
      if (await visit(entry,file,stats)) await scan(file,visit,entry+'/')
    }
  } finally { await directory.close() }
}

async function snapshot(path:string,strict=false) {
  const directories=new Set<string>()
  const files:Snapshot=new Map()
  let total=0
  await scan(path,async (entry,file,stats)=>{
    if (excluded(entry)) {
      if(strict) throw new Error('只读副本出现额外文件。')
      return false
    }
    if (stats.isDirectory()) {
      if(strict) {
        if(directories.size>=20_000) throw new Error('只读副本的目录过多。')
        directories.add(entry)
      }
      return true
    }
    if (!stats.isFile()) throw new Error(`工作副本包含链接或特殊文件：${entry}`)
    const value=await readRegular(file)
    total+=value.contents.length
    if (total>treeLimit || files.size>=20_000) throw new Error('工作副本超过大小限制。')
    if(strict) {
      for(let dir=dirname(entry);dir!=='.' && directories.delete(dir);dir=dirname(dir)) {}
    }
    files.set(entry,value)
    return false
  })
  if(directories.size) throw new Error('只读副本出现额外目录。')
  return files
}

export async function researchHead(root:string) {
  if(!isAbsolute(root)) throw new Error('请指定 Git 项目根目录。')
  const repo=await realpath(root)
  const top=(await git(repo,['rev-parse','--show-toplevel'])).toString().replace(/\n$/u,'')
  const id=(await git(repo,['rev-parse','--verify','HEAD^{commit}'],undefined,1024)).toString().trim()
  if(top!==repo || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(id)) throw new Error('需要 Git 项目根目录和可用提交。')
  return id
}

async function committed(root:string,expected?:string):Promise<{base:string;files:Snapshot}> {
  const emptyProject=()=>({base:'empty',files:new Map<string,File>()})
  const needsCommit=()=>new Error('项目目录已有文件。请初始化 Git 并提交现有文件，或选择空目录。')
  let top:string
  try { top=(await git(root,['rev-parse','--show-toplevel'])).toString().replace(/\n$/u,'') }
  catch (error) {
    if (await exists(join(root,'.git'))) throw error
    if ((await readdir(root)).length) throw needsCommit()
    return emptyProject()
  }
  if (top!==root) throw new Error('请指定 Git 项目根目录。')
  const head=await gitResult(root,['rev-parse','--verify','--quiet','HEAD^{commit}'],undefined,1024,[0,1])
  if (head.code===1) {
    const branch=(await git(root,['symbolic-ref','--quiet','--no-recurse','HEAD'],undefined,4096)).toString().trim()
    const refPath=(await git(root,['rev-parse','--git-path',branch],undefined,4096)).toString().replace(/\n$/u,'')
    const ref=await gitResult(root,['show-ref','--verify','--quiet',branch],undefined,1024,[0,1])
    if (!branch.startsWith('refs/heads/') || ref.code!==1 || await exists(resolve(root,refPath)) ||
      (await git(root,['for-each-ref','--count=1','--format=%(refname)'],undefined,4096)).length) {
      throw new Error('无法解析现有 Git 基线，请检查项目的 HEAD。')
    }
    if ((await readdir(root)).some(name=>name!=='.git') ||
      (await git(root,['-c','core.fsmonitor=false','ls-files','--cached','-z'],undefined,treeLimit)).length) throw needsCommit()
    return emptyProject()
  }
  const base=head.stdout.toString().trim()
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(base)) throw new Error('Git 基线无效。')
  if(expected && expected!==base) throw new Error('Git 提交与批准时不同，未读取新版本。请核对后重新提出调研。')
  const records=utf8.decode(await git(root,['ls-tree','-rlz','--full-tree',base])).split('\0').filter(Boolean)
  let total=0
  const entries=records.flatMap(record=>{
    const tab=record.indexOf('\t')
    const path=record.slice(tab+1)
    safePath(path)
    if (excluded(path)) return []
    const [mode,type,oid,size]=record.slice(0,tab).split(/ +/u)
    if (type!=='blob' || !['100644','100755'].includes(mode)) throw new Error(`Git 基线含符号链接或子模块：${path}`)
    const length=Number(size)
    total+=length
    if (!Number.isSafeInteger(length) || length<0 || length>fileLimit || total>treeLimit) throw new Error('Git 基线超过大小限制。')
    return [{path,oid,length,executable:mode==='100755'}]
  })
  if (entries.length>20_000) throw new Error('Git 基线文件过多。')
  const files:Snapshot=new Map()
  if (!entries.length) return {base,files}
  const blobs=await git(root,['cat-file','--batch'],Buffer.from(entries.map(entry=>entry.oid+'\n').join('')),treeLimit+2*1024*1024)
  let offset=0
  for (const {path,oid,length,executable} of entries) {
    const header=blobs.indexOf(10,offset)
    if (header===-1 || blobs.toString('ascii',offset,header)!==`${oid} blob ${length}` || blobs[header+1+length]!==10) {
      throw new Error('Git 基线对象读取不完整。')
    }
    files.set(path,{contents:blobs.subarray(header+1,header+1+length),executable})
    offset=header+2+length
  }
  return {base,files}
}

async function writeSnapshot(directory:string,files:Snapshot) {
  await mkdir(directory,{mode:0o700})
  for (const [path,{contents,executable}] of files) {
    const file=join(directory,path)
    await mkdir(dirname(file),{recursive:true,mode:0o700})
    await writeFile(file,contents,{mode:executable?0o700:0o600,flag:'wx'})
  }
}

function fingerprint(files:Snapshot) {
  const entries=[...files].map(([path,{contents,executable}])=>[path,executable,digest(contents)])
  return digest(JSON.stringify(entries.sort(([a],[b])=>String(a)<String(b)?-1:String(a)>String(b)?1:0)))
}

async function dependencies(root:string,target:string,baseline:Snapshot) {
  const parents=[...new Set(['',...[...baseline.keys()].filter(path=>path.endsWith('/package.json')).map(dirname)])]
  let total=0
  let count=0
  for (const parent of parents) {
    const local=join(parent,'node_modules')
    const source=join(root,local)
    if (!(await exists(source))?.isDirectory() || await realpath(source)!==source) continue
    const output=join(target,local)
    await mkdir(output,{recursive:true,mode:0o700})
    await scan(source,async (entry,file,stats)=>{
      if (entry.split('/').some(name=>name!=='.bin' && hiddenOrPrivate(name))) return false
      const dest=join(output,entry)
      if (stats.isDirectory()) {
        await mkdir(dest,{mode:0o700})
        return true
      }
      if (stats.isSymbolicLink()) {
        const link=await readlink(file)
        const destination=resolve(dirname(dest),link)
        if (!isAbsolute(link) && within(target,destination) && !relative(target,destination).split('/').some(name=>name!=='.bin' && hiddenOrPrivate(name))) {
          await symlink(normalize(link),dest)
        }
      } else if (stats.isFile() && stats.nlink===1) {
        const value=await readRegular(file)
        total+=value.contents.length
        if (total>treeLimit || ++count>40_000) throw new Error('本地依赖副本超过大小限制。')
        await writeFile(dest,value.contents,{mode:value.executable?0o700:0o600,flag:'wx'})
      }
      return false
    })
  }
}

async function dependencyFingerprint(directory:string) {
  const hash=createHash('sha256')
  let total=0
  let count=0
  await scan(directory,async (entry,file,stats)=>{
    if (stats.isDirectory()) return true
    if (++count>40_000) throw new Error('本地依赖副本超过大小限制。')
    if (stats.isSymbolicLink()) {
      const link=await readlink(file)
      if (isAbsolute(link) || !within(directory,resolve(directory,dirname(entry),link))) throw new Error('本地依赖链接越界。')
      hash.update(JSON.stringify([entry,link]))
    } else {
      const value=await readRegular(file)
      total+=value.contents.length
      if (total>treeLimit) throw new Error('本地依赖副本超过大小限制。')
      hash.update(JSON.stringify([entry,value.executable,digest(value.contents)]))
    }
    return false
  })
  return hash.digest('hex')
}

function workspace(folder:string,pin:Pin):TaskWorkspace {
  return {path:join(folder,'work'),root:pin.root,base:pin.base,seal:digest(JSON.stringify(pin)),...(pin.research?{research:true}:{})}
}

async function loadPin(folder:string):Promise<Pin> {
  return JSON.parse((await readRegular(join(folder,'pin.json'),4096)).contents.toString()) as Pin
}

export async function prepareWorkspace(home:string,root:string,key:string,options:WorkspaceOptions={}):Promise<TaskWorkspace> {
  if (process.platform!=='linux' || !isAbsolute(home) || !isAbsolute(root) || !key || key.length>256 ||
    (options.projectTest!==undefined && !['node','npm'].includes(options.projectTest))) throw new Error('任务工作目录参数无效。')
  if(options.researchBase!==undefined && (!options.research || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(options.researchBase))) throw new Error('调研提交编号无效。')
  if(options.research!==undefined && (options.research!==true || options.acceptanceScript!==undefined || options.projectTest!==undefined)) {
    throw new Error('只读调研不允许运行项目测试或验收脚本。')
  }
  const project=await realpath(root)
  const privateHome=await realpath(home)
  if (!(await lstat(project)).isDirectory() || within(project,privateHome)) throw new Error('任务副本必须在项目外的私有目录。')
  const parent=join(privateHome,'task-workspaces')
  if(within(project,parent) || within(parent,project)) throw new Error('项目与工作副本目录不能重叠。')
  await mkdir(parent,{recursive:true,mode:0o700})
  if (await realpath(parent)!==parent) throw new Error('任务目录不能是符号链接。')
  const folder=join(parent,digest(key))
  let acceptance:Buffer|undefined
  if (options.acceptanceScript!==undefined) {
    if (!isAbsolute(options.acceptanceScript)) throw new Error('请提供 Coordinator 验收脚本的绝对路径。')
    const script=await realpath(options.acceptanceScript)
    if (within(project,script) || within(parent,script)) {
      throw new Error('验收脚本必须由 Coordinator 从任务目录及项目外部提供。')
    }
    acceptance=(await readRegular(script,64*1024)).contents
  }
  const existing=async ()=>{
    if (await realpath(folder)!==folder) throw new Error('任务目录不能是符号链接。')
    const pin=await loadPin(folder)
    if (pin.research!==options.research || options.researchBase && options.researchBase!==pin.base || pin.root!==project || pin.acceptance!==(acceptance && digest(acceptance)) || pin.projectTest!==options.projectTest) {
      throw new Error('该任务键已固定到不同的项目或验收条件。')
    }
    return workspace(folder,pin)
  }
  if (await exists(folder)) return existing()
  const {base,files}=await committed(project,options.researchBase)
  if(options.research && !files.size) throw new Error('只读调研需要已有 Git 提交并包含可读文件。也可以先提供项目背景。')
  const staging=await mkdtemp(join(parent,'prepare-'))
  try {
    if(!options.research) await writeSnapshot(join(staging,'base'),files)
    const modules=join(staging,'modules')
    await mkdir(modules,{mode:0o700})
    if(!options.research) await dependencies(project,modules,files)
    const pin:Pin={root:project,base,baseline:fingerprint(files),modules:await dependencyFingerprint(modules),
      acceptance:acceptance && digest(acceptance),projectTest:options.projectTest,research:options.research}
    await writeSnapshot(join(staging,'work'),files)
    await cp(modules,join(staging,'work'),{recursive:true,verbatimSymlinks:true,force:false})
    if (acceptance) await writeFile(join(staging,'acceptance.mjs'),acceptance,{mode:0o600,flag:'wx'})
    await writeFile(join(staging,'pin.json'),JSON.stringify(pin),{mode:0o600,flag:'wx'})
    try { await rename(staging,folder) }
    catch (error) {
      if (await exists(folder)) return existing()
      throw error
    }
    return workspace(folder,pin)
  } finally { await rm(staging,{recursive:true,force:true}) }
}

async function noOverwrite(root:string,path:string,baseline:Snapshot) {
  const parts=path.split('/')
  for (let i=1;i<=parts.length;i++) {
    const segment=parts.slice(0,i).join('/')
    const stats=await exists(join(root,segment))
    if (!stats) return
    if (baseline.has(segment)) {
      if (!stats.isFile()) throw new Error(`项目路径已经变化：${segment}`)
      return
    }
    if (!stats.isDirectory()) throw new Error(`交付会覆盖未纳入基线的项目路径：${segment}`)
    if (i===parts.length) {
      const contents=new Set([...baseline.keys()].filter(file=>file.startsWith(segment+'/')))
      if (!contents.size) throw new Error(`交付会覆盖未纳入基线的项目路径：${segment}`)
      await scan(join(root,segment),async (entry,_file,child)=>{
        const original=segment+'/'+entry
        if (child.isDirectory() && [...contents].some(file=>file.startsWith(original+'/'))) return true
        if (child.isFile() && contents.has(original)) return false
        throw new Error(`交付会覆盖未纳入基线的项目路径：${original}`)
      })
    }
  }
}

async function checkedPin(task:TaskWorkspace) {
  const folder=dirname(task.path)
  if (task.path!==join(folder,'work') || await realpath(folder)!==folder || await realpath(task.root)!==task.root) {
    throw new Error('任务工作目录无效。')
  }
  const pin=await loadPin(folder)
  if (pin.root!==task.root || pin.base!==task.base || workspace(folder,pin).seal!==task.seal) throw new Error('任务基线已变化。')
  if(pin.research!==task.research) throw new Error('任务权限已变化。')
  return {folder,pin}
}

// Validate the very same copy on resume and on return. Never open a path
// supplied by the model, nor invoke the project to check a citation.
export type ResearchFiles=ReadonlyMap<string,{contents:Buffer}>
export async function checkResearch(task:TaskWorkspace,answer='',capture?:(files:ResearchFiles)=>void) {
  const {pin}=await checkedPin(task)
  if(!pin.research) throw new Error('需要只读调研副本。')
  const current=await snapshot(task.path,true)
  if(fingerprint(current)!==pin.baseline) throw new Error('只读调研副本已变化。')
  capture?.(current)
  return researchCitations(answer,current)
}

async function collect(task:TaskWorkspace) {
  const {folder,pin}=await checkedPin(task)
  if(pin.research) throw new Error('只读调研不能生成补丁或运行测试。')
  const baseline=await snapshot(join(folder,'base'))
  if (fingerprint(baseline)!==pin.baseline) throw new Error('任务基线已变化。')
  const current=await snapshot(task.path)
  const paths=[...new Set([...baseline.keys(),...current.keys()])].sort().filter(path=>{
    const before=baseline.get(path),after=current.get(path)
    return !before || !after || before.executable!==after.executable || !before.contents.equals(after.contents)
  })
  for (const path of paths) await noOverwrite(task.root,path,baseline)
  return {folder,pin,baseline,current,paths}
}

async function savePatch({folder,pin,baseline,current,paths}:Awaited<ReturnType<typeof collect>>):Promise<WorkspaceChanges> {
  const temp=await mkdtemp(join(folder,'diff-'))
  try {
    const repository=join(temp,'repo')
    await git(temp,['init','--quiet','--bare','--template=',repository])
    const trees=[]
    for (const [name,files] of [['before',baseline],['after',current]] as const) {
      const tree=join(temp,name)
      await writeSnapshot(tree,new Map(paths.flatMap(path=>files.has(path)?[[path,files.get(path)!]]:[])))
      await git(tree,[`--git-dir=${repository}`,`--work-tree=${tree}`,'add','--all','--force'])
      trees.push((await git(tree,[`--git-dir=${repository}`,'write-tree'])).toString().trim())
    }
    const patch=await git(temp,[`--git-dir=${repository}`,'diff','--binary','--full-index','--no-ext-diff','--no-textconv','--no-renames',...trees],undefined,64*1024*1024)
    const hash=digest(Buffer.concat([Buffer.from(pin.base+'\0'),patch]))
    const patchPath=join(folder,`${hash}.patch`)
    const pending=join(temp,'patch')
    await writeFile(pending,patch,{mode:0o600,flag:'wx'})
    await rename(pending,patchPath)
    return {base:pin.base,paths,diff:patch.toString(),digest:hash,patchPath}
  } finally { await rm(temp,{recursive:true,force:true}) }
}

export async function inspectWorkspace(task:TaskWorkspace):Promise<WorkspaceChanges> {
  return savePatch(await collect(task))
}

// A failing control does not prove the member introduced a regression. A
// missing test in an empty baseline (exit 0) still permits a candidate retry.
export function projectBlockedOnBoth(result:Pick<WorkspaceVerification,'candidate'|'project'>) {
  const tests=result.project
  return !!(tests && tests.baseline.status==='fail' && tests.baseline.exitCode!==0 &&
    tests.candidate.status==='fail' && (!result.candidate || result.candidate.status==='pass'))
}

export async function verifyWorkspace(task:TaskWorkspace):Promise<WorkspaceVerification> {
  const collected=await collect(task)
  const changes=await savePatch(collected)
  const {folder,pin,baseline,current}=collected
  if (!changes.paths.length || (!pin.acceptance && !pin.projectTest)) {
    return {...changes,status:'unverified',passed:false,reason:!changes.paths.length?'暂无可验证的改动。':'未预先指定验收脚本或项目测试。'}
  }
  const temp=await mkdtemp(join(folder,'verify-'))
  try {
    const modules=join(temp,'modules')
    await cp(join(folder,'modules'),modules,{recursive:true,verbatimSymlinks:true,force:false})
    if (await dependencyFingerprint(modules)!==pin.modules) throw new Error('任务的依赖副本已变化。')
    let acceptance:string|undefined
    if (pin.acceptance) {
      const {contents}=await readRegular(join(folder,'acceptance.mjs'),64*1024)
      if (digest(contents)!==pin.acceptance) throw new Error('Coordinator 固定的验收脚本已变化。')
      acceptance=join(temp,'acceptance.mjs')
      await writeFile(acceptance,contents,{mode:0o600,flag:'wx'})
    }
    const run=async (name:string,files:Snapshot,check:'acceptance'|'node'|'npm')=>{
      const path=join(temp,name)
      await writeSnapshot(path,files)
      await cp(modules,path,{recursive:true,verbatimSymlinks:true,force:false})
      if (check==='acceptance') await writeFile(join(path,'.threads-acceptance.mjs'),'',{mode:0o600,flag:'wx'})
      return runWorkspaceTest(path,check,acceptance)
    }
    const result:WorkspaceVerification={...changes,status:'unverified',passed:false}
    if (acceptance) {
      result.baseline=await run('control',baseline,'acceptance')
      if (result.baseline.status!=='unavailable') result.candidate=await run('candidate',current,'acceptance')
    }
    if (pin.projectTest && result.baseline?.status!=='unavailable') {
      const before=await run('project-control',baseline,pin.projectTest)
      const after=before.status==='unavailable'?before:await run('project-candidate',current,pin.projectTest)
      result.project={baseline:before,candidate:after}
    }
    if ([result.baseline,result.candidate,result.project?.candidate].some(test=>test?.status==='unavailable')) {
      result.reason=result.project?.baseline.detail===missingNpm ? missingNpm : '无法建立可靠的本地验收隔离。'
    } else if ((result.candidate && result.candidate.status!=='pass') || (result.project && result.project.candidate.status!=='pass')) {
      result.status='failed'
      result.reason=projectBlockedOnBoth(result)
        ? '原始版本和工作副本的项目测试均未通过。请先对照两份结果，未自动返工。'
        : result.project?.candidate.status==='fail'?'工作副本的项目测试未通过。':'候选副本的验收测试未通过。'
    } else if (result.baseline?.status==='assertion' && result.candidate?.status==='pass') {
      result.status='passed'
      result.passed=true
    } else {
      result.reason=acceptance?'基线没有产生预期的独立断言失败。':'项目测试通过，缺少独立负对照。'
    }
    return result
  } finally { await rm(temp,{recursive:true,force:true}) }
}
