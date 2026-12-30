// Project rules live in state.memory. Only an explicit, versioned reference
// can attach a workspace note to a task. The UI owns edits and grants.
const MAX_REFS = 20
const NOTE_BUDGET = 6000 // UTF-16 units across all selected titles and bodies.

function checkedText(value, label, limit, optional = false) {
  if (typeof value !== 'string' || (!optional && !value.trim())) throw Error('请填写' + label)
  if (value.length > limit) throw Error(label + '最多 ' + limit + ' 字符')
  return value
}

export function editNote(state, {noteId, title, text, version, remove = false}) {
  const creating = noteId == null || noteId === ''
  const notes = state.notes ?? []
  const current = creating ? undefined : notes.find(n => n.id === noteId)
  if (remove && creating) throw Error('请选择要删除的笔记')
  if (!creating && (!current || current.deleted)) throw Error('笔记不存在或已删除')
  if (current && current.version !== version) throw Error('笔记版本已变化，请重新打开后编辑')

  if (remove) {
    // Keep the ID as a tombstone so an old brief can explain the missing note.
    Object.assign(current, {title:'', text:'', version:current.version + 1, deleted:true})
  } else {
    title = checkedText(title, '标题', 100).trim()
    text = checkedText(text, '正文', 10000)
    if (current?.title === title && current.text === text) return current
    if (current) Object.assign(current, {title, text, version:current.version + 1})
    else notes.push({id:crypto.randomUUID(), title, text, version:1})
  }
  state.notes = notes
  // Editing an unrelated note must not invalidate every in-flight request.
  if (current) for (const t of state.threads ?? []) {
    if (t.brief?.refs.some(r => r.id === current.id)) t.briefVersion = (t.briefVersion ?? 0) + 1
  }
  return current ?? notes.at(-1)
}

function validRef(ref) {
  return typeof ref?.id === 'string' && ref.id.trim() && ref.id.length <= 100 &&
    Number.isSafeInteger(ref.version) && ref.version >= 1
}

// Pass only user-selected refs or a subset of the sender's existing grants.
// Pin the requested version, even when the note changes before delivery.
export function setBrief(state, t, {goal = '', acceptance = '', refs = []}) {
  checkedText(goal, '目标', 3000, true)
  checkedText(acceptance, '验收条件', 3000, true)
  if (!Array.isArray(refs) || refs.length > MAX_REFS) throw Error('最多引用 20 条笔记')
  const seen = new Set()
  const pinned = refs.map(ref => {
    if (!validRef(ref)) throw Error('每条引用都需要笔记 ID 和版本')
    if (seen.has(ref.id)) throw Error('请勿重复引用同一条笔记')
    seen.add(ref.id)
    return {id:ref.id, version:ref.version}
  })
  const previous = t.brief ?? {goal:'', acceptance:'', refs:[]}
  if (previous.goal === goal && previous.acceptance === acceptance &&
      previous.refs.length === pinned.length &&
      previous.refs.every((r, i) => r.id === pinned[i].id && r.version === pinned[i].version)) {
    return previous
  }
  t.brief = {goal, acceptance, refs:pinned}
  t.briefVersion = (t.briefVersion ?? 0) + 1
  return t.brief
}

export function taskContext(state, t) {
  const {goal = '', acceptance = '', refs = []} = t.brief ?? {}
  const notes = [], warnings = []
  let remaining = NOTE_BUDGET
  const selected = Array.isArray(refs) ? refs.slice(0, MAX_REFS) : []
  if (!Array.isArray(refs) || refs.length > MAX_REFS) warnings.push('引用列表无效或超过上限，部分笔记未载入')
  for (const ref of selected) {
    if (!validRef(ref)) {
      warnings.push('缺少有效的笔记 ID 或版本，未载入')
      continue
    }
    const source = '笔记 ' + ref.id + ' v' + ref.version
    const n = state.notes?.find(note => note.id === ref.id)
    if (!n) warnings.push(source + ' 不存在')
    else if (n.deleted) warnings.push(source + ' 已删除')
    else if (n.version !== ref.version) warnings.push(source + ' 版本冲突，请重新选择')
    else if (n.text.length + n.title.length > remaining) warnings.push(source + ' 超出预算，未载入')
    else {
      // Omit a whole note rather than cutting a constraint or a surrogate pair.
      notes.push({id:n.id, title:n.title, text:n.text, version:n.version})
      remaining -= n.text.length + n.title.length
    }
  }
  return {goal, acceptance, notes, warnings}
}
