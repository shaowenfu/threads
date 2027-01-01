import {language,translate} from './localization.js'
const fields = [
  ['goal',translate("目标"),600,3],
  ['constraints',translate("不得违反的约束"),1600,4],
  ['acceptance',translate("验收条件"),800,3],
]
const views = new WeakMap()
const drafts = new Map()
const dates = new Intl.DateTimeFormat(language,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
let activeEditor

const hasRequirements = guide => fields.some(([name])=>guide[name]?.trim())

export function renderGoals(container, project, action) {
  if (activeEditor && !activeEditor.view.panel.isConnected) activeEditor.dialog.close()
  const guide = project?.lead?.active && project.coordination?.guide
  const key = guide ? JSON.stringify([project.id,project.lead.conversation]) : null
  let view = views.get(container)
  if (view && view.key!==key) {
    if (activeEditor?.view===view) activeEditor.dialog.close()
    views.delete(container)
    container.replaceChildren()
    view = undefined
  }
  if (!guide) return
  if (!view) {
    const panel = document.createElement('section')
    panel.className = 'lead-goals'
    panel.setAttribute('aria-label',translate("项目要求"))
    panel.innerHTML = `<details><summary>${translate("固定项目要求")} <span></span></summary><dl></dl></details>`+
      '<button type="button" class="secondary" aria-haspopup="dialog"></button>'
    const button = panel.querySelector('button')
    view = {key,panel,button}
    button.onclick = () => editGoals(view)
    views.set(container,view)
    container.replaceChildren(panel)
  }
  view.project = project
  view.action = action
  if (view.version!==guide.version) {
    view.version = guide.version
    const configured = hasRequirements(guide)
    view.panel.querySelector('summary span').textContent = guide.version ? 'v'+guide.version : translate("未设置")
    view.button.textContent = configured ? translate("编辑要求") : translate("设置要求")
    if (language==='en') view.button.setAttribute('aria-label', configured ? translate("编辑固定要求") : translate("设置固定要求"))
    const list = view.panel.querySelector('dl')
    list.replaceChildren()
    if (!configured) {
      const label = document.createElement('dt')
      label.textContent = translate("暂无固定要求")
      list.append(label)
    }
    for (const [name,label] of fields) {
      if (!guide[name]?.trim()) continue
      const term = document.createElement('dt')
      const description = document.createElement('dd')
      term.textContent = label
      description.textContent = guide[name]
      list.append(term,description)
    }
  }
  if (activeEditor?.view===view) activeEditor.sync()
}

function editGoals(view) {
  if (document.querySelector('dialog[open]')) return
  const dialog = document.createElement('dialog')
  dialog.className = 'lead-goals-dialog'
  dialog.setAttribute('aria-labelledby','lead-goals-title')
  dialog.innerHTML = `
    <form>
      <header>
        <h2 id="lead-goals-title">${translate("固定项目要求")}</h2>
        <button type="button" class="lead-goals-close" aria-label="${translate("关闭")}">×</button>
      </header>
      <div class="lead-goals-body">
        <p class="lead-goals-project"></p>
        <p>${translate("从下一轮起，当前项目的当前主模型对话会收到这些要求。成员只会看到派给自己的内容。")}</p>
        <p>${translate("保存后请重新核对待发任务。在途成员会继续执行。")}</p>
        <div class="lead-goals-history" hidden>
          <label for="lead-goals-history">${translate("载入版本")}</label>
          <div><select id="lead-goals-history"></select><button type="button" class="secondary" data-load>${translate("载入草稿")}</button></div>
        </div>
        ${fields.map(([name,label,limit,rows])=>`
          <label for="lead-goals-${name}">${label}</label>
          <textarea id="lead-goals-${name}" name="${name}" rows="${rows}" maxlength="${limit}" ${name==='goal'?'autofocus':''}></textarea>
        `).join('')}
        <p class="lead-goals-note" role="status" hidden></p>
        <p class="lead-goals-error" role="alert" hidden></p>
        <div class="lead-goals-clear" hidden>
          <p>${translate("清空全部固定要求？从下一轮起，主模型将不再收到这些要求。")}</p>
          <button type="button" class="secondary" data-keep>${translate("继续编辑")}</button>
          <button type="button" class="primary" data-clear>${translate("确认清空")}</button>
        </div>
      </div>
      <footer>
        <button type="button" class="secondary" data-close>${translate("关闭")}</button>
        <button type="submit" class="primary">${translate("保存要求")}</button>
      </footer>
    </form>`
  const form = dialog.querySelector('form')
  const inputs = fields.map(([name])=>form.elements[name])
  const history = dialog.querySelector('.lead-goals-history')
  const versions = history.querySelector('select')
  const load = history.querySelector('[data-load]')
  const note = dialog.querySelector('.lead-goals-note')
  const error = dialog.querySelector('.lead-goals-error')
  const clear = dialog.querySelector('.lead-goals-clear')
  const keep = clear.querySelector('[data-keep]')
  const confirmClear = clear.querySelector('[data-clear]')
  const save = form.querySelector('[type=submit]')
  const closeButtons = form.querySelectorAll('.lead-goals-close,[data-close]')
  const current = () => view.project.coordination.guide
  const values = () => Object.fromEntries(inputs.map(input=>[input.name,input.value]))
  const historyValues = () => [current(),...(view.project.coordination.guideHistory ?? [])
    .filter(item=>item.version>0 && item.version!==current().version).sort((a,b)=>b.version-a.version).slice(0,10)]
  const prior = drafts.get(view.key) ?? current()
  let guideVersion = prior.version
  let loadedVersion = null
  let busy = false
  let versionList = ''
  const editor = {view,dialog,sync}
  activeEditor = editor
  dialog.querySelector('.lead-goals-project').textContent = view.project.name || ''
  inputs.forEach(input=>{input.value=prior[input.name] ?? ''})

  function showError(message='') {
    error.textContent = message
    error.hidden = !message
  }

  function sync() {
    const guide = current()
    const stale = guideVersion!==guide.version
    const rows = historyValues()
    const listSignature = JSON.stringify(rows.map(({version,updated})=>[version,updated]))
    if (listSignature!==versionList) {
      const selected = versions.value
      versionList = listSignature
      versions.replaceChildren(...rows.map((item,index)=>new Option(
        (index===0?translate("当前版本"):'v'+item.version)+(item.updated?' · '+dates.format(item.updated):''),String(item.version))))
      if (rows.some(item=>String(item.version)===selected)) versions.value = selected
    }
    history.hidden = !stale && rows.length===1
    note.textContent = stale ? translate("当前要求已更新。载入当前版本可继续保存，现有草稿仍在。") :
      loadedVersion!==null ? translate("已载入 v")+loadedVersion+translate("，保存后才会生效。") : ''
    note.hidden = !note.textContent
    const changed = inputs.some(input=>input.value.trim()!==(guide[input.name] ?? '').trim())
    const tooLong = inputs.some(input=>input.value.length>input.maxLength)
    if (stale) clear.hidden = true
    inputs.forEach(input=>{input.readOnly=busy})
    closeButtons.forEach(button=>{button.disabled=busy})
    versions.disabled = load.disabled = busy
    confirmClear.disabled = keep.disabled = busy
    save.disabled = busy || stale || !changed || tooLong || !clear.hidden
    save.textContent = busy ? translate("正在保存…") : translate("保存要求")
  }

  function keepDraft() {
    drafts.set(view.key,{version:guideVersion,...values()})
  }

  form.oninput = event => {
    if (!inputs.includes(event.target)) return
    keepDraft()
    clear.hidden = true
    showError()
    sync()
  }
  load.onclick = () => {
    const selected = historyValues().find(item=>String(item.version)===versions.value)
    if (!selected) return
    inputs.forEach(input=>{input.value=selected[input.name] ?? ''})
    guideVersion = current().version
    loadedVersion = selected.version===guideVersion ? null : selected.version
    keepDraft()
    clear.hidden = true
    showError()
    sync()
    inputs[0].focus()
  }

  async function persist() {
    if (busy || !view.panel.isConnected || guideVersion!==current().version) return
    const project = view.project
    const savedDraft = drafts.get(view.key)
    const content = Object.fromEntries(inputs.map(input=>[input.name,input.value.trim()]))
    busy = true
    showError()
    sync()
    try {
      await view.action(project,'saveGuide',{...content,guideVersion,confirm:true})
      if (drafts.get(view.key)===savedDraft) drafts.delete(view.key)
      dialog.close()
    } catch (issue) {
      showError(issue?.message || translate("保存失败，请重试。"))
    } finally {
      busy = false
      if (dialog.open) sync()
    }
  }

  form.onsubmit = event => {
    event.preventDefault()
    if (save.disabled) return
    if (inputs.every(input=>!input.value.trim())) {
      clear.hidden = false
      sync()
      keep.focus()
    } else void persist()
  }
  keep.onclick = () => {
    clear.hidden = true
    sync()
    inputs[0].focus()
  }
  confirmClear.onclick = () => {
    if (!clear.hidden && inputs.every(input=>!input.value.trim())) void persist()
  }
  closeButtons.forEach(button=>{button.onclick=()=>dialog.close()})
  dialog.addEventListener('keydown',event=>{event.stopPropagation()})
  dialog.addEventListener('cancel',event=>{if (busy) event.preventDefault()})
  dialog.addEventListener('close',()=>{
    dialog.remove()
    if (activeEditor===editor) activeEditor = undefined
    if (view.button.isConnected && document.activeElement===document.body) view.button.focus()
  },{once:true})
  document.body.append(dialog)
  sync()
  dialog.showModal()
}
