import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {open,opendir,type FileHandle} from 'node:fs/promises'
import {isAbsolute,resolve} from 'node:path'

export type ProjectPreview={sources:{id:string;label:string;text:string}[];skipped:string[]}

const documents=['README.md','AGENTS.md','CLAUDE.md','docs/architecture.md','README.zh-CN.md']
const manifests=['package.json','tsconfig.json','pyproject.toml','Cargo.toml','go.mod','pom.xml']
const directoryMarkers=['src','tests']
const rulesPath='.claude/rules'
const fileBytes=64*1024
const sourceChars=880
const totalChars=5200
const sourceCount=30
const scannedLines=100
const ruleCount=6
const ruleEntries=64

// Linux O_PATH pins an inode without opening it for I/O. In particular, an
// attacker replacing a file with a FIFO or a device cannot trigger reads.
const pathOnly=0o10000000 | constants.O_NOFOLLOW
const directoryFlags=constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const fdPath=(file:FileHandle)=>`/proc/self/fd/${file.fd}`
const childPath=(file:FileHandle,name:string)=>`${fdPath(file)}/${name}`
const missing=(error:unknown)=>(error as NodeJS.ErrnoException)?.code==='ENOENT'
class Omit extends Error {}

async function withDirectory<T>(base:FileHandle,parts:string[],action:(dir:FileHandle)=>Promise<T>):Promise<T> {
  let dir=base
  try {
    for(const part of parts) {
      const child=await open(childPath(dir,part),directoryFlags)
      const previous=dir
      dir=child
      if(previous!==base) await previous.close()
    }
    return await action(dir)
  } finally {if(dir!==base) await dir.close()}
}

async function withEntry<T>(base:FileHandle,path:string,action:(file:FileHandle)=>Promise<T>) {
  const parts=path.split('/')
  const name=parts.pop()!
  return withDirectory(base,parts,async dir=>{
    const file=await open(childPath(dir,name),pathOnly)
    try {return await action(file)} finally {await file.close()}
  })
}

async function readSmall(base:FileHandle,path:string,limit=fileBytes) {
  return withEntry(base,path,async pinned=>{
    const initial=await pinned.stat({bigint:true})
    if(!initial.isFile() || initial.nlink!==1n) throw new Omit('来源不是普通的独占链接文件。')
    if(initial.size>BigInt(limit)) throw new Omit('文件超过本地预览大小上限。')
    // Reopen only the inode we checked. Keep the O_PATH descriptor alive
    // through the read so replacement paths cannot redirect this operation.
    const input=await open(fdPath(pinned),constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const data=Buffer.alloc(Number(initial.size)+1)
      let length=0
      while(length<data.length) {
        const {bytesRead}=await input.read(data,length,data.length-length,length)
        if(!bytesRead) break
        length+=bytesRead
      }
      const final=await input.stat({bigint:true})
      if(length!==Number(initial.size) || final.size!==initial.size || final.ino!==initial.ino || final.dev!==initial.dev ||
        final.nlink!==1n || final.mtimeNs!==initial.mtimeNs || final.ctimeNs!==initial.ctimeNs) {
        throw new Omit('文件在预览期间发生变化。')
      }
      let text:string
      try {text=new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(0,length)).replace(/\r\n/g,'\n')}
      catch {throw new Omit('文件不是有效的 UTF-8 文本。')}
      if(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)) throw new Omit('文件含二进制或不可见控制字符。')
      return text
    } finally {await input.close()}
  })
}

