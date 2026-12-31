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
