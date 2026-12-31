export type Usage = {
  model?:string
  input?:number
  output?:number
  cached?:number
  reasoning?:number
}

const counts = ['input','output','cached','reasoning'] as const

// A count is usable only when it is a whole, non-negative, safely representable number.
function count(value:number|undefined):number|undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function isName(value:unknown):value is string {
  return typeof value === 'string' && value.trim() !== ''
}

// Both arguments are disjoint increments, so every field is a plain sum and the
// newest usable model name wins. Fields without a usable count stay absent.
export function addUsage(previous:Usage|undefined, current:Usage|undefined):Usage {
  const total:Usage = {}
  const model = [current?.model, previous?.model].find(isName)
  if (model !== undefined) total.model = model
  for (const field of counts) {
    const before = count(previous?.[field])
    const after = count(current?.[field])
    if (before === undefined && after === undefined) continue
    const sum = (before ?? 0) + (after ?? 0)
    if (Number.isSafeInteger(sum)) total[field] = sum
  }
  return total
}
