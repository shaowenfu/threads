import type {DatabaseSync} from 'node:sqlite'
import {claudeAliases,claudeEfforts,claudeModels} from '../../../packages/adapters/src/claude-cli.ts'
import type {AgyEffort} from '../../../packages/adapters/src/agy-cli.ts'
import {cliAgentIds} from '../../../packages/coordinator/src/commands.ts'

export type CliAgent=typeof cliAgentIds[number]
export type ResourceScope={
  projectId:string
  agents:readonly string[]
  allowed:readonly string[]
  probeCodex?:boolean
}
export type ResourceProbe=(request:{projectId:string;agent:'codex-cli'},signal:AbortSignal)=>Promise<unknown>

// Capabilities from App Server contain account-level information. The scope
// and independent discovery grant must be current at the time of each read.
export type CodexFacts={
  models:{model:string;default:boolean;efforts:string[]}[]
  catalogComplete:boolean
  available:boolean|null
  windows:QuotaWindow[]
}
export type QuotaWindow={
  scope:'primary'|'secondary'
  usedPercent:number
  resetsAt?:number
  windowDurationMins?:number
}
type ResourceModel={id:string;kind:'alias'|'preset'|'listed';efforts:string[];isDefault?:true}
type Aggregate={
  model:string|null
  runs:number
  answered:number
  failed:number
  verified:number
}
export type AgentResource={
  agent:CliAgent
  availability:'available'|'unavailable'|'rate_limited'|'unknown'
  models:ResourceModel[]
  modelSource:'adapter'|'app-server'|'unknown'
  catalogComplete?:boolean
  efforts:string[]
  customModel?:true
  quota:{status:'unknown'} | {status:'known';scope:'account';windows:QuotaWindow[];asOf:number}
  observed:Aggregate[]
}
type Observation={asOf:number;facts:CodexFacts}
export type AgentResources=ReturnType<typeof createAgentResources>

const uuid=/^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu
const modelId=/^[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-z0-9][a-z0-9._-]{0,63})?$/iu
const effortId=/^[a-z][a-z0-9_-]{0,19}$/u
const credentialPrefix=/(?:^|\/)(?:sk-|ghp_|github_pat_|xox[baprs]-|AIza)/iu
const agyEfforts:readonly AgyEffort[]=['none','low','medium','high','xhigh','max']
const ttlMs=15_000
const timeoutMs=8_000
const maxCachedProjects=48
const maxProbes=4
const modelLimit=12
const historyLimit=64
const historyModels=6

const record=(value:unknown):Record<string,unknown>|undefined=>
  value!==null && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:undefined
function safeModel(value:unknown):value is string {
  return typeof value==='string' && value.length<=96 && modelId.test(value) &&
    !value.includes('..') && !credentialPrefix.test(value)
}
function effortList(raw:unknown,limit:number) {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.slice(0,16).filter((value):value is string=>typeof value==='string' && effortId.test(value)))].slice(0,limit)
}
export function readCodexResourceModel(raw:unknown,effortLimit=16) {
  const row=record(raw)
  if (!safeModel(row?.model)) return
  return {model:row.model,default:row.default===true,efforts:effortList(row.efforts,effortLimit)}
}
function resetSeconds(value:unknown) {
  if (typeof value!=='number' || !Number.isSafeInteger(value)) return
  if (value>=1_000_000_000 && value<=4_000_000_000) return value
  if (value>=1_000_000_000_000 && value<=4_000_000_000_000) return Math.floor(value/1000)
}

export function readCodexQuotaWindow(scope:QuotaWindow['scope'],raw:unknown):QuotaWindow|undefined {
  const row=record(raw)
  const usedPercent=row?.usedPercent
  if (typeof usedPercent!=='number' || !Number.isFinite(usedPercent) || usedPercent<0 || usedPercent>100) return
  const resetsAt=resetSeconds(row?.resetsAt)
  const duration=row?.windowDurationMins
  return {scope,usedPercent:Math.floor(usedPercent*10)/10,...(resetsAt?{resetsAt}:{}),
    ...(typeof duration==='number' && Number.isSafeInteger(duration) && duration>0 && duration<=525_600
      ?{windowDurationMins:duration}:{})}
}

