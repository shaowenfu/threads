import {createHash} from 'node:crypto'
import {isResidentAgent,type RequestedAssignment,type Assignment} from '../../../packages/coordinator/src/commands.ts'
import {ProviderError} from '../../../packages/adapters/src/model-provider.ts'
import type {Lead} from './lead-store.ts'
import type {AgentResources,CliAgent} from './agent-resources.ts'
import {chooseWorker} from './worker-routing.ts'

const cli=(lead:Lead)=>lead.agents.filter((id):id is CliAgent=>!isResidentAgent(id))
type Snapshot=ReturnType<AgentResources['snapshot']>

// Account information is optional, transient and never gathered by rendering
// the project list. No desktop or personal conversations enter this scope.
export function leadResources(resources:AgentResources) {
  const scope=(lead:Lead)=>({projectId:lead.projectId,agents:cli(lead),allowed:lead.agents,probeCodex:lead.probeCodex===true})
  function view(lead:Lead) {
    if(lead.active && lead.shareResources) return resources.snapshot(scope(lead))
  }
  function refresh(lead:Lead) {
    if(lead.active && lead.shareResources && lead.probeCodex) return resources.refresh(scope(lead))
  }
  return {view,refresh,invalidate:resources.invalidate}
}

// Summarize by executor. The full local display may include a longer catalog.
// Preserve complete IDs and never cut JSON through the middle of a field.
export function modelResources(current:Snapshot) {
  const entries=Object.values(current.agents).map(r=>{
    const totals={runs:0,answered:0,failed:0,verified:0}
    for(const row of r.observed) for(const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key]+=row[key]
    const models=r.models.map(m=>({id:m.id,...(m.isDefault?{default:true}:{}),
      ...(m.kind==='listed'?{efforts:m.efforts}:{})}))
    return {agent:r.agent,availability:r.availability,source:r.modelSource,models,
      ...(!r.catalogComplete && r.modelSource==='app-server'?{partial:true}:{}),
      ...(r.efforts.length?{efforts:r.efforts}:{}),quota:r.quota,observed:totals}
  })
  const result={asOf:current.asOf,agents:entries}
  const codex=entries.find(item=>item.agent==='codex-cli')
  while(codex?.models.length && JSON.stringify(result).length>2100) {
    const last=codex.models.findLastIndex(m=>!m.default)
    codex.models.splice(last<0?-1:last,1)
    codex.partial=true
  }
  return result
}

export function resolveAssignment(lead:Lead,requested:RequestedAssignment,prior:Assignment|undefined,get:()=>Snapshot|undefined):Assignment {
  const {agent,preference,difficulty,...rest}=requested
  if(agent!=='auto' && !difficulty && !preference) {
    if(prior && JSON.stringify(prior)!==JSON.stringify(requested)) throw new ProviderError('request_conflict')
    return {...requested,agent}
  }
  if(!lead.shareResources || isResidentAgent(agent) || requested.member || requested.mode==='desktop' ||
     requested.model!==undefined || requested.effort!==undefined) throw new ProviderError('invalid_tool')
  // Retry identity is the original request, never a second decision with
  // a newer quota, a different catalog or a different worker's completion.
  const request=createHash('sha256').update(JSON.stringify(requested)).digest('hex')
  if(prior) {
    if(prior.selection?.request!==request) throw new ProviderError('request_conflict')
    return prior
  }
  const choice=chooseWorker({agent,difficulty,preference},cli(lead),get()?.agents??{})
  if(!choice) throw new ProviderError('worker_unavailable')
  const {reason,...chosen}=choice
  return {...rest,...chosen,selection:{automatic:agent==='auto',preference,difficulty,reason,request}}
}
