// A checkpoint contains user-approved text and message IDs only. Never copy
// source bodies, the provider session, or extra properties from disk into it.
const fields = ['goal', 'decisions', 'progress', 'open', 'next']

function validate(state, t, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Error('检查点格式无效')
  }
  const threadId = t.id
  const version = state.version ?? 0
  const briefVersion = t.briefVersion ?? 0
  if (![threadId, version, briefVersion].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw Error('线程或版本无效')
  }
  const checkpoint = {threadId, version, briefVersion}
  let size = 0
  for (const key of fields) {
    const text = input[key] === undefined ? '' : input[key]
    if (typeof text !== 'string' || text.length > 2000) {
      throw Error('检查点每项必须是最多 2000 个字符的文本')
    }
    checkpoint[key] = text.trim() ? text : ''
    size += checkpoint[key].length
  }
  if (size > 6000) throw Error('检查点文本合计最多 6000 个字符')

  const ids = input.sources === undefined ? [] : input.sources
  if (!Array.isArray(ids) || ids.length > 16) throw Error('检查点最多引用 16 条消息')
  const sources = [...new Set(ids)]
  for (const id of sources) {
    if (typeof id !== 'string' || !id.trim() || id.length > 128) {
      throw Error('检查点来源 ID 无效')
    }
    // A missing, ambiguous or revoked source invalidates the whole note.
    // Dropping just that ID would still expose the conclusion drawn from it.
    const matches = t.messages.filter(m => m?.id === id)
    const m = matches[0]
    if (matches.length !== 1 || m.status !== 'completed' || m.stale || m.waiting ||
        (m.version != null && m.version !== version) ||
        (m.briefVersion != null && m.briefVersion !== briefVersion)) {
      throw Error('请仅引用本会话内已完成且仍然有效的消息')
    }
  }
  if (!size && !sources.length) return null
  return {...checkpoint, sources}
}

export function setCheckpoint(state, t, input) {
  // Replace the saved value only after the entire edit passes validation.
  const value = validate(state, t, input)
  t.checkpoint = value
  return value && {...value, sources: [...value.sources]}
}

export function checkpointContext(state, t) {
  const saved = t.checkpoint
  if (!saved || saved.threadId !== t.id || saved.version !== (state.version ?? 0) ||
      saved.briefVersion !== (t.briefVersion ?? 0)) return null
  try {
    return validate(state, t, saved)
  } catch {
    // Keep stale or malformed data available for local review, never for inference.
    return null
  }
}