const invisible=/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
const secrets=/(?:\b(?:sk[-_]|pk_live_|rk_live_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA|npm_|hf_)[A-Za-z0-9_-]{10,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\b(?:Bearer|Basic)\s+[A-Za-z0-9_+/=.:-]{8,}|[a-z][a-z0-9+.-]*:\/\/[^\s\/@:]+:[^\s\/@]+@)/iu
const credentialField=/(?:^|[^\w])(?:[\w.-]*[_-])?(?:api[ _-]?key|access[ _-]?(?:key|token)|refresh[ _-]?token|password|passwd|passphrase|secret(?:[ _-]?key)?|session[ _-]?(?:id|token|key)|token|cookie|authorization|credentials?|client[ _-]?secret|private[ _-]?key|signing[ _-]?key|密码|口令|密钥|令牌|凭据)["'`*]*\s*(?::|=|：)/iu
const localPath=/(?:\bfile:\/|(?:^|[\s`"'[(<=>])(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/[^\s`"'<>()[\]]))/u
const privateKey=/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/u
const privateKeyEnd=/-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/u

function documentExcerpts(text:string,limit:number) {
  const lines=text.split('\n')
  const excerpts:{first:number;last:number;text:string}[]=[]
  let used=0,sensitive=false,truncated=lines.length>scannedLines
  let block:string[]=[],first=0,last=0,blockChars=0
  let fence:string|undefined, comment=false, keyBlock=false,frontMatter=lines[0]?.trim()==='---',valueFollows=false
  function flush() {
    if(last) {
      const excerpt=block.slice(0,last-first+1).join('\n')
      excerpts.push({first,last,text:excerpt})
      used+=excerpt.length
    }
    block=[];first=last=blockChars=0
  }
  for(const [index,line] of lines.slice(0,scannedLines).entries()) {
    const raw=line.trim()
    if(frontMatter) {
      if(index && (raw==='---'||raw==='...')) frontMatter=false
      continue
    }
    if(keyBlock || privateKey.test(line)) {
      flush();sensitive=true
      keyBlock=!privateKeyEnd.test(line)
      continue
    }
    const marker=/^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1]
    if(fence || marker) {
      flush()
      if(!fence) fence=marker
      else if(marker?.[0]===fence[0] && marker.length>=fence.length && raw===marker) fence=undefined
      continue
    }
    const commentOpen=line.lastIndexOf('<!--'),commentClose=line.lastIndexOf('-->')
    if(comment || commentOpen>=0) {
      flush()
      comment=commentOpen>commentClose || comment && commentClose<0
      continue
    }
    const field=credentialField.test(line)
    const continuation:boolean=valueFollows && raw.length>0
    if(invisible.test(line) || secrets.test(line) || field || continuation || localPath.test(line) || /%(?:2f|5c)/iu.test(line)) {
      flush();sensitive=true
      valueFollows=continuation || field && /[:=：]\s*(?:[|>]\s*)?$/u.test(raw)
      continue
    }
    valueFollows=false
    const navigation=raw.startsWith('![') || raw.startsWith('[![') ||
      (raw.startsWith('[') && !raw.replace(/\[[^\]]+\]\([^)]*\)/gu,'').replace(/[\s|·]/gu,''))
    if(navigation || /^ {4}|^\s*<\/?(?:div|script|style|iframe|img)\b/u.test(line)) {flush();continue}
    if(line.length>limit) {flush();truncated=true;continue}
    if(!raw && !block.length) continue
    const addition=line.length+Number(block.length>0)
    if(used+blockChars+addition>limit) {truncated=true;break}
    if(!block.length) first=index+1
    block.push(line)
    blockChars+=addition
    if(raw) last=index+1
  }
  flush()
  return {excerpts,sensitive,truncated}
}

function pathName(name:string) {
  return /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,48}\.md$/u.test(name) && !secrets.test(name) && !invisible.test(name)
}

async function ruleNames(root:FileHandle) {
  return withDirectory(root,rulesPath.split('/'),async dir=>{
    const reader=await opendir(fdPath(dir),{bufferSize:16})
    const names:string[]=[]
    let seen=0,omitted=false
    for await (const entry of reader) {
      if(++seen>ruleEntries) throw new Omit('规则目录条目过多，已跳过。')
      if(pathName(entry.name)) names.push(entry.name)
      else if(entry.name.endsWith('.md')) omitted=true
    }
    return {paths:names.sort().slice(0,ruleCount).map(name=>rulesPath+'/'+name),omitted:omitted||names.length>ruleCount}
  })
}

function commitHash(value:string) {
  return /^(?:[a-f\d]{40}|[a-f\d]{64})$/u.test(value)?value.slice(0,12):undefined
}

async function shortHead(root:FileHandle) {
  const head=(await readSmall(root,'.git/HEAD',256)).trim()
  const detached=commitHash(head)
  if(detached) return detached
  const ref=/^ref: (refs\/heads\/[A-Za-z0-9._/-]{1,180})$/u.exec(head)?.[1]
  if(!ref || !ref.split('/').every(part=>/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(part))) return
  return commitHash((await readSmall(root,'.git/'+ref,128)).trim())
}

export async function projectPreview(root:string,only?:ReadonlySet<string>):Promise<ProjectPreview> {
  const wanted=(name:string)=>!only || only.has(name)
  const sources:ProjectPreview['sources']=[],skipped:string[]=[]
  const result={sources,skipped}
  if(process.platform!=='linux' || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) {
    skipped.push('项目目录 · 当前系统无法安全预览本地文件。')
    return result
  }
  if(typeof root!=='string' || !isAbsolute(root) || root.includes('\0')) {
    skipped.push('项目目录 · 需要有效的绝对目录。')
    return result
  }
  let total=0
  function add(label:string,text:string) {
    if(!text || total+text.length>totalChars || sources.length>=sourceCount) return
    const id=createHash('sha256').update(JSON.stringify([label,text])).digest('hex')
    sources.push({id,label,text})
    total+=text.length
  }
  async function trySource<T>(label:string,action:()=>Promise<T>) {
    try {return await action()} catch(error) {
      if(!missing(error)) skipped.push(`${label} · ${error instanceof Omit?error.message:'来源无法安全读取。'}`)
    }
  }
  async function addDocument(dir:FileHandle,path:string,limit:number) {
    if(sources.length>=sourceCount || total>=totalChars) return
    const text=await trySource(path,()=>readSmall(dir,path))
    if(!text) return
    // Always build each excerpt with the same per-file budget. A full
    // preview may omit a block but must not shorten it differently from
    // the per-turn check of just the approved sources.
    const {excerpts,sensitive,truncated}=documentExcerpts(text,limit)
    const before=sources.length
    for(const {first,last,text:excerpt} of excerpts) add(`${path}:${first}${last===first?'':'-'+last}`,excerpt)
    if(sensitive) skipped.push(`${path} · 已略过可能敏感或不可显示的行。`)
    if(truncated || sources.length-before<excerpts.length) skipped.push(`${path} · 已略过超出预览预算的内容。`)
  }
  try {
    const slash=await open('/',directoryFlags)
    try {
      await withDirectory(slash,resolve(root).split('/').filter(Boolean),async dir=>{
        for(const path of documents) if(wanted(path)) await addDocument(dir,path,sourceChars)
        for(const path of manifests) if(wanted(path)) await trySource(path,()=>withEntry(dir,path,async file=>{
          const stat=await file.stat()
          if(!stat.isFile() || stat.nlink!==1) throw new Omit('来源不是普通的独占链接文件。')
          add(path,`存在项目文件 ${path}。`)
        }))
        for(const path of directoryMarkers) if(wanted(path+'/')) await trySource(path,()=>withDirectory(dir,[path],async()=>{
          add(path+'/',`存在项目目录 ${path}/。`)
        }))
        const commit=wanted('.git/HEAD') && await trySource('.git/HEAD',()=>shortHead(dir))
        if(commit) add('.git/HEAD',`当前提交 ${commit}。`)
        if(only && ![...only].some(path=>path.startsWith(rulesPath+'/'))) return
        const rules=await trySource(rulesPath,()=>ruleNames(dir))
        if(rules?.omitted) skipped.push(`${rulesPath} · 已略过部分规则文件。`)
        for(const path of rules?.paths??[]) if(wanted(path)) await addDocument(dir,path,520)
      })
    } finally {await slash.close()}
  } catch {skipped.push('项目目录 · 无法安全打开。')}
  return result
}