export function normalizeCodexFacts(raw:unknown):CodexFacts|undefined {
  const source=record(raw)
  if (!source) return
  const models:CodexFacts['models']=[]
  const names=new Set<string>()
  const input=Array.isArray(source.models)?source.models:[]
  let catalogComplete=source.catalogComplete===true
  for(const value of input.slice(0,100)) {
    const model=readCodexResourceModel(value,8)
    if (!model) {
      catalogComplete=false
      continue
    }
    if (names.has(model.model)) continue
    if (models.length>=modelLimit) {
      catalogComplete=false
      break
    }
    names.add(model.model)
    models.push(model)
  }
  if (input.length>100) catalogComplete=false
  const windows:QuotaWindow[]=[]
  for(const scope of ['primary','secondary'] as const) {
    const value=Array.isArray(source.windows)?source.windows.slice(0,8).find(item=>record(item)?.scope===scope):undefined
    const window=readCodexQuotaWindow(scope,value)
    if (window) windows.push(window)
  }
  const available=typeof source.available==='boolean'?source.available:null
  if (!catalogComplete && !models.length && available===null && !windows.length) return
  return {models,catalogComplete,available,windows}
}

function scopeAgents(scope:ResourceScope) {
  if (typeof scope?.projectId!=='string' || !uuid.test(scope.projectId) ||
      !Array.isArray(scope.agents) || !Array.isArray(scope.allowed)) return []
  return cliAgentIds.filter(agent=>scope.agents.includes(agent) && scope.allowed.includes(agent))
}

