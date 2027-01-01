import {cliAgentIds} from '../../../packages/coordinator/src/commands.ts'
import type {AgentResource,CliAgent} from './agent-resources.ts'

export type CodexModel = {
  readonly model:string
  readonly default:boolean
  readonly efforts:readonly string[]
}

export type Difficulty = 'simple' | 'routine' | 'complex'

export type CodexSelection = {
  model:string
  effort:string
}

const routing:Record<Difficulty, {readonly keyword:string; readonly effort:string}> = {
  simple: {keyword:'luna', effort:'low'},
  routine: {keyword:'sol', effort:'medium'},
  complex: {keyword:'astra', effort:'high'}
}

export function selectCodex(models:readonly CodexModel[], difficulty:Difficulty):CodexSelection {
  if (!Array.isArray(models) || !models.length) return {model:'default', effort:'default'}
  const rule = Object.hasOwn(routing, difficulty) ? routing[difficulty] : undefined
  const valid = models.filter(item => typeof item?.model === 'string' && item.model.length > 0)
  const chosen = (rule ? valid.find(item => item.model.toLowerCase().includes(rule.keyword)) : undefined)
    ?? valid.find(item => item.default === true)
  if (!chosen) return {model:'default', effort:'default'}
  const effort = rule && Array.isArray(chosen.efforts) && chosen.efforts.includes(rule.effort)
    ? rule.effort
    : 'default'
  return {model:chosen.model, effort}
}


type Preference = 'quality' | 'balanced' | 'speed'
type WorkerJob = {
  agent:CliAgent|'auto'
  model?:string
  effort?:string
  difficulty?:Difficulty
  preference?:Preference
}
type WorkerResources = Partial<Record<CliAgent,AgentResource>>
type WorkerSelection = CodexSelection & {agent:CliAgent;reason:string}
type Candidate = {agent:CliAgent;settings:CodexSelection;fit?:number;quality?:number;outcomes?:number;remaining?:number}
type Criterion = 'fit'|'quality'|'outcomes'|'remaining'

const defaults={model:'default',effort:'default'}
const criteria:Record<Preference,readonly Criterion[]>={
  quality:['quality','outcomes','fit','remaining'],
  balanced:['outcomes','fit','remaining'],
  speed:['fit','remaining','outcomes'],
}
const basis:Record<Criterion,string>={
  fit:'已知型号支持与任务提示相符的推理级别。',
  quality:'参考本项目通过核验的交付记录。',
  outcomes:'参考本项目已有的完成记录。',
  remaining:'参考已知额度窗口的剩余比例。',
}

function settingsFor(agent:CliAgent,resource:AgentResource|undefined,difficulty:Difficulty|undefined):CodexSelection {
  // A visible catalog alone does not authorize a concrete model. Keep
  // native defaults when the account's ability to run is unknown.
  if(agent!=='codex-cli' || !difficulty || resource?.modelSource!=='app-server' ||
      resource.availability!=='available') return {...defaults}
  const models=resource.models.filter(model=>model.kind==='listed').map(model=>({
    model:model.id,default:model.isDefault===true,efforts:model.efforts,
  }))
  return selectCodex(models,difficulty)
}

function observe(agent:CliAgent,resource:AgentResource|undefined,difficulty:Difficulty|undefined):Candidate {
  const settings=settingsFor(agent,resource,difficulty)
  const candidate:Candidate={agent,settings}
  if(difficulty && settings.effort===routing[difficulty]?.effort) candidate.fit=1
  if(resource?.quota.status==='known' && resource.quota.windows.length) {
    const remaining=Math.min(...resource.quota.windows.map(window=>100-window.usedPercent))
    if(Number.isFinite(remaining) && remaining>0 && remaining<=100) candidate.remaining=remaining
  }
  let runs=0,answered=0,verified=0
  for(const history of resource?.observed??[]) {
    runs+=history.runs
    answered+=history.answered
    verified+=history.verified
  }
  // Absence of evidence stays unknown. A positive ratio is grounded in
  // this project's completed receipts rather than a provider's reputation.
  if(runs>0 && answered>0) candidate.outcomes=answered/runs
  if(runs>0 && verified>0) candidate.quality=verified/runs
  return candidate
}

function settingReason(settings:CodexSelection) {
  if(settings.model==='default') return '沿用 CLI 本机默认配置。'
  if(settings.effort==='default') return '使用可见型号，推理等级沿用本机默认。'
  return '使用可见型号及其支持的推理等级。'
}

export function chooseWorker(job:WorkerJob,allowed:readonly CliAgent[],resources:WorkerResources):WorkerSelection|undefined {
  const supplied=job.model!==undefined || job.effort!==undefined
  const difficulty=job.difficulty??(job.preference==='quality'?'complex':job.preference==='speed'?'simple':undefined)
  if(job.agent!=='auto') {
    if(!cliAgentIds.includes(job.agent) || !allowed.includes(job.agent)) return
    if(supplied) return {agent:job.agent,model:job.model??defaults.model,effort:job.effort??defaults.effort,
      reason:job.model!==undefined && job.effort!==undefined?'按派单指定的模型和推理等级。':'按派单指定，未指定项沿用本机默认。'}
    const settings=settingsFor(job.agent,resources[job.agent],difficulty)
    return {agent:job.agent,...settings,reason:settingReason(settings)}
  }
  if(supplied) return
  let candidates=[...new Set(allowed)].filter(agent=>{
    const availability=resources[agent]?.availability
    return cliAgentIds.includes(agent) && availability!=='unavailable' && availability!=='rate_limited'
  }).map(agent=>observe(agent,resources[agent],difficulty))
  if(!candidates.length) return

  let reason='按授权顺序选择。'
  for(const criterion of criteria[job.preference??'balanced']) {
    if(candidates.length<=1) break
    const known=candidates.flatMap(candidate=>{
      const score=candidate[criterion]
      return score===undefined?[]:[{candidate,score}]
    })
    if(!known.length) continue
    const best=Math.max(...known.map(({score})=>score))
    const preferred=known.filter(({score})=>score===best).map(({candidate})=>candidate)
    if(preferred.length===candidates.length) continue
    candidates=preferred
    reason=basis[criterion]
  }
  const [{agent,settings}]=candidates
  return {agent,...settings,reason:reason+settingReason(settings)}
}
