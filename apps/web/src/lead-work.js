import {translate} from './localization.js'
const counts = [['users',translate("待处理用户消息")],['reports',translate("待汇总事件")],['approved',translate("已确认待派单")],
  ['scheduled',translate("待投递派单")],['suggestions',translate("待确认建议")]]
const views = new WeakMap()
let activeReview

const setText = (node,text) => { if (node.textContent!==text) node.textContent = text }
const readyToContinue = pause => Boolean(pause?.stamp && !pause.settling)

export function renderWork(container, project, action) {
  if (activeReview && !activeReview.view.panel.isConnected) activeReview.dialog.close()
  const visible = Boolean(project?.lead?.active && project.coordination)
  const key = visible ? JSON.stringify([project.id,project.lead.conversation]) : null
  let view = views.get(container)
  if (view && (view.key!==key || view.panel.parentNode!==container)) {
    view.review?.dialog.close()
    container.replaceChildren()
    views.delete(container)
    view = undefined
  }
  container.hidden = !visible
  if (!visible) return
  if (!view) {
    view = createWork(container,key)
    views.set(container,view)
  }
  view.project = project
  view.action = action
  view.sync()
}

function createWork(container,key) {
  const panel = document.createElement('div')
  panel.className = 'lead-work'
  panel.innerHTML = '<button type="button" class="lead-work-control"></button>'+
    '<p class="lead-work-paused" role="status" hidden></p>'+
    '<p class="lead-work-error" role="alert" hidden></p>'
  container.replaceChildren(panel)
  const control = panel.querySelector('.lead-work-control')
  const paused = panel.querySelector('.lead-work-paused')
  const error = panel.querySelector('.lead-work-error')
  const view = {key,panel,control,sync,send}

  function sync() {
    const {projectPause} = view.project.coordination
    const settling = Boolean(projectPause && !readyToContinue(projectPause))
    control.disabled = Boolean(view.pending || settling)
    setText(control,projectPause ? translate("恢复项目") : translate("暂停项目"))
    control.setAttribute('aria-haspopup',projectPause ? 'dialog' : 'false')
    setText(paused,settling ? translate("等待当前主请求落定") : '')
    paused.hidden = !settling
    view.review?.sync()
  }

  async function send(type,fields,showError) {
    if (view.pending || !panel.isConnected) return false
    const project = view.project
    view.pending = true
    error.hidden = true
    sync()
    try {
      await view.action(project,type,fields)
      return true
    } catch (issue) {
      if (panel.isConnected) showError(issue?.message || translate("暂时无法更新项目暂停状态。"))
      return false
    } finally {
      view.pending = false
      if (panel.isConnected) sync()
    }
  }
  control.onclick = () => {
    if (control.disabled) return
    if (view.project.coordination.projectPause) reviewContinuation(view)
    else void send('holdProject',{},message=>{
      setText(error,message)
      error.hidden = false
    })
  }
  return view
}

function reviewContinuation(view) {
  const pause = view.project.coordination.projectPause
  if (!readyToContinue(pause) || document.querySelector('dialog[open]')) return
  const saved = {...pause}
  const dialog = document.createElement('dialog')
  dialog.className = 'lead-work-review'
  dialog.setAttribute('aria-labelledby','lead-work-review-title')
  dialog.innerHTML = `
    <form>
      <header><h2 id="lead-work-review-title">${translate("核对并继续项目")}</h2></header>
      <div class="lead-work-review-body">
        <p class="lead-work-review-project"></p>
        <p>${translate("继续后，待处理消息与派单将按各自队列恢复。派单建议仍需确认，主账号的暂停和连接状态仍生效。")}</p>
        <dl></dl>
        <p class="lead-work-review-stale" role="status" hidden>${translate("待处理内容已变化。请关闭此窗口，重新核对后继续。")}</p>
        <p class="lead-work-review-error" role="alert" hidden></p>
      </div>
      <footer>
        <button type="button" class="secondary" autofocus>${translate("取消")}</button>
        <button type="submit" class="primary">${translate("确认继续")}</button>
      </footer>
    </form>`
  setText(dialog.querySelector('.lead-work-review-project'),view.project.name || '')
  const list = dialog.querySelector('dl')
  for (const [field,label] of counts) {
    const row = document.createElement('div')
    const term = document.createElement('dt')
    const count = document.createElement('dd')
    term.textContent = label
    count.textContent = String(saved[field])
    row.append(term,count)
    list.append(row)
  }
  const form = dialog.querySelector('form')
  const confirm = form.querySelector('[type=submit]')
  const cancel = form.querySelector('[type=button]')
  const stale = dialog.querySelector('.lead-work-review-stale')
  const error = dialog.querySelector('.lead-work-review-error')
  const current = () => {
    const now = view.project.coordination.projectPause
    return readyToContinue(now) && now.stamp===saved.stamp && counts.every(([field])=>now[field]===saved[field])
  }
  const review = {view,dialog,sync}
  activeReview = view.review = review
  function sync() {
    const hadConfirmFocus = document.activeElement===confirm
    stale.hidden = current()
    confirm.disabled = Boolean(view.pending || !stale.hidden)
    cancel.disabled = Boolean(view.pending)
    if (hadConfirmFocus && confirm.disabled && !cancel.disabled) cancel.focus({preventScroll:true})
  }
  cancel.onclick = () => dialog.close()
  form.onsubmit = async event => {
    event.preventDefault()
    if (confirm.disabled || !current()) return
    error.hidden = true
    const continued = await view.send('continueProject',{stamp:saved.stamp,confirm:true},message=>{
      setText(error,message)
      error.hidden = false
    })
    if (continued && dialog.open) dialog.close()
  }
  dialog.addEventListener('keydown',event=>event.stopPropagation())
  dialog.addEventListener('cancel',event=>{ if (view.pending) event.preventDefault() })
  dialog.addEventListener('close',()=>{
    dialog.remove()
    if (view.review===review) view.review = undefined
    if (activeReview===review) activeReview = undefined
    if (document.activeElement===document.body && !view.control.disabled && view.control.getClientRects().length) {
      view.control.focus({preventScroll:true})
    }
  },{once:true})
  document.body.append(dialog)
  sync()
  dialog.showModal()
}