export function createAgentResources({db,probe,clock=Date.now}:{
  db:DatabaseSync;probe?:ResourceProbe;clock?:()=>number
}) {
  const projectExists=db.prepare('SELECT 1 FROM projects WHERE id=?')
  // Filter the project and selected provider in SQLite before extracting a
  // single model name. Private member chat and peer exchanges are excluded.
  const history=db.prepare(`SELECT delivery,CASE WHEN json_valid(usage) THEN json_extract(usage,'$.model') END AS model,
      CASE WHEN json_valid(verification) THEN json_extract(verification,'$.status')='passed' ELSE 0 END AS verified
    FROM (
      SELECT d.delivery,e.usage,e.verification
      FROM messages m JOIN deliveries d ON d.message_id=m.id LEFT JOIN run_evidence e ON e.message_id=m.id
      WHERE m.project_id=? AND d.provider=? AND d.source IS NULL
        AND d.delivery IN ('answered','failed','unknown','cancelled')
      ORDER BY m.rowid DESC LIMIT ${historyLimit}
    )`)
  const entries=new Map<string,{attemptedAt:number;observed?:Observation;pending?:Promise<void>;stop?:AbortController}>()

  function refresh(scope:ResourceScope):Promise<void> {
    if (!probe || scope?.probeCodex!==true || !scopeAgents(scope).includes('codex-cli')) return Promise.resolve()
    const projectId=scope.projectId.toLowerCase()
    if (!projectExists.get(projectId)) return Promise.resolve()
    const previous=entries.get(projectId)
    if (previous?.pending) return previous.pending
    const now=clock()
    if (previous && now>=previous.attemptedAt && now-previous.attemptedAt<ttlMs) return Promise.resolve()
    if ([...entries.values()].filter(entry=>entry.pending).length>=maxProbes) return Promise.resolve()
    if (!previous && entries.size>=maxCachedProjects) {
      const removable=[...entries].find(([,entry])=>!entry.pending)
      if (!removable) return Promise.resolve()
      entries.delete(removable[0])
    }
    const stops=new AbortController()
    const entry={attemptedAt:now,observed:previous?.observed,pending:undefined as Promise<void>|undefined,stop:stops}
    entries.delete(projectId)
    entries.set(projectId,entry)
    const deadline=new Promise<undefined>(resolve=>{
      stops.signal.addEventListener('abort',()=>resolve(undefined),{once:true})
    })
    const timer=setTimeout(()=>stops.abort(),timeoutMs)
    timer.unref?.()
    const request=Promise.resolve().then(()=>{
      stops.signal.throwIfAborted()
      return probe({projectId,agent:'codex-cli'},stops.signal)
    })
    entry.pending=Promise.race([request,deadline]).then(raw=>{
      if (stops.signal.aborted) return
      const facts=normalizeCodexFacts(raw)
      if (facts) entry.observed={asOf:clock(),facts}
    }).catch(()=>{}).finally(()=>{
      clearTimeout(timer)
      entry.attemptedAt=clock()
      entry.pending=undefined
    })
    return entry.pending
  }

  // Account, connection and quota events invalidate probe data as a unit.
  // Grant revocation may clear only the affected project.
  function invalidate(projectId?:string) {
    if (projectId!==undefined && !uuid.test(projectId)) return
    const selected=projectId?.toLowerCase()
    for(const [key,entry] of entries) {
      if (selected!==undefined && selected!==key) continue
      entries.delete(key)
      entry.stop?.abort()
    }
  }

  function aggregate(projectId:string,agent:CliAgent,models:ResourceModel[]) {
    const known=new Set(models.map(model=>model.id))
    const buckets=new Map<string|null,Aggregate>()
    for(const row of history.all(projectId,agent)) {
      // Custom endpoints can supply arbitrary strings as model metadata.
      // Reveal only names already provided by an authorized catalog or alias.
      const name=typeof row.model==='string' && known.has(row.model) ? row.model : null
      const key=name && (buckets.has(name) || buckets.size<historyModels-1) ? name : null
      const group=buckets.get(key)??{model:key,runs:0,answered:0,failed:0,verified:0}
      group.runs++
      if (row.delivery==='answered') group.answered++
      else group.failed++
      if (row.delivery==='answered' && row.verified===1) group.verified++
      buckets.set(key,group)
    }
    return [...buckets.values()]
  }

  function describe(agent:CliAgent,current:Observation|undefined,asOf:number) {
    const resource:Omit<AgentResource,'observed'>={
      agent,availability:'unknown',models:[],modelSource:'unknown',efforts:[],quota:{status:'unknown'},
    }
    if (agent==='claude-cli') {
      resource.efforts=claudeEfforts.filter(effort=>effort!=='default')
      resource.models=claudeModels.filter(id=>id!=='default').map(id=>({
        id,kind:claudeAliases.includes(id)?'alias':'preset',efforts:[...resource.efforts],
      }))
      resource.modelSource='adapter'
    } else if (agent==='agy-cli') {
      resource.efforts=[...agyEfforts]
      resource.customModel=true
    } else if (current) {
      const {facts}=current
      resource.models=facts.models.map(({model,default:chosen,efforts})=>({
        id:model,kind:'listed',efforts:[...efforts],...(chosen?{isDefault:true}:{}),
      }))
      if (facts.models.length || facts.catalogComplete) resource.modelSource='app-server'
      resource.catalogComplete=facts.catalogComplete
      const visible=facts.windows.filter(window=>!window.resetsAt || window.resetsAt>asOf/1000)
      if (visible.length) resource.quota={status:'known',scope:'account',windows:visible.map(window=>({...window})),asOf:current.asOf}
      const expiredLimit=facts.windows.some(window=>window.usedPercent>=100 && window.resetsAt &&
        window.resetsAt<=asOf/1000)
      // Prefer another authorized CLI on contradictory account signals.
      // This only affects new automatic choices, never a fixed assignment.
      if (visible.some(window=>window.usedPercent>=100)) resource.availability='rate_limited'
      else if (facts.available===true) resource.availability='available'
      else if (facts.available===false && !expiredLimit) resource.availability='unavailable'
    }
    return resource
  }

  function snapshot(scope:ResourceScope) {
    const asOf=clock()
    const agents:Partial<Record<CliAgent,AgentResource>>={}
    const selected=scopeAgents(scope)
    if (!selected.length) return {asOf,agents}
    const projectId=scope.projectId.toLowerCase()
    if (!projectExists.get(projectId)) return {asOf,agents}
    const candidate=scope.probeCodex===true && selected.includes('codex-cli')?entries.get(projectId)?.observed:undefined
    const current=candidate && asOf>=candidate.asOf && asOf-candidate.asOf<ttlMs?candidate:undefined
    for(const agent of selected) {
      const resource=describe(agent,current,asOf)
      agents[agent]={...resource,observed:aggregate(projectId,agent,resource.models)}
    }
    return {asOf,agents}
  }

  return {refresh,snapshot,invalidate}
}
