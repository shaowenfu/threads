import {language,translate} from './localization.js'
const fields = [
  ['goal',translate("目标")],
  ['constraints',translate("约束")],
  ['acceptance',translate("验收条件")],
]
const views = new WeakMap()
const dates = new Intl.DateTimeFormat(language,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
let activeViewer

const hasInstructions = guide => fields.some(([name])=>guide[name]?.trim())

export function renderGoals(container, project, action) {
  if (activeViewer && !activeViewer.view.panel.isConnected) activeViewer.dialog.close()
  const guide = project?.lead?.active && project.coordination?.guide
  const key = guide ? JSON.stringify([project.id,project.lead.conversation]) : null
  let view = views.get(container)
  if (view && (view.key!==key || view.panel.parentNode!==container)) {
    if (activeViewer?.view===view) activeViewer.dialog.close()
    views.delete(container)
    container.replaceChildren()
    view = undefined
  }
  if (!guide) return
  if (!view) {
    const panel = document.createElement('div')
    panel.className = 'lead-goals'
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.viewLegacyGuide = ''
    button.setAttribute('aria-haspopup','dialog')
    button.textContent = translate("查看以往说明")
    panel.append(button)
    view = {key,panel,button}
    button.onclick = () => viewInstructions(view)
    views.set(container,view)
    // The project background editor appends its menu item to this same group.
    container.replaceChildren(panel)
  }
  view.project = project
  view.action = action
  view.button.hidden = !hasInstructions(guide)
  if (activeViewer?.view===view) activeViewer.sync()
}

function viewInstructions(view) {
  const guide = {...view.project.coordination.guide}
  if (!hasInstructions(guide) || document.querySelector('dialog[open]')) return
  const versions = [guide,...(view.project.coordination.guideHistory ?? [])
    .filter(item=>item.version!==guide.version && hasInstructions(item)).map(item=>({...item}))]
  const dialog = document.createElement('dialog')
  dialog.className = 'lead-goals-dialog lead-goals-viewer'
  dialog.setAttribute('aria-labelledby','lead-goals-title')
  dialog.innerHTML = `
    <form>
      <header>
        <h2 id="lead-goals-title">${translate("以往说明")}</h2>
        <button type="button" class="lead-goals-close" aria-label="${translate("关闭")}">×</button>
      </header>
      <div class="lead-goals-body">
        <p class="lead-goals-project"></p>
        <div class="lead-goals-history" ${versions.length===1?'hidden':''}>
          <label for="lead-goals-history">${translate("版本")}</label>
          <select id="lead-goals-history"></select>
        </div>
        <dl class="lead-goals-content"></dl>
        <p class="lead-goals-note" role="status" hidden>${translate("说明已更新。请关闭并重新打开，查看当前内容。")}</p>
        <p class="lead-goals-error" role="alert" hidden></p>
        <p class="lead-goals-clear" hidden>${translate("清除后，主对话将不再收到这些说明。以前的版本和已经发出的内容会保留，待发任务需要重新确认。")}</p>
      </div>
      <footer>
        <button type="button" class="secondary" data-close autofocus>${translate("关闭")}</button>
        <button type="button" class="secondary" data-request-clear>${translate("清除说明")}</button>
        <button type="submit" class="primary" hidden>${translate("确认清除")}</button>
      </footer>
    </form>`
  const form = dialog.querySelector('form')
  const history = form.querySelector('select')
  const content = form.querySelector('.lead-goals-content')
  const staleNote = form.querySelector('.lead-goals-note')
  const error = form.querySelector('.lead-goals-error')
  const warning = form.querySelector('.lead-goals-clear')
  const dismiss = form.querySelector('.lead-goals-close')
  const close = form.querySelector('[data-close]')
  const clear = form.querySelector('[data-request-clear]')
  const confirm = form.querySelector('[type=submit]')
  let confirming = false
  let busy = false
  const viewer = {view,dialog,sync}
  activeViewer = viewer
  dialog.querySelector('.lead-goals-project').textContent = view.project.name || ''
  history.replaceChildren(...versions.map((item,index)=>new Option(
    (index===0?translate("当前版本"):'v'+item.version)+(item.updated?' · '+dates.format(item.updated):''),String(item.version))))

  function showContents(selected) {
    content.replaceChildren()
    for (const [name,label] of fields) {
      if (!selected[name]?.trim()) continue
      const term = document.createElement('dt')
      const description = document.createElement('dd')
      term.textContent = label
      description.textContent = selected[name]
      content.append(term,description)
    }
  }

  function sync() {
    const stale = view.project.coordination.guide.version!==guide.version
    const lostConfirm = stale && document.activeElement===confirm
    if (stale) confirming = false
    staleNote.hidden = !stale
    warning.hidden = !confirming
    history.disabled = busy || confirming
    close.textContent = confirming ? translate("取消") : translate("关闭")
    dismiss.disabled = close.disabled = busy
    clear.disabled = busy || stale
    clear.hidden = confirming
    confirm.disabled = busy || stale
    confirm.hidden = !confirming
    if (lostConfirm && !close.disabled) close.focus({preventScroll:true})
  }

  history.onchange = () => showContents(versions.find(item=>String(item.version)===history.value) ?? guide)
  dismiss.onclick = () => dialog.close()
  close.onclick = () => {
    if (!confirming) return dialog.close()
    confirming = false
    error.hidden = true
    sync()
    if (!clear.disabled) clear.focus()
  }
  clear.onclick = () => {
    if (clear.disabled) return
    history.value = String(guide.version)
    showContents(guide)
    confirming = true
    error.hidden = true
    sync()
    // Keep focus on Cancel for a destructive confirmation.
    close.focus()
  }
  form.onsubmit = async event => {
    event.preventDefault()
    if (!confirming || confirm.disabled || !view.panel.isConnected ||
        view.project.coordination.guide.version!==guide.version) return
    busy = true
    error.hidden = true
    sync()
    try {
      await view.action(view.project,'saveGuide',{
        goal:'',constraints:'',acceptance:'',guideVersion:guide.version,confirm:true,
      })
      dialog.close()
    } catch (issue) {
      error.textContent = issue?.message || translate("暂时无法清除说明。")
      error.hidden = false
      error.scrollIntoView({block:'nearest'})
    } finally {
      busy = false
      if (dialog.open) sync()
    }
  }
  dialog.addEventListener('keydown',event=>event.stopPropagation())
  dialog.addEventListener('cancel',event=>{if (busy) event.preventDefault()})
  dialog.addEventListener('close',()=>{
    dialog.remove()
    if (activeViewer===viewer) activeViewer = undefined
    if (document.activeElement===document.body && view.button.getClientRects().length) view.button.focus()
  },{once:true})
  document.body.append(dialog)
  showContents(guide)
  sync()
  dialog.showModal()
}
