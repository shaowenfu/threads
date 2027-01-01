import {createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {projectPreview} from './project-preview.ts'
import {readId,readText,WorkbenchError} from './workbench-store.ts'
import type {Lead,Input} from './lead-store.ts'

// A grant stores the user's own words and the fingerprints of exactly the
// excerpts they saw. Neither a path nor a document body can be supplied by a
// model. A changed excerpt requires another explicit selection.
export type Background={name:string;note:string;reference:string;sources:string[];origins?:string[];allowAuto?:boolean;allowCli?:boolean}
type Source={key:string;label:string;text:string}
type Scope={id:string;path:string;name:string;owner:string|null;version:number}
export type ProjectInfo={name?:string;note?:string;reference?:string;sources:{label:string;text:string}[];stale:number}
export type Prepared={scope:Scope;grant:Background}

const fingerprint=(fields:unknown)=>createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const conflict=(message='项目或背景资料已变化，请重新预览后再确认。'):never=>{throw new WorkbenchError(409,message)}
const invalid=():never=>{throw new WorkbenchError(400,'请检查项目背景、出处和勾选的资料。')}
const limit=5400
const badText=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u

export function readBackground(value:unknown):Background {
  if(!value || typeof value!=='object' || Array.isArray(value)) return invalid()
  const {name,note,reference,sources,allowAuto,allowCli}=value as Input
  if(typeof name!=='string' || typeof note!=='string' || typeof reference!=='string' ||
      (allowCli!==undefined && (typeof allowCli!=='boolean' || allowCli && !allowAuto)) ||
      (allowAuto!==undefined && typeof allowAuto!=='boolean') || badText.test(name+note+reference) || !Array.isArray(sources) || sources.length>16 ||
      sources.some(key=>typeof key!=='string'||!/^[a-f0-9]{64}$/u.test(key)) || new Set(sources).size!==sources.length) return invalid()
  const result={name:readText(name,'项目名',200,true),note:readText(note,'项目说明',1200,true),
    reference:readText(reference,'说明出处',240,true),sources,...(allowAuto===true?{allowAuto:true}:{}),...(allowCli===true?{allowCli:true}:{})}
  if(result.reference && !result.note) throw new WorkbenchError(400,'请提供出处对应的项目说明或摘录。')
  return result
}

export const hasMaterial=(b?:Background)=>!!(b?.note || b?.sources.length)
export const autoText=(lead:Lead)=>(lead.policy==='auto'||lead.policy==='cli') && (!hasMaterial(lead.background) || lead.background?.allowAuto===true)
// Legacy allowAuto grants cover text only. Workspace and read-only research
// need the additional, revocable opt-in on the selected project excerpts.
export const autoCli=(lead:Lead)=>lead.policy==='cli' && (!hasMaterial(lead.background) ||
  (lead.background?.allowAuto===true && lead.background.allowCli===true))
export const hasBackground=(b?:Background)=>!!(b?.name || hasMaterial(b))

function select(scope:Scope,grant:Background,sources:Source[]):ProjectInfo {
  const chosen=new Map(sources.map(s=>[s.key,s]))
  const matches=grant.sources.flatMap(key=>{
    const s=chosen.get(key)
    return s?[{label:s.label,text:s.text}]:[]
  })
  const name=grant.name===scope.name?grant.name:''
  return {...(name?{name}:{}),...(grant.note?{note:grant.note}:{}),...(grant.reference?{reference:grant.reference}:{}),
    sources:matches,stale:grant.sources.length-matches.length+Number(!!grant.name && !name)}
}

export function projectBackgrounds(db:DatabaseSync) {
  const project=db.prepare(`SELECT p.id,p.path,p.name,c.session_id AS owner,coalesce(l.version,0) AS version
    FROM projects p LEFT JOIN coordinators c ON c.project_id=p.id
    LEFT JOIN lead_settings l ON l.project_id=p.id AND l.owner=c.session_id WHERE p.id=?`)
  const shared=db.prepare(`SELECT name,version,substr(text,1,501) AS text FROM shared_context
    WHERE project_id=? AND coordinator_id=? AND id IN (SELECT max(id) FROM shared_context
      WHERE project_id=? AND coordinator_id=? GROUP BY name) ORDER BY id DESC LIMIT 16`)
  const current=(id:string)=>{
    const row=project.get(id)
    if(!row) throw new WorkbenchError(404,'找不到项目。')
    return row as Scope
  }
  function expected(p:Input) {
    const scope=current(readId(p.projectId,'项目编号'))
    if(scope.version!==p.version || (p.type!=='saveBackground' && scope.owner!==p.expectedOwner)) return conflict()
    return scope
  }
  function ensure(scope:Scope) {
    const after=current(scope.id)
    if(after.owner!==scope.owner || after.version!==scope.version || after.path!==scope.path || after.name!==scope.name) return conflict()
  }
  async function load(scope:Scope,only?:ReadonlySet<string>) {
    const {id,path,owner}=scope
    const disk=path && !(only?.size===1 && only.has('shared'))?await projectPreview(path,only).catch(()=>({sources:[],skipped:['暂时无法读取目录。']}))
      :{sources:[],skipped:['空白项目还没有目录，可直接填写项目说明。']}
    ensure(scope)
    // Existing shared documents are separate grants. Only an explicitly
    // selected, versioned preview may cross into the main conversation.
    const sources:Source[]=[]
    const add=(tag:string,label:string,text:string)=>{
      const key=fingerprint([id,path,tag,label,text])
      sources.push({key,label,text})
    }
    for(const row of disk.sources) add('file',row.label,row.text)
    if(owner && (!only || only.has('shared'))) for(const row of shared.all(id,owner,id,owner)) {
      const text=String(row.text),name=String(row.name)
      if(badText.test(name+text)) continue
      const excerpt=text.length>500?text.slice(0,500).toWellFormed()+'…':text
      add('document:'+owner,'共享资料「'+name+'」 v'+row.version+(text.length>500?'（节选）':''),excerpt)
    }
    return {sources,skipped:disk.skipped,limit}
  }
  return {
    async preview(p:Input) {
      readId(p.requestId,'请求编号')
      return load(expected(p))
    },
    async prepare(p:Input):Promise<Prepared> {
      const scope=expected(p)
      const grant=readBackground(p.background)
      const {sources}=grant.sources.length?await load(scope):{sources:[]}
      const selected=select(scope,grant,sources)
      if(selected.stale) return conflict()
      if(JSON.stringify(selected).length>limit) throw new WorkbenchError(400,'背景较长，请减少勾选的摘录或缩短项目说明。')
      if(grant.sources.length) grant.origins=[...new Set(selected.sources.map(s=>
        s.label.startsWith('共享资料「')?'shared':s.label.replace(/:\d+(?:-\d+)?$/u,'')))]
      return {scope,grant}
    },
    verified(prepared:Prepared|undefined,projectId:string) {
      if(!prepared || prepared.scope.id!==projectId) return invalid()
      ensure(prepared.scope)
      return prepared.grant
    },
    async resolve(lead:Lead):Promise<ProjectInfo> {
      const scope=current(lead.projectId)
      if(scope.owner!==lead.owner || scope.version!==lead.version) return conflict()
      const grant=lead.background
      if(!grant) return {sources:[],stale:0}
      const available=grant.sources.length?(await load(scope,new Set(grant.origins))).sources:[]
      return select(scope,grant,available)
    },
  }
}
