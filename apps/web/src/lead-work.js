import {translate} from './localization.js'
const stages = {
  accepted:translate("已验收"),active:translate("已安排"),attention:translate("需处理"),waiting:translate("等待依赖"),closed:translate("已关闭"),
}
const statuses = {
  active:{queued:translate("排队中"),scheduled:translate("等待投递"),'native-queued':translate("原会话已排队"),starting:translate("正在派发"),
    sending:translate("正在投递"),sent:translate("已派发"),held:translate("等待接收"),running:translate("执行中"),cancelling:translate("停止中")},
  attention:{suggested:translate("待确认"),review:translate("待验收"),unknown:translate("结果待核对"),failed:translate("执行失败"),returned:translate("已退回"),stale:translate("已过期")},
  closed:{cancelled:translate("已取消"),withdrawn:translate("已撤回")},
}
const counts = [['users',translate("待处理用户消息")],['reports',translate("待汇总事件")],['approved',translate("已确认待派单")],
  ['scheduled',translate("待投递派单")],['suggestions',translate("待确认建议")]]
const views = new WeakMap()
let activeReview

const setText = (node,text) => { if (node.textContent!==text) node.textContent = text }
const readyToContinue = pause => Boolean(pause?.stamp && !pause.settling)

export function renderWork(container, project, action) {
  if (activeReview && !activeReview.view.panel.isConnected) activeReview.dialog.close()
  const work = project?.lead?.active && project.coordination?.work
  const visible = Boolean(work && (project.mode==='work' || work.total || project.coordination.projectPause))
  const key = visible ? JSON.stringify([project.id,project.lead.conversation]) : null
  let view = views.get(container)
  if (view && view.key!==key) {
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
  const panel = document.createElement('section')
  panel.className = 'lead-work'
  panel.setAttribute('aria-label',translate("工作进度"))
  panel.innerHTML = `
    <details>
      <summary>
        <strong>${translate("工作进度")}</strong><span class="lead-work-tally"></span>
        <progress aria-label="${translate("任务验收进度")}" max="1" value="0" hidden></progress>
      </summary>
      <div class="lead-work-detail">
        <p class="lead-work-counts"></p>
        <button type="button" class="secondary" data-action="dispatches">${translate("查看派单详情")}</button>
      </div>
    </details>
    <button type="button" class="secondary lead-work-control">${translate("暂停项目")}</button>
    <p class="lead-work-paused" role="status" hidden></p>
    <p class="lead-work-error" role="alert" hidden></p>`
  container.replaceChildren(panel)
  const tally = panel.querySelector('.lead-work-tally')
  const progress = panel.querySelector('progress')
  const totals = panel.querySelector('.lead-work-counts')
  const control = panel.querySelector('.lead-work-control')
  const paused = panel.querySelector('.lead-work-paused')
  const error = panel.querySelector('.lead-work-error')
  const view = {key,panel,control,sync,send}

  function sync() {
    const {work,projectPause} = view.project.coordination
    setText(tally,work.total ? translate("已验收 {0} / {1}", work.accepted, work.total) : translate("暂无任务"))
    progress.max = work.total || 1
    progress.value = work.accepted
    progress.hidden = !work.total
    setText(totals,work.total
      ? ['active','attention','waiting','closed'].map(stage=>`${stages[stage]} ${work[stage]}`).join(' · ')
      : translate("派单后会在这里显示进度。"))
    const ready = readyToContinue(projectPause)
    const hadControlFocus = document.activeElement===control
    control.disabled = Boolean(view.pending || projectPause && !ready)
    if (hadControlFocus && control.disabled) panel.querySelector('summary').focus({preventScroll:true})
    setText(control,projectPause ? translate("核对并继续") : translate("暂停项目"))
    control.setAttribute('aria-haspopup',projectPause ? 'dialog' : 'false')
    control.title = projectPause
      ? (ready ? translate("核对待处理内容后继续") : translate("等待当前主请求落定"))
      : translate("暂停新主模型轮次和新派单")
    const note = !projectPause ? '' : ready ? translate("项目已暂停，已启动的成员继续执行") : translate("项目已暂停，等待当前主请求落定")
    setText(paused,note)
    paused.hidden = !projectPause
    paused.title = translate("暂停期间，当前主请求可完成文字回复。新的派单先暂停，已启动成员和右栏私聊可继续。")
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

export function renderBriefSteps(panel,project) {
  const work=project.coordination?.work
  panel.hidden=!work?.steps.length
  if(panel.hidden) return
  const next=panel.querySelector('.lead-work-next')
  const list=panel.querySelector('.lead-work-steps')
  const orders = new Map((project.coordination.orders ?? []).map(order=>[order.id,order]))
  const names = new Map(work.steps.map(step=>[step.key,orders.get(step.id)?.job?.title || step.key]))
  setText(next,work.next ? translate("下一步 · {0} · {1}", names.get(work.next.key) ?? work.next.key, work.next.action) : '')
  next.hidden = !work.next
  next.title = next.textContent
  syncSteps(list,project.id,work.steps,orders,names)
}

function syncSteps(list,projectId,steps,orders,names) {
  const existing = new Map([...list.children].map(row=>[row.dataset.step,row]))
  const focused = list.contains(document.activeElement) ? document.activeElement : null
  const top = list.getBoundingClientRect().top
  const anchor = list.scrollTop ? [...existing.values()].find(row=>row.getBoundingClientRect().bottom>top) : null
  const offset = anchor?.getBoundingClientRect().top
  let cursor = list.firstElementChild
  for (const step of steps) {
    const order = orders.get(step.id)
    const row = existing.get(step.id) ?? document.createElement('li')
    if (!row.dataset.step) {
      row.dataset.step = step.id
      row.innerHTML = `<div class="lead-work-step">
        <strong></strong><span></span><button type="button" data-action="result">${translate("原派单")}</button>
      </div><p></p>`
    }
    const title = names.get(step.key)
    const stage = step.stage
    const label = statuses[stage]?.[step.status] ?? stages[stage] ?? translate("待核对")
    const detail = [
      step.blockedBy ? translate("受阻于 ")+(names.get(step.blockedBy) ?? step.blockedBy) : '',
      step.after?.length ? translate("依赖 ")+step.after.map(key=>names.get(key) ?? key).join('、') : '',
      order?.basisChanged ? translate("前置交付已变化，需重新核对。") : '',
      order?.reason || '',
    ].filter(Boolean).join(' · ')
    row.dataset.stage = stage
    setText(row.querySelector('strong'),title)
    setText(row.querySelector('span'),label)
    const detailNode = row.querySelector('p')
    setText(detailNode,detail)
    detailNode.hidden = !detail
    const jump = row.querySelector('button')
    jump.hidden = !step.turnId
    jump.dataset.id = projectId
    jump.dataset.entry = 'turn-'+step.turnId
    jump.setAttribute('aria-label',translate("查看原派单 · ")+title)
    if (row!==cursor) {
      if (row.parentNode===list && list.moveBefore) list.moveBefore(row,cursor)
      else list.insertBefore(row,cursor)
    }
    cursor = row.nextElementSibling
    existing.delete(step.id)
  }
  for (const row of existing.values()) row.remove()
  if (anchor?.isConnected && list.clientHeight) list.scrollTop += anchor.getBoundingClientRect().top - offset
  if (focused && (focused!==document.activeElement || focused.hidden)) {
    const target = focused.isConnected && !focused.hidden ? focused : list.closest('details').querySelector('summary')
    target.focus({preventScroll:true})
  }
  list.hidden = !steps.length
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
    if (view.control.isConnected && (document.activeElement===document.body || view.control.disabled)) {
      const target = view.control.disabled ? view.panel.querySelector('summary') : view.control
      target.focus({preventScroll:true})
    }
  },{once:true})
  document.body.append(dialog)
  sync()
  dialog.showModal()
}
