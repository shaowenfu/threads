import {translate} from './localization.js'
// The host owns the brief and its preview list. This widget only inserts an editor.
const editors = new WeakMap()
const sourceName = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u
const newDraft = () => ({name:'',text:'',original:'',version:0,confirmed:false})

export function renderSources(section, project, action, read) {
  const available = Boolean(project?.lead?.active && project.coordination?.guide)
  const key = available ? JSON.stringify([project.id,project.lead.conversation,project.lead.profileId,project.lead.owner]) : null
  let view = editors.get(section)
  if (view && view.key!==key) {
    view.editor.remove()
    editors.delete(section)
    view = undefined
  }
  if (!available) return false
  if (!view) {
    const list = section.querySelector(':scope > .brief-context-list')
    if (!list) return false
    view = createEditor(section,key,list)
    editors.set(section,view)
  }
  view.project = project
  view.action = action
  view.read = read
  view.sync()
  return true
}

function createEditor(section,key,list) {
  const editor = document.createElement('details')
  editor.className = 'lead-sources'
  editor.innerHTML = `
    <summary>${translate("管理资料")}</summary>
    <form>
      <p>${translate("只在确认派单后，才会把当前版本的正文交给被派成员。主模型能查看的范围由模型设置控制。改版会使旧引用过期。")}</p>
      <div class="lead-sources-picker">
        <label for="lead-source-picker">${translate("资料")}</label>
        <select id="lead-source-picker" name="source"></select>
      </div>
      <button type="button" class="secondary" data-load hidden>${translate("载入全文")}</button>
      <label class="lead-sources-name">${translate("资料名称")}
        <input name="name" maxlength="80" autocomplete="off" placeholder="${translate("例如 接口约定")}">
      </label>
      <label class="lead-sources-body">${translate("共享资料正文")}
        <textarea name="text" maxlength="12000" rows="4"></textarea>
      </label>
      <div class="lead-sources-comparison" hidden>
        <label>${translate("最新版正文")}<textarea name="latest" rows="4" readonly></textarea></label>
        <p>${translate("旧草稿保留在上面的编辑区。可先复制需要保留的文字。")}</p>
        <button type="button" class="secondary" data-replace>${translate("用最新版替换草稿")}</button>
      </div>
      <label class="lead-sources-confirm" hidden>
        <input name="confirmRevision" type="checkbox">
        ${translate("确认发布新版本，并重新核对旧引用")}
      </label>
      <p class="lead-sources-status" role="status" hidden></p>
      <p class="lead-sources-error" role="alert" hidden></p>
      <button type="submit" class="primary">${translate("保存资料")}</button>
    </form>`
  list.before(editor)
  const form = editor.querySelector('form')
  const {source,name,text,latest,confirmRevision} = form.elements
  const nameField = form.querySelector('.lead-sources-name')
  const bodyField = form.querySelector('.lead-sources-body')
  const confirmField = form.querySelector('.lead-sources-confirm')
  const status = form.querySelector('.lead-sources-status')
  const error = form.querySelector('.lead-sources-error')
  const comparison = form.querySelector('.lead-sources-comparison')
  const useLatest = form.querySelector('[data-replace]')
  const load = form.querySelector('[data-load]')
  const save = form.querySelector('[type=submit]')
  const view = {editor,key,sync}
  const drafts = new Map([['',newDraft()]])
  let selected = '', listKey = '', loading, saving, compared, notice = ''
  const contexts = () => view.project.brief?.contexts ?? []
  const current = () => contexts().find(item=>item.name===selected)
  const mounted = () => editors.get(section)===view && section.isConnected && (section.closest('dialog')?.open ?? true)
  const errorText = (message='') => {
    error.textContent = message
    error.hidden = !message
  }

  function selectDraft() {
    const draft = drafts.get(selected)
    name.value = draft?.name ?? ''
    text.value = draft?.text ?? ''
    confirmRevision.checked = Boolean(draft?.confirmed)
  }

  function sync() {
    const items = contexts()
    const signature = JSON.stringify(items.map(({name,version})=>[name,version]))
    if (listKey!==signature) {
      listKey = signature
      source.replaceChildren(new Option(translate("新建资料"),''),...items.map(item=>new Option(item.name+' · v'+item.version,item.name)))
      if (selected && !items.some(item=>item.name===selected)) source.add(new Option(selected+translate("（已不可用）"),selected))
      source.value = selected
    }
    const draft = drafts.get(selected)
    const item = current()
    const stale = Boolean(draft && selected && item?.version!==draft.version)
    const normalized = name.value.trim().normalize('NFC')
    const invalidName = !selected && name.value && (!sourceName.test(normalized) || normalized.length>name.maxLength)
    const duplicate = !selected && items.some(row=>row.name===normalized)
    const ready = Boolean(draft && !stale && !invalidName && !duplicate &&
      (selected || normalized) && text.value.trim() && text.value.length<=text.maxLength &&
      text.value.isWellFormed() && !text.value.includes('\0') && (!selected || draft.original!==text.value.trim()))
    const sameComparison = Boolean(compared && compared.name===selected && compared.version===item?.version)
    nameField.hidden = Boolean(selected)
    bodyField.hidden = !draft
    confirmField.hidden = !selected || !draft || stale
    comparison.hidden = !sameComparison
    load.hidden = !item || Boolean(draft && !stale)
    load.disabled = Boolean(loading || saving || sameComparison)
    load.textContent = loading ? translate("正在载入…") : stale ? translate("查看最新版") : translate("载入全文")
    source.disabled = Boolean(saving)
    name.readOnly = text.readOnly = Boolean(saving)
    confirmRevision.disabled = Boolean(saving)
    save.disabled = !ready || Boolean(loading || saving) || Boolean(selected && !confirmRevision.checked)
    save.textContent = saving ? translate("正在保存…") : selected ? translate("保存新版本") : translate("保存资料")
    const message = stale ? translate("资料版本已更新。旧草稿仍在，请查看最新版后再编辑。")
      : invalidName ? translate("资料名须以文字或数字开头，可使用空格、点、短横线和下划线。")
      : duplicate ? translate("已有同名资料。请选择原资料并载入全文后改版。")
      : selected && !item ? translate("此资料已不可用。") : notice
    if (status.textContent!==message) status.textContent = message
    status.hidden = !message
  }

  source.onchange = () => {
    selected = source.value
    compared = loading = undefined
    notice = ''
    errorText()
    selectDraft()
    sync()
  }
  form.oninput = event => {
    if (event.target!==name && event.target!==text) return
    const draft = drafts.get(selected)
    if (!draft) return
    draft.name = selected || name.value
    draft.text = text.value
    draft.confirmed = confirmRevision.checked = false
    notice = ''
    errorText()
    sync()
  }
  confirmRevision.onchange = () => {
    const draft = drafts.get(selected)
    if (draft) draft.confirmed = confirmRevision.checked
    sync()
  }
  function loadDraft(data) {
    drafts.set(data.name,{...data,original:data.text.trim(),confirmed:false})
    compared = undefined
    notice = translate("已载入 v")+data.version
    selectDraft()
  }
  load.onclick = async () => {
    const item = current()
    if (!item || loading || saving) return
    const ticket = loading = {name:item.name,version:item.version}
    let loaded = false
    errorText()
    sync()
    try {
      const data = await view.read(view.project,ticket.name,ticket.version)
      if (!mounted() || loading!==ticket) return
      if (current()?.version!==ticket.version) {
        notice = translate("资料版本已变化，请重新载入。")
        return
      }
      if (data?.name!==ticket.name || data.version!==ticket.version || typeof data.text!=='string') {
        throw Error(translate("未收到对应版本的全文。"))
      }
      const draft = drafts.get(selected)
      if (draft && draft.text.trim()!==draft.original) {
        compared = data
        latest.value = data.text
      } else {
        loadDraft(data)
        loaded = true
      }
    } catch (issue) {
      if (mounted() && loading===ticket) errorText(issue?.message || translate("暂时无法载入全文。"))
    } finally {
      if (mounted() && loading===ticket) {
        loading = undefined
        sync()
        if (loaded) text.focus()
      }
    }
  }
  useLatest.onclick = () => {
    if (!compared || compared.name!==selected || compared.version!==current()?.version) return
    loadDraft(compared)
    sync()
    text.focus()
  }
  form.onsubmit = async event => {
    event.preventDefault()
    if (save.disabled || !mounted()) return
    const draft = drafts.get(selected)
    const data = {name:draft.name.trim().normalize('NFC'),sourceVersion:draft.version,text:draft.text.trim(),confirm:true}
    const project = view.project
    saving = true
    errorText()
    sync()
    try {
      await view.action(project,'saveSource',data)
      if (!mounted()) return
      if (selected) drafts.delete(selected)
      else drafts.set('',newDraft())
      selectDraft()
      notice = translate("资料已保存。")
    } catch (issue) {
      if (mounted()) errorText(issue?.message || translate("暂时无法保存资料。"))
    } finally {
      if (mounted()) {
        saving = false
        sync()
      }
    }
  }
  return view
}
