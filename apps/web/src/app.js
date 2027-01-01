import {memberEntries,loadMemberBody,memberTexts} from '/member-timeline.js'
import {projectDialog,inviteDialog,memberOperation,memberButton,submitMemberOperation} from '/projects.js'
import {mediaUrl, renderMessage} from '/rich.js'
import {applyPageLanguage, assignmentLabel, cliSessionLabel, language, saveLanguage, stepLabel, translate, translateApiError} from './localization.js'

import {allowedPictures, clipboardImages, createPictureDrafts, encodePicture, pictureLimitMessage} from '/compose-images.js'

applyPageLanguage(document)

let leadUI,goalsUI,sourcesUI,workUI,backgroundUI,resourcesUI
const earlier = new Set()
const $ = selector => document.querySelector(selector)
const app = $('#app'), modal = $('#modal')
const icon = name => `<svg aria-hidden="true"><use href="/icons.svg#${name}"/></svg>`
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[c])
const button = (action, symbol, label, id = '') =>
  `<button type="button" class="icon" title="${label}" aria-label="${label}" data-action="${action}" data-id="${esc(id)}">${icon(symbol)}</button>`
const text = value => `<span class="truncate">${esc(value)}</span>`
const status = t => `<span class="status ${t.status}">${icon(t.status)}</span>`
const isMobile = () => matchMedia('(max-width: 900px)').matches
const verbs = {created: translate("创建了子会话"), done: translate("标记为已完成"), reopened: translate("重新打开了子会话")}
const deliveryLabels = {
  received:translate("已收到"), scheduled: translate("排队中"), withdrawn: translate("已撤回"), steering: translate("插话待确认"), steered: translate("已插话"), sending: translate("发送中"), waiting: translate("等待 Codex 当前轮结束"), queued: translate("已进 Codex 队列，等待原会话"), running: translate("Codex 处理中"),
  held: translate("等待在 Claude Desktop 中批准"), sent: translate("已发送，等待 Claude Desktop 接收"),
  answered: translate("已回复"), waiting_user:translate("等你回复"), failed: translate("发送或执行失败"), unknown: translate("投递结果待确认"), cancelled: translate("已撤回")
}
const taskLabels = {running: translate("执行中"), waiting_user:translate("等你回复"), review: translate("待验收"), stale: translate("已过期"), blocked: translate("已阻塞"), accepted: translate("已验收"), returned: translate("已退回")}
// The brief groups retryable work under "blocked". Show the actual terminal
// receipt next to the task without changing how the scheduler handles it.
const stoppedTasks = {cancelled:translate("已取消"),withdrawn:translate("已撤回"),failed:translate("执行失败"),unknown:translate("待核对")}
function taskDisplay(task) {
  if (task?.status==='blocked' && Object.hasOwn(stoppedTasks,task.delivery)) {
    return {status:task.delivery,label:stoppedTasks[task.delivery]}
  }
  if (task && Object.hasOwn(stoppedTasks,task.status)) return {status:task.status,label:stoppedTasks[task.status]}
  return {status:task?.status,label:task && Object.hasOwn(taskLabels,task.status)?taskLabels[task.status]:''}
}
const planLabels = {pending: translate("待开始"), running: translate("进行中"), blocked: translate("已阻塞"), review: translate("待验收"), done: translate("已完成")}
const projectModeHints = {
  create: translate("高频沟通，用户定方向，成员并行探索"),
  work: translate("按计划推进，Coordinator 主导关键步骤及验收")
}
const projectMode = project => project?.mode === 'work' ? 'work' : 'create'
const noticeLabels = {...deliveryLabels, waiting:translate("等待投递"), queued:translate("已排队"), running:translate("处理中"), unknown:translate("待核对")}
const taskAttention = new Set(['review', 'stale', 'blocked', 'returned'])
const sessionLabels = {idle: translate("空闲"), active: translate("忙碌"), notLoaded: translate("未确认活跃状态"), unknown: translate("状态未知")}
const coordinatorScope = translate("同步绑定会话最近 10 轮的用户消息和最终回复，后续自动更新并显示执行进度和操作摘要。")
const coordinatorWake = translate("请保持原会话打开。发送会使用该会话的模型和额度。如果消息一直在排队，请在 Desktop 中打开对应会话。")
const coordinatorInstructions = coordinator => coordinator?.managed ? translate("发送消息时使用本机 Codex 的模型和额度。") : coordinatorWake
const coordinatorName = coordinator => (coordinator.managed ? 'Codex Coordinator · ' : 'Codex Desktop · ') + coordinator.name
const childProviders = {'codex-desktop':'Codex Desktop', antigravity: 'Antigravity Desktop', claude: 'Claude Desktop'}
const cliProviders = {'claude-cli': 'Claude Code CLI', 'agy-cli': 'Antigravity CLI', 'codex-cli': 'Codex CLI'}
const cliExecutionLabels = {research: translate("只读调研"), workspace: translate("工作区交付"), review: translate("只读评审")}
const workspaceLabels = {passed: translate("检查通过"), failed: translate("检查失败"), unverified: translate("待核对"), pending: translate("检查待完成")}
const codexEfforts = ['default','minimal','low','medium','high','xhigh']
const tokenCount = new Intl.NumberFormat(language)
const cliChoice = t => [!t.model || t.model === 'default' ? translate("默认模型") : t.model,
  !t.effort || t.effort === 'default' ? translate("默认等级") : t.effort].join(' · ')
const isCli = thread => Object.hasOwn(cliProviders, thread?.provider)
const externalProvider = thread => isCli(thread) || Object.hasOwn(childProviders, thread?.provider) ? thread.provider : ''
const externalSession = thread => externalProvider(thread) ? thread.sessionId || (isCli(thread) ? 'pending:' + thread.id : '') : ''
const antigravityStatus = (connected, waiting = false) => childProviders.antigravity +
  (!connected ? translate(" 未连接") : waiting ? translate(" 处理中") : translate(" 已连接"))
const pendingDeliveries = new Set(['sending', 'queued', 'running'])
const claudePendingDeliveries = new Set([...pendingDeliveries, 'held', 'sent'])
const waitingThreads = new Set()
const runningChildren = new Map()
function childConnection(thread) {
  if (!isCli(thread) && !externalSession(thread)) return null
  if (isCli(thread)) {
    const busy = thread.lastDelivery === 'running'
    const state = thread.status === 'done' ? translate("已归档") : busy ? translate("执行中") : thread.lifecycle==='waiting_user' ? translate("等你回复")
      : thread.lastDelivery === 'unknown' ? translate("中断 · 待核对") : thread.lastDelivery === 'failed' ? translate("执行失败")
      : thread.lastDelivery === 'cancelled' ? translate("已取消") : thread.lastDelivery==='answered' ? translate("已回报") : translate("等待确认")
    return {online:busy || thread.lastDelivery==='answered' || thread.lifecycle==='waiting_user' && thread.status!=='done', busy, label:cliProviders[thread.provider] + ' · ' + state}
  }
  const waiting = waitingThreads.has(thread.id)
  const agy = thread.provider === 'antigravity'
  if (agy && !state.antigravityConnected) {
    return {online:false,waiting,label:antigravityStatus(false)+translate(" · 可排队")}
  }
  const online = thread.sessionStatus === 'idle' || thread.sessionStatus === 'active'
  const executing = runningChildren.has(thread.id)
  const busy = executing || thread.sessionStatus === 'active'
  const label = executing ? (online ? translate("执行中") : translate("执行中 · 发送通道暂不可用"))
    : thread.sessionStatus==='offline' ? translate("等待打开原会话 · 可排队") : waiting ? translate("等待回复")
    : busy ? translate("处理中 · 可排队") : online ? (agy ? translate("已连接 · 空闲") : translate("空闲")) : translate("状态待核对 · 可排队")
  return {online, waiting, busy, label: childProviders[thread.provider] + ' ' + label}
}
const isConversationEntry = m => ['message','prompt','reply','report'].includes(m.kind)
const dateTime=new Intl.DateTimeFormat(language,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
const timeOnly=new Intl.DateTimeFormat(language,{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
function stamp(time) {
  const d = new Date(time), label = dateTime.format(d)
  return `<time title="${label}">${d.toDateString() === new Date().toDateString() ? timeOnly.format(d) : label}</time>`
}

let state, project, active = null, target = null, filter = 'all', timer, connected = false
let refreshSequence = 0, appliedRefresh = 0
let projectId = sessionStorage.getItem('project')
let threadId = sessionStorage.getItem('thread')
const draftKey = (id = '') => 'draft:' + projectId + ':' + id
const sendingDrafts = new Set()
const discussionShortcut = /^\/(?:in-your-own-words|reframe)(?=\s|$)/iu
const textOutboxes = new Map()
const switchingModes = new Set()
const settingUpCoordinators = new Set()
const notesKey = id => 'local-notes:' + id
const hasLeadFlow = row => row?.coordinationVersion === 5
const leadHandoff = row => hasLeadFlow(row) ? row.lead?.handoff : undefined
const handoffLabel = handoff => handoff.role==='coordinator' ? translate("回到自建 Coordinator") : translate("临时恢复原 Codex")
function stagesLeadDraft(row) {
  if (!hasLeadFlow(row) || row.coordinator || row.lead || sessionStorage.getItem(notesKey(row.id))) return false
  return !!sessionStorage.getItem(draftKey('setup')) || (!sessionStorage.getItem(draftKey()) &&
    !row.messages.some(message=>!message.threadId && message.kind==='message' && !message.source))
}
function moveSetupDraft(destination) {
  const source = draftKey('setup')
  const saved = sessionStorage.getItem(source)
  if (saved && !sessionStorage.getItem(destination)) {
    sessionStorage.setItem(destination,saved)
    sessionStorage.removeItem(source)
  }
}
const pendingPastes = new Map()
const draftImages = createPictureDrafts({
  createUrl: file => URL.createObjectURL(file),
  revokeUrl: url => URL.revokeObjectURL(url),
})
function showPictures(form) {
  const list = form.querySelector('.draft-images')
  if (!list) return
  list.replaceChildren(...draftImages.list(form.dataset.pictureDraft).map((entry,index) => {
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.title = translate("移除图片 ") + (index+1)
    remove.setAttribute('aria-label',remove.title)
    remove.innerHTML = `<img alt="${translate("粘贴的图片")}">` + icon('x')
    remove.querySelector('img').src = entry.url
    remove.onclick = () => {
      if (sendingDrafts.has(form.dataset.draft)) return
      draftImages.remove(form.dataset.pictureDraft,index)
      showPictures(form)
      updateComposer(form.querySelector('textarea'))
    }
    return remove
  }))
}
// A channel that cannot carry an image says so at the paste. Nothing is
// attached, so no later send can quietly leave the image out.
function pictureRefusal(form) {
  if (form.dataset.thread) {
    return isCli({provider:form.dataset.externalProvider}) ? translate("此成员仅接收文字，请在工作副本内引用文件。") : ''
  }
  if (target) return translate("指定子会话时只保存文字记录，不能附带图片。请先取消指定。")
  const lead = project?.lead
  if (!lead?.active) return translate("当前主会话通道仅接收文字，图片未添加。自建 Coordinator 中支持图片的模型可以接收。")
  if (!lead.imageInput) return translate("当前模型（{0}）未确认支持图片输入（账号未连接或模型目录未声明），图片未添加。", lead.model)
  return ''
}
app.addEventListener('paste', async e => {
  const area = e.target
  if (!area.matches?.('.composer textarea')) return
  const files = clipboardImages(e.clipboardData)
  if (!files.length) return
  e.preventDefault()
  const form = area.form
  const {draft,pictureDraft:key} = form.dataset
  const refusal = pictureRefusal(form)
  if (refusal) return notify(refusal)
  if (sendingDrafts.has(draft)) return notify(translate("正在发送，请稍后再粘贴。"))
  if (!allowedPictures(files)) return notify(pictureLimitMessage)
  const pastedProject = projectId
  const previous = pendingPastes.get(key)
  const paste = (async()=>{
    const entries = await Promise.all(files.map(async file=>({file,encoded:await encodePicture(file)})))
    await previous?.catch(()=>{})
    if (!state?.projects.some(p=>p.id===pastedProject)) return
    const problem = draftImages.add(key,entries)
    if (problem) throw Error(problem)
  })()
  pendingPastes.set(key,paste)
  updateSendButton(area)
  try { await paste }
  catch (error) { if (projectId===pastedProject) notify(error.message) }
  finally {
    if (pendingPastes.get(key)===paste) pendingPastes.delete(key)
    const current = app.querySelector(`[data-picture-draft="${CSS.escape(key)}"]`)
    if (current) {
      showPictures(current)
      updateComposer(current.querySelector('textarea'))
    }
  }
})
const theme = () => document.documentElement.dataset.theme
function setTheme(value) {
  document.documentElement.dataset.theme = value
  $('#theme').innerHTML = icon(value === 'dark' ? 'sun' : 'moon')
  localStorage.setItem('theme', value)
}
setTheme(localStorage.getItem('theme') === 'dark' ? 'dark' : 'light')
function notify(message) {
  const toast = $('#toast')
  toast.textContent = message
  toast.hidden = false
  clearTimeout(timer)
  timer = setTimeout(() => toast.hidden = true, 3300)
}
function connection(ok) {
  connected = ok
  app.classList.toggle('offline', !ok)
  document.querySelectorAll('.connection').forEach(el => {
    el.title = ok ? translate("工作台服务已连接") : translate("工作台断开，正在重新连接")
    el.setAttribute('aria-label', el.title)
  })
}
async function refresh() {
  const sequence = ++refreshSequence
  const response = await fetch('/api/state', {cache:'no-store'})
  if (!response.ok) throw Error(translate("无法加载工作台"))
  const next = await response.json()
  if ('leadRevision' in next && !leadUI) leadUI=await import('/lead.js')
  if (!backgroundUI && next.projects.some(p=>p.projectBackground)) backgroundUI=await import('/project-background.js')
  if (!goalsUI && next.projects.some(p=>p.coordination?.guide)) {
    ;[goalsUI,sourcesUI]=await Promise.all([import('/lead-goals.js'),import('/lead-sources.js')])
  }
  if (!resourcesUI && next.projects.some(p=>p.coordination?.resources)) resourcesUI=await import('/worker-resources.js')
  if (!workUI && next.projects.some(p=>p.coordination?.work)) workUI=await import('/lead-work.js')
  if (leadUI) for (const row of next.projects) leadUI.projectRows(row)
  if (state && next.version < state.version) return
  if (state && next.version === state.version) {
    if (sequence < appliedRefresh) return
    appliedRefresh = sequence
    const statusChanged = next.projects.some((p, i) => p.threads.some((t, j) =>
      t.sessionStatus !== state.projects[i]?.threads[j]?.sessionStatus ||
      t.lifecycle !== state.projects[i]?.threads[j]?.lifecycle ||
      t.lifecycleReason !== state.projects[i]?.threads[j]?.lifecycleReason))
    const briefChanged = next.projects.some((p, i) => p.brief?.seq !== state.projects[i]?.brief?.seq)
    const modeChanged = next.projects.some((p, i) => projectMode(p) !== projectMode(state.projects[i]) ||
      hasLeadFlow(p)!==hasLeadFlow(state.projects[i]) || p.historyNotice!==state.projects[i]?.historyNotice || p.handoffCheck?.stamp!==state.projects[i]?.handoffCheck?.stamp)
    if (!statusChanged && !briefChanged && !modeChanged && next.leadRevision===state.leadRevision && next.antigravityConnected === state.antigravityConnected) return
  }
  appliedRefresh = Math.max(appliedRefresh, sequence)
  for (const prior of state?.projects || []) {
    if (next.projects.some(p => p.id === prior.id)) continue
    if (modal.open && modal.querySelector('#query')) modal.close()
    const prefix = 'draft:' + prior.id + ':'
    for (const [key, outbox] of textOutboxes) {
      if (!key.startsWith(prefix)) continue
      for (const item of outbox.items) if (item.images) draftImages.release(item.images)
      textOutboxes.delete(key)
    }
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(prefix) || key === notesKey(prior.id) || key === 'target:' + prior.id) sessionStorage.removeItem(key)
    }
    draftImages.dropPrefix(prefix)
    if (prior.id === projectId) {
      active = target = threadId = null
      filter = 'all'
      app.classList.remove('expanded','show-workers')
      if (modal.open) modal.close()
    }
  }
  state = next
  render()
}
const pending = new Map()
function leadAction(p,operation,fields) {
  return change('lead',{type:operation,version:p.lead.version,...fields},p.id)
}
async function readSource(p,name,sourceVersion) {
  const response=await fetch('/api/lead',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({type:'readSource',requestId:crypto.randomUUID(),projectId:p.id,version:p.lead.version,name,sourceVersion})})
  const result=await response.json()
  if(!response.ok) throw Error(translateApiError(result.error, translate("读取资料失败")))
  return result
}
function setupLead(p) {
  if (modal.open) modal.close()
  leadUI.setupProject(p,async ()=>{
    await refresh()
    if (p.id===projectId) {
      target=null
      sessionStorage.removeItem('target:'+p.id)
      render()
      return ()=>{if(p.id===projectId) $('#write textarea')?.focus()}
    }
  },backgroundUI)
}
async function change(type, details, projectIdForSend = projectId, pictureKeys) {
  const data = {type, projectId:projectIdForSend, ...details}
  const key = JSON.stringify({...data,pictures:pictureKeys})
  const requestId = pending.get(key) || crypto.randomUUID()
  pending.set(key, requestId)
  const route = type === 'lead' ? '/api/lead' : details.pictures ? '/api/action/images'
    : type === 'sendCoordinator' || type === 'sendThread' ? '/api/send' : '/api/action'
  const response = await fetch(route, {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({...data, requestId})
  })
  const result = await response.json()
  if (!response.ok) {
    if (response.status < 500) pending.delete(key)
    const error = Error(translateApiError(result.error, translate("操作失败")))
    error.status = response.status
    throw error
  }
  await refresh()
  pending.delete(key)
  if (result.queuedInstead && projectIdForSend===projectId) notify(translate("这一轮无法插话，消息已排队。"))
  return result.id
}
function select(id, child = null, reveal = false) {
  const switched = projectId !== id
  if (switched) {
    target = null
    filter = 'all'
  }
  projectId = id
  threadId = child
  app.classList.remove('show-nav', 'expanded', 'show-workers')
  if (child || reveal) {
    app.classList.remove('hide-workers')
    app.classList.add('show-workers')
  }
  if (modal.open) modal.close()
  render()
}
function render() {
  const previous = project
  project = state.projects.find(p => p.id === projectId) || state.projects[0]
  if (modal.querySelector('[data-prior-drafts]') && (previous?.lead?.conversation!==project?.lead?.conversation ||
    draftAccount(previous)!==draftAccount(project))) {
    modal.close()
    modal.replaceChildren()
  }
  app.classList.toggle('no-project', !project)
  $('#brief-button').disabled = !project
  if (!project) {
    leadUI?.draft.detach()
    active = projectId = threadId = target = null
    sessionStorage.removeItem('project')
    sessionStorage.removeItem('thread')
    document.title = 'Threads'
    $('#projects').innerHTML = `<p class="hint">${translate("还没有项目")}</p>`
    $('#breadcrumb').textContent = 'Threads'
    for (const selector of ['#environments','#context','#write','#workers','#timeline','#coordinator-setup']) {
      const el = $(selector)
      el.replaceChildren()
      delete el.dataset.project
      delete el.dataset.view
    }
    $('#write').hidden = $('#coordinator-setup').hidden = true
    $('#center').classList.add('empty')
    $('[data-first-background]')?.remove()
    $('#welcome-title').textContent = translate("开始一个项目")
    $('#context').innerHTML = '<button class="primary" data-action="project-new">' + icon('plus') + `${translate("新建项目")}</button>`
    return
  }
  const preserveScroll = previous?.id === project.id && projectMode(previous) !== projectMode(project)
  waitingThreads.clear()
  runningChildren.clear()
  for (const m of project.messages) {
    if (m.threadId && m.activity?.status === 'running') runningChildren.set(m.threadId,m.activity)
    if (m.threadId && m.kind === 'prompt' && m.source !== 'desktop' &&
      (((m.provider === 'antigravity' || m.provider === 'codex-desktop') && pendingDeliveries.has(m.delivery)) ||
        (m.provider === 'claude' && claudePendingDeliveries.has(m.delivery)))) {
      waitingThreads.add(m.threadId)
    }
  }
  projectId = project.id
  sessionStorage.setItem('project', projectId)
  active = project.threads.find(t => t.id === threadId)
  threadId = active?.id || null
  if (threadId) sessionStorage.setItem('thread', threadId)
  else sessionStorage.removeItem('thread')
  target = sessionStorage.getItem('target:' + projectId)
  if (!project.threads.some(t => t.id === target && t.status==='open' && !isCli(t))) target = null
  document.title = project.name === 'Threads' ? 'Threads · Coordinator' : project.name + ' · Threads'
  $('#projects').innerHTML = state.projects.map(p => `
    <div class="project-row ${p.id === projectId ? 'selected' : ''}">
      <button data-action="project" data-id="${p.id}" title="${esc(p.path || p.name)}">${icon('folder')}${text(p.name)}</button>
      ${button('edit','dots',translate("项目设置"),p.id)}
    </div>`).join('')
  const envs = new Map(state.projects.map(p => [p.environment, p.id]))
  $('#environments').innerHTML = [...envs].map(([env,id]) => `
    <button data-action="environment" data-id="${id}">${icon('terminal')}${text(env)}
      ${env === project.environment ? '<i class="connection"></i>' : ''}</button>`).join('')
  $('#breadcrumb').innerHTML = `<button data-action="edit">${icon('folder')}${text(project.name)}</button>
    <span class="slash">/</span><strong>Coordinator</strong>`
  renderProjectMode()
  $('#context').innerHTML = `<button data-action="edit" title="${esc(project.path || translate("项目设置"))}">${icon('folder')}${text(project.name)}</button>
    ${project.branch ? `<span>·</span><button data-action="edit">${icon('branch')}${text(project.branch)}</button>` : ''}`
  const tasks = new Map(project.brief?.tasks.map(task => [task.id, task]))
  indexBatchReplies(tasks)
  let entries = project.messages.filter(m => !m.threadId || Object.hasOwn(verbs, m.kind)).map(m => {
    return taskMessage(m,tasks)
  })
  if(leadUI) entries=leadUI.centerRows(project,entries,earlier.has(projectId))
  // Inviting a member creates an audit entry, not a main conversation.
  // Leave onboarding available when the user added the team first.
  const setup = !hasLeadFlow(project) && !project.coordinator && entries.every(m=>m.threadId && Object.hasOwn(verbs,m.kind)) &&
    !sessionStorage.getItem(notesKey(projectId)) && !sessionStorage.getItem(draftKey())
  $('#center').classList.toggle('empty', setup || !entries.length)
  renderCoordinatorSetup(setup)
  composer($('#write'))
  const timeline = $('#timeline')
  feed(timeline, entries, preserveScroll)
  renderWorkers(preserveScroll)
  renderBrief()
  syncActivityClock(app)
  connection(connected)
}
function renderCoordinatorSetup(visible) {
  const setup = $('#coordinator-setup')
  setup.hidden = !visible
  $('#write').hidden = visible
  const title = visible ? translate("设置项目的 Coordinator") : translate("今天想推进什么？")
  if ($('#welcome-title').textContent !== title) $('#welcome-title').textContent = title
  if (!visible) return
  if (setup.dataset.project !== projectId) {
    setup.dataset.project = projectId
    setup.innerHTML = `<form class="coordinator-setup-form" aria-label="${translate("Coordinator 设置")}">
      <label for="setup-path">${translate("本机项目目录")}</label>
      <input id="setup-path" name="path" maxlength="4096" autocapitalize="off" spellcheck="false"
        placeholder="${translate("/home/用户名/项目目录")}" aria-describedby="setup-path-hint">
      <p id="setup-path-hint">${translate("输入已有目录的绝对路径，空目录也可以。留空创建时会自动分配目录。")}</p>
      <div class="coordinator-setup-actions">
        ${leadUI?`<button class="primary" type="submit" value="lead">${translate("设置自建 Coordinator")}</button>`:''}
        <button class="${leadUI?'secondary':'primary'}" type="submit" value="create">${translate("{0}创建 Codex Coordinator", icon('plus'))}</button>
        <button class="secondary" type="submit" value="connect">${translate("{0}连接现有 Codex Desktop", icon('pc'))}</button>
        <button class="setup-notes" type="button" data-action="local-notes">${translate("仅记笔记")}</button>
      </div>
      <p class="setup-error" role="alert"></p>
    </form>`
    setup.querySelector('input').value = project.path
    setup.dataset.path = project.path
  }
  const input = setup.querySelector('input')
  if (input.value === setup.dataset.path) input.value = project.path
  setup.dataset.path = project.path
  const pending = settingUpCoordinators.has(projectId)
  input.form.setAttribute('aria-busy', String(pending))
  input.readOnly = pending
  setup.querySelectorAll('button').forEach(button => {button.disabled = pending})
}
function renderProjectMode() {
  if (workUI && $('#lead-work')) workUI.renderWork($('#lead-work'),project,leadAction)
  if (goalsUI && $('#lead-goals')) goalsUI.renderGoals($('#lead-goals'),project,leadAction)
  backgroundUI?.renderBackground($('#lead-goals'),project,leadAction)
  const bar = $('.project-mode-bar')
  const mode = projectMode(project)
  const busy = switchingModes.has(projectId)
  bar.dataset.mode = mode
  bar.classList.toggle('continuous-coordinator',hasLeadFlow(project))
  bar.querySelectorAll('[data-action="project-mode"]').forEach(button => {
    if (hasLeadFlow(project)) {
      const work = button.dataset.id==='work'
      button.lastChild.textContent = work ? translate("持续工作") : translate("创造")
      button.title = projectModeHints[work?'work':'create']
    } else if(button.dataset.id==='create' && leadUI) {
      const direct=project.coordinator && !project.lead
      button.lastChild.textContent=direct?translate("直连"):translate("创造")
      button.title=direct?translate("继续使用原来的 Codex 会话。可单独设置自建 Coordinator。"):translate("高频沟通，用户定方向，成员并行探索")
    }
    button.disabled = false
    button.setAttribute('aria-pressed', String(button.dataset.id === mode))
    button.setAttribute('aria-disabled', String(busy))
  })
  const hint = $('#project-mode-hint')
  const lead=project.lead
  const handoff = leadHandoff(project)
  const policy = lead?.policy==='confirm' ? translate("派单前确认") : lead?.autoText===false ? translate("已分享背景，派单前确认") : lead?.policy==='cli' && !lead.background?.note && !lead.background?.sources?.length ? translate("授权内 CLI 自动派发") : translate("文本任务自动派发")
  const caption=handoff?.role==='coordinator' ? translate("原 Codex 临时担任主会话") : lead?.active
    ? (hasLeadFlow(project) ? (mode==='work' ? translate("下一轮按计划和验收推进") : translate("下一轮按创造模式推进"))+' · ' : '')+
      policy+translate(" · 最多 ")+lead.maxParallel+translate(" 项并行")
    : leadUI && project.coordinator && mode==='create' ? translate("Codex 直连 · 沿用原会话") : projectModeHints[mode]
  const info = project.historyNotice || caption
  if (hint.textContent!==info) hint.textContent=info
  hint.title = info
  if(leadUI) {
    let box=bar.querySelector('.lead-bar')
    if(!box) {
      box=document.createElement('div')
      box.className='lead-bar'
      bar.querySelector('.project-mode-inner').append(box)
    }
    box.hidden = stagesLeadDraft(project) || handoff?.role==='coordinator'
    leadUI.leadBar(box,project,earlier.has(projectId))
    let handoffButton = bar.querySelector('.lead-handoff')
    if (handoff && !handoffButton) {
      handoffButton = document.createElement('button')
      handoffButton.type = 'button'
      handoffButton.className = 'secondary lead-handoff'
      handoffButton.dataset.action = 'coordinator-handoff'
      handoffButton.setAttribute('aria-haspopup','dialog')
      box.after(handoffButton)
    }
    if (handoffButton) {
      handoffButton.hidden = !handoff
      if (handoff) handoffButton.textContent = handoffLabel(handoff)
    }
  }
}
const activityLabels = {running: translate("执行中"), unconfirmed: translate("等待确认结果"), interrupted: translate("已中断"), failed: translate("执行失败")}
const activityIcons = {command:'terminal',files:'pen',tool:'layers',agent:'fork',context:'history',
  image:'image',search:'search',plan:'board'}
function showActivityElapsed(entry, start, end) {
  const seconds = Math.max(0, Math.floor((end - start) / 1000))
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60
  const duration = [hours && translate("{0} 小时", hours), minutes && translate("{0} 分", minutes), translate("{0} 秒", seconds % 60)].filter(Boolean).join(' ')
  const elapsed = entry.querySelector('.activity-elapsed')
  const label = end == null ? '' : translate("用时 ") + duration
  if (elapsed.textContent !== label) elapsed.textContent = label
}
let activityClock
function syncActivityClock(timeline) {
  const running = '.activity-entry[data-activity-status="running"]'
  const hasRunning = timeline.querySelector(running)
  if (hasRunning && !activityClock) {
    activityClock = setInterval(() => {
      const now = Date.now()
      for (const entry of timeline.querySelectorAll(running)) showActivityElapsed(entry, Number(entry.dataset.startedAt), now)
    }, 1000)
  } else if (!hasRunning && activityClock) {
    clearInterval(activityClock)
    activityClock = undefined
  }
}
function activityStep(step) {
  const row = document.createElement('li')
  row.className = 'activity-step'
  row.dataset.stepKind = step.kind
  const url = step.kind === 'image' && mediaUrl(step.url)
  if (step.kind === 'commentary') {
    row.classList.add('rich-message')
    row.append(renderMessage(step))
  } else {
    row.innerHTML = icon(activityIcons[step.kind] || 'layers')
    row.append(document.createTextNode(stepLabel(step)))
    if (url) {
      const preview = document.createElement('div')
      preview.className = 'activity-image'
      preview.append(renderMessage({text: '', attachments: [{url, alt: translate("查看的图片")}]}))
      preview.querySelector('img').addEventListener('error', () => preview.remove(), {once:true})
      row.append(preview)
    }
  }
  return row
}
function updateActivityEntry(entry, activity, before, closedByDefault = false) {
  const {status, startedAt, completedAt, steps} = activity
  if (status !== before?.status) {
    entry.dataset.activityStatus = status
    const state = activityLabels[status]
    entry.querySelector('.activity-state').textContent = state
      ? state + (completedAt || status === 'running' ? ' · ' : '') : completedAt ? '' : translate("执行过程")
    if (!before || (!closedByDefault && (status === 'running' || before.status === 'running'))) {
      entry.querySelector('.activity-details').open = !closedByDefault && status === 'running'
    }
  }
  entry.dataset.startedAt = startedAt
  showActivityElapsed(entry, startedAt, status === 'running' ? Date.now() : completedAt)
  const list = entry.querySelector('.activity-steps')
  const previous = before?.steps || []
  steps.forEach((step, index) => {
    const old = previous[index]
    if (old && old.kind === step.kind && old.text === step.text && old.url === step.url) return
    const row = activityStep(step)
    const current = list.children[index]
    if (current) current.replaceWith(row)
    else list.append(row)
  })
  while (list.children.length > steps.length) list.lastElementChild.remove()
}
const expandedMessages = new Set()
const messageKey = id => JSON.stringify([projectId, id])
const batchRoles = {test: translate("测试交付"), code: translate("开发交付")}
const batchTask = task => task?.batchId && Object.hasOwn(batchRoles, task.assignment?.role)
const batchReplies = new Map()
const currentBatchReplies = new Map()
const batchResultLabel = result => {
  if (result?.status === 'ready') return translate("候选交付 · {0} 个文件", result.files.length)
  if (result?.status === 'invalid') return translate("交付格式或文件范围不匹配")
  if (result?.status === 'old') return translate("旧派单交付 · 仅供参考")
  if (result?.status === 'unmatched') return translate("无法确认交付对应的派单")
  return translate("等待本次交付")
}
function parseBatchFiles(text, paths) {
  if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string' || !path)) return
  const remaining = new Set(paths)
  if (remaining.size !== paths.length) return
  const fence = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(text.trim())
  try {
    const {files} = JSON.parse(fence?.[1] ?? text)
    if (Array.isArray(files) && files.length === paths.length && files.every(file =>
      file && typeof file.content === 'string' && remaining.delete(file.path))) return files
  } catch {
    // A malformed result remains available via Copy original.
  }
}
function indexBatchReplies(tasks) {
  batchReplies.clear()
  currentBatchReplies.clear()
  for (const message of project.messages) {
    if (message.kind !== 'reply') continue
    const task = tasks.get(message.taskId)
    if (!batchTask(task)) {
      if (message.assignmentMessageId) batchReplies.set(message.id, {status:'unmatched', id:message.id})
      continue
    }
    const sameDispatch = message.threadId === task.threadId && message.assignmentMessageId && message.assignmentMessageId === task.messageId
    const stale = message.stale || task.status === 'stale' || message.taskVersion !== task.version
      || (task.runVersion != null && task.runVersion !== task.version)
    const files = sameDispatch && !stale ? parseBatchFiles(message.text, task.assignment.paths) : undefined
    const status = !message.assignmentMessageId || message.threadId !== task.threadId ? 'unmatched'
      : stale || !sameDispatch ? 'old' : files ? 'ready' : 'invalid'
    const result = {status, files, id:message.id}
    batchReplies.set(message.id, result)
    if (sameDispatch) currentBatchReplies.set(task.id, result)
  }
}
function renderBatchReply(bubble, result) {
  const title = document.createElement('p')
  title.className = 'batch-reply-label'
  title.dataset.status = result.status
  title.textContent = batchResultLabel(result)
  bubble.append(title)
  if (result.status !== 'ready') return
  const template = document.createElement('template')
  template.innerHTML = `<details class="batch-file code-block">
    <summary>${icon('down')}<code></code></summary>
    <div class="code-toolbar"><span>${translate("源码预览")}</span><button type="button" class="code-copy" data-action="copy-code">${translate("复制代码")}</button></div>
    <pre tabindex="0"><code></code></pre>
  </details>`
  for (const {path, content} of result.files) {
    const file = template.content.cloneNode(true)
    file.querySelector('summary code').textContent = path
    file.querySelector('pre code').textContent = content
    bubble.append(file)
  }
}
function updateMessageToggles(toggles) {
  // Measure the whole batch before changing any button's visibility.
  const hidden = Array.from(toggles, toggle => {
    const plain = toggle.closest('.note').querySelector('.message-plain')
    const lineHeight = Number.parseFloat(getComputedStyle(plain).lineHeight)
    return plain.scrollHeight <= Math.round(3 * lineHeight)
  })
  toggles.forEach((toggle, i) => { toggle.hidden = hidden[i] })
}
const messageSizes = new ResizeObserver(entries => {
  for (const {target} of entries) {
    updateMessageToggles(target.querySelectorAll('.message-toggle'))
    const view = timelineViews.get(target)
    if (view && target.clientHeight) {
      if (view.deferred) restoreTimelinePosition(target,view,view.deferred)
      else if (view.following) target.scrollTop = target.scrollHeight
      else if (view.position) restoreTimelinePosition(target,view,view.position)
      view.jump.hidden = timelineAtEnd(target)
    }
  }
})
const exchangeKinds = {assignment:translate("派单"),report:translate("回报"),peer:translate("成员往来"),response:translate("回信"),notice:translate("来信")}
function displayPrompt(m) {
  if (language!=='en' || m.kind!=='prompt' || !m.threadId || !m.text?.startsWith('目标  ')) return m
  const order=project.coordination?.orders.find(o=>o.messageId===m.id && o.threadId===m.threadId)
  return order ? {...m,text:assignmentLabel(m.text,order.job)} : m
}
function exchangeEntry(m, childId) {
  const x = m.exchange
  const template = document.createElement('template')
  const kind = exchangeKinds[x.kind] || translate("内信")
  const state = m.cancelling ? 'stopping' : x.status || m.delivery || m.reportStatus
  const label = m.stale ? translate("已过期") : m.cancelling ? translate("停止中") : ['report','assignment','peer'].includes(x.kind) && state==='cancelled' ? translate("已取消")
    : taskLabels[state] || noticeLabels[state] || kind
  const from = x.from || translate("成员"), to = x.to || translate("成员")
  const direction = from + ' → ' + to
  const notice = !m.threadId && ['notice','response'].includes(x.kind)
  const projected = Boolean(childId && notice)
  const traceChild = projected ? '' : x.threadId
  const trace = notice ? m.id :
    project.messages.find(item => item.threadId === traceChild && item.id === x.messageId && (item.id !== m.id || !childId))?.id ||
    project.messages.find(item => item.threadId === traceChild && item.id === x.runId && item.id !== m.id)?.id
  const canTrace = projected || (project.threads.some(thread => thread.id === traceChild) && (!childId || trace))
  const traceLabel = projected ? (project.lead?.active ? translate("在派单详情定位原文") : translate("在中栏定位原文")) : trace ? translate("在子会话中定位") : translate("打开子会话")
  const expandedKey = draftKey('exchange:' + m.id)
  const expanded = sessionStorage.getItem(expandedKey) === '1'
  const canCancel = !projected && m.kind === 'prompt' && m.id === x.messageId &&
    (m.delivery === 'scheduled' || (!m.threadId && ['queued','waiting'].includes(m.delivery)))
  template.innerHTML = `<article class="exchange-entry" data-entry="${esc(m.id)}">
    <div class="exchange-row">
      <button type="button" class="exchange-toggle" aria-expanded="${expanded}" title="${esc(direction + ' · ' + kind)}">
        ${icon('down')}<span class="truncate">${esc(direction)}</span>
        <span class="exchange-status truncate" data-status="${esc(m.stale ? 'stale' : state)}">${esc(label)}</span>${stamp(m.createdAt)}
      </button>
      ${canTrace ? `<button type="button" class="icon" data-action="result" data-id="${esc(projectId)}"
        data-child="${esc(traceChild)}" data-entry="${esc(trace)}" ${projected ? 'data-keep-thread' : ''}
        title="${traceLabel}" aria-label="${traceLabel}">${icon('thread')}</button>` : ''}
      ${canCancel ? `<button type="button" class="exchange-link" data-action="cancel-coordinator" data-id="${esc(m.id)}">${translate("撤回")}</button>` : ''}
    </div>
    <div class="exchange-body" ${expanded ? '' : 'hidden'}>
      ${m.error ? `<p class="delivery-error">${esc(m.error)}</p>` : ''}
      <div class="rich-message"></div>
      <div class="exchange-links">
        ${button('copy','copy',translate("复制原文"),m.id)}
        ${x.taskId ? `<button type="button" class="exchange-link" data-action="brief-task" data-id="${esc(x.taskId)}">
          ${translate("{0}查看任务与交付", icon('board'))}</button>` : ''}
        ${x.version != null ? `<span>${translate("要求 v{0}", esc(x.version))}</span>` : ''}
        ${x.attempt != null ? `<span>${translate("第 {0} 次派发", esc(x.attempt))}</span>` : ''}
      </div>
    </div>
  </article>`
  const entry = template.content.firstElementChild
  const body = entry.querySelector('.exchange-body')
  const content = body.querySelector('.rich-message')
  if (m.batchReply) {
    renderBatchReply(content, m.batchReply)
    const original = document.createElement('details')
    const summary = document.createElement('summary')
    summary.textContent = translate("查看原文")
    original.append(summary,renderMessage(m))
    content.append(original)
  } else content.append(renderMessage(displayPrompt(m)))
  entry.querySelector('.exchange-toggle').onclick = event => {
    body.hidden = !body.hidden
    event.currentTarget.setAttribute('aria-expanded', String(!body.hidden))
    if (body.hidden) sessionStorage.removeItem(expandedKey)
    else sessionStorage.setItem(expandedKey,'1')
    timelineViews.get(entry.parentElement)?.remember()
  }
  return entry
}
function feedEntry(m, childId) {
  const template = document.createElement('template')
  if (m.kind === 'activity') {
    template.innerHTML = `<article class="activity-entry" data-entry="${esc(m.id)}">
      <details class="activity-details">
        <summary class="activity-summary">${icon('down')}<span><span class="activity-state"></span><span class="activity-elapsed" aria-live="off"></span></span></summary>
        <ol class="activity-steps" role="list"></ol>
      </details>
    </article>`
    updateActivityEntry(template.content.firstElementChild, m.activity, undefined, Boolean(m.exchange && !m.threadId))
  } else if (isConversationEntry(m)) {
    if (m.exchange) return exchangeEntry(m,childId)
    const prompt = m.kind === 'prompt'
    const reply = m.kind === 'reply' || m.kind === 'report'
    const desktop = m.source === 'desktop'
    const providerId = m.threadId || m.reportStatus ? externalProvider(m) : ''
    const provider = cliProviders[providerId] || childProviders[providerId] ||
      (m.reportStatus ? cliProviders['claude-cli'] : project.coordinator?.managed && !desktop ? 'Codex Coordinator' : 'Codex Desktop')
    const inbound = prompt && Object.hasOwn(childProviders, m.sender)
    const session = m.sessionName && m.sessionName!==provider ? provider + ' · ' + (isCli(m)?cliSessionLabel(m.sessionName):m.sessionName) : provider
    const author = m.progress ? (m.legacy?translate("成员 · 旧进度摘要"):translate("成员 · 进度")) : m.source==='lead' ? (prompt?translate("我"):'Coordinator') : m.reportStatus ? session +
      (m.reportStatus === 'answered' ? translate(" · 任务回报") : translate(" · 状态通知")) : reply ? (providerId ? provider : 'Codex')
      : inbound ? [childProviders[m.sender] + translate(" 主动来信"), m.senderTitle].filter(Boolean).join(' · ')
      : prompt && m.sender === 'coordinator' ? 'Coordinator'
      : prompt && desktop ? (providerId ? translate("我 · ") + provider : translate("我 · Desktop")) : translate("我")
    const delivery = Object.hasOwn(deliveryLabels, m.delivery) ? m.delivery : 'unknown'
    const deliveryLabel = isCli(m) && delivery==='running' ? translate("执行中") : providerId && delivery === 'running' ? provider + translate(" 处理中")
      : providerId && delivery === 'cancelled' ? translate("已取消")
      : providerId === 'antigravity' && delivery === 'queued' ? translate("等待 Antigravity Desktop 会话") : deliveryLabels[delivery]
    const sent = prompt && m.source!=='lead' && (!desktop || m.delivery)
    const reportTag = m.stale ? translate("过期回报 · 仅供参考") : m.reportStatus && !m.taskId ? translate("旧版回报 · 未关联任务")
      : m.taskId && m.taskVersion != null ? translate("任务要求 v{0}", m.taskVersion) : ''
    const collapsible = !reply && !inbound
    const expanded = collapsible && expandedMessages.has(messageKey(m.id))
    template.innerHTML = `<article class="note${reply ? ' reply' : ''}${desktop ? ' desktop-message' : ''}" data-entry="${esc(m.id)}">
      <div class="line entry-meta"><strong class="truncate" title="${esc(m.source==='lead' ? m.sessionName || author : reply || (desktop && !inbound) ? session : author)}">${esc(author)}</strong>${stamp(m.createdAt)}${button('copy','copy',translate("复制原文"),m.id)}
        ${collapsible ? `<button type="button" class="message-toggle" data-action="toggle-message" data-id="${esc(m.id)}" aria-expanded="${expanded}" hidden>${expanded ? translate("收起") : translate("展开")}</button>` : ''}
      </div>
      ${reportTag ? `<span class="report-tag${m.stale ? ' stale' : ''}">${esc(reportTag)}</span>` : ''}
      <div class="bubble rich-message"></div>
      ${childId && m.questionOpen ? `<button class="exchange-link" type="button" data-action="reply-member-question"
        data-id="${esc(m.id)}">${translate("回复此问题")}</button>` : ''}
      ${sent ? `<div class="delivery" data-delivery="${delivery}">
        <span class="truncate" title="${esc(session)}">${esc(session)}</span>
        <span>${deliveryLabel}</span>
        ${delivery === 'scheduled' || ((delivery === 'waiting' || delivery === 'queued') && !m.threadId) ? `<button type="button" data-action="cancel-coordinator" data-id="${esc(m.id)}">${translate("撤回")}</button>` : ''}
        ${delivery==='unknown' && m.source==='member-chat' && m.threadId && isCli(m) ? `<button type="button" data-action="resolve-chat" data-id="${esc(m.id)}">${translate("核对中断")}</button>` : ''}
      </div>` : ''}
      ${sent && m.error ? `<p class="delivery-error">${esc(m.error)}</p>` : ''}
    </article>`
    const bubble = template.content.querySelector('.rich-message')
    if (m.detail?.clarification?.answer) bubble.append(leadUI.draft.answer(m))
    else if (m.batchReply) renderBatchReply(bubble, m.batchReply)
    else if (m.batchReport) {
      bubble.innerHTML = `<button type="button" class="batch-report" data-action="brief-task" data-id="${esc(m.taskId)}">${translate("{0}查看交付与验收", icon('board'))}</button>`
    } else if(m.body) void loadMemberBody(bubble,m,projectId)
    else {
      if(isCli(m) && m.kind==='reply' && (/^【回复过长/u.test(m.text) || m.text.length===100000))
        bubble.append(document.createTextNode(translate("旧记录可能仅有节选，无法恢复缺失正文。")))
      bubble.append(renderMessage(displayPrompt(m)))
      memberTexts.set(bubble,m.text)
    }
    if (collapsible) bubble.querySelector('.message-plain').toggleAttribute('data-collapsed', !expanded)
  } else {
    const t = project.threads.find(t => t.id === m.threadId)
    template.innerHTML = `<article class="event" data-entry="${esc(m.id)}">
      ${t ? `<button data-action="thread" data-id="${esc(t.id)}">${status(t)}<small>${verbs[m.kind]}</small>${text(t.title)}${icon('back')}</button>` : text(m.text)}
      ${stamp(m.createdAt)}
    </article>`
  }
  return template.content.firstElementChild
}
const feedEntries = new WeakMap()
const timelineViews = new WeakMap()
const timelineAtEnd = el => el.scrollHeight - el.scrollTop - el.clientHeight <= 3
let reloadFocus = JSON.parse(sessionStorage.getItem('composer-focus'))
sessionStorage.removeItem('composer-focus')
window.addEventListener('pagehide',()=>{
  const area = document.activeElement
  if (area?.matches('.composer textarea') && area.form.dataset.draft) {
    sessionStorage.setItem('composer-focus',JSON.stringify({
      key:area.form.dataset.draft,start:area.selectionStart,end:area.selectionEnd,
    }))
  }
})
function positionInTimeline(el, remaining) {
  const viewportTop = el.getBoundingClientRect().top
  let low = 0, high = el.children.length
  // Find the first visible message without measuring the entire history.
  while (low < high) {
    const middle = (low + high) >>> 1
    if (el.children[middle].getBoundingClientRect().bottom <= viewportTop) low = middle + 1
    else high = middle
  }
  while (remaining && low < el.children.length && !remaining.has(el.children[low].dataset.entry)) low++
  const anchor = el.children[low]
  return {following:timelineAtEnd(el), top:el.scrollTop, id:anchor?.dataset.entry, width:el.clientWidth,
    offset:anchor ? anchor.getBoundingClientRect().top - viewportTop : 0}
}
function timelineView(el) {
  if (timelineViews.has(el)) return timelineViews.get(el)
  const frame = document.createElement('div')
  frame.className = 'timeline-frame'
  const jump = document.createElement('button')
  jump.type = 'button'
  jump.className = 'timeline-latest'
  jump.hidden = true
  jump.title = jump.ariaLabel = translate("回到底部")
  jump.innerHTML = icon('down')
  el.before(frame)
  frame.append(el,jump)
  const view = {jump,following:true}
  timelineViews.set(el,view)
  view.remember = () => {
    if (!view.key || !el.clientHeight || view.deferred) return
    // Layout may clamp scrollTop before ResizeObserver delivers a width
    // change. Keep the old visible entry until it can be restored.
    if (!view.following && view.position?.width && view.position.width!==el.clientWidth) return
    const position = positionInTimeline(el)
    view.position = position
    view.following = position.following
    jump.hidden = position.following
    sessionStorage.setItem(view.key,JSON.stringify(position))
  }
  el.addEventListener('scroll',view.remember,{passive:true})
  jump.onclick = () => {
    view.following = true
    el.scrollTop = el.scrollHeight
    view.remember()
  }
  return view
}
function restoreTimelinePosition(el, view, position, preserveScroll = false) {
  view.following = position.following
  if (!el.clientHeight) {
    view.deferred = position
    return
  }
  view.deferred = null
  const anchor = feedEntries.get(el)?.get(position.id)?.node
  if (position.following && !preserveScroll) el.scrollTop = el.scrollHeight
  else if (anchor) {
    const rect = anchor.getBoundingClientRect()
    const offset = Math.max(1-rect.height,position.offset)
    el.scrollTop += rect.top - el.getBoundingClientRect().top - offset
  }
  else el.scrollTop = position.top
  view.position = positionInTimeline(el)
  view.jump.hidden = timelineAtEnd(el)
}
function needsUpdate(message, before) {
  return message.body?.version!==before.body?.version || message.questionOpen!==before.questionOpen || JSON.stringify(message.detail)!==JSON.stringify(before.detail) || message.kind !== before.kind || message.reportStatus !== before.reportStatus || message.source !== before.source || message.sender !== before.sender ||
    message.senderTitle !== before.senderTitle || message.taskId !== before.taskId || message.taskVersion !== before.taskVersion || message.stale !== before.stale ||
    message.provider !== before.provider || message.createdAt !== before.createdAt ||
    message.cancelling !== before.cancelling || message.delivery !== before.delivery || message.error !== before.error || message.sessionName !== before.sessionName ||
    message.batchReply?.status !== before.batchReply?.status || message.batchReport !== before.batchReport ||
    message.text !== before.text || JSON.stringify(message.attachments) !== JSON.stringify(before.attachments) ||
    JSON.stringify(message.media) !== JSON.stringify(before.media) ||
    JSON.stringify(message.exchange) !== JSON.stringify(before.exchange)
}
// A turn can contain several identical buttons. Never carry a pending
// keystroke over to a different order when a status update removes one.
function matchingControl(replacement, old) {
  if (old.dataset.action) return [...replacement.querySelectorAll('[data-action]')].find(button =>
    !button.disabled && ['action','id','child','entry'].every(key=>button.dataset[key]===old.dataset[key]) &&
    button.closest('[data-order]')?.dataset.order===old.closest('[data-order]')?.dataset.order)
  if (old.matches('.exchange-toggle')) return replacement.querySelector('.exchange-toggle')
  if (old.matches('summary')) {
    const key=old.parentElement.dataset.record
    if (key) return replacement.querySelector(`details[data-record="${CSS.escape(key)}"] > summary`)
  }
}
function feed(el, entries, preserveScroll = false, childId = '') {
  if (!feedEntries.has(el)) messageSizes.observe(el)
  const view = timelineView(el)
  const key = draftKey('timeline:' + (childId || (project.lead?.active ? project.lead.conversation : '')))
  const sameView = view.key === key
  const previous = sameView ? feedEntries.get(el) || new Map() : new Map()
  const next = new Map()
  for (const message of entries) {
    if (!next.has(message.id)) next.set(message.id, message)
  }

  const reflow = !view.following && view.position?.width && view.position.width!==el.clientWidth
  const position = (sameView && el.clientHeight ? view.deferred || (reflow ? view.position : positionInTimeline(el,next))
    : JSON.parse(sessionStorage.getItem(key))) || {following:true,top:0}
  view.key = key
  view.following = position.following
  for (const item of Array.from(el.children)) {
    if (!sameView || !next.has(item.dataset.entry)) item.remove()
  }
  let cursor = el.firstElementChild
  let focus
  const toggles = []
  for (const [id, message] of next) {
    const before = previous.get(id)
    let item = before?.node
    if (item && message.kind === 'activity' && before.message.kind === 'activity') {
      updateActivityEntry(item, message.activity, before.message.activity, Boolean(message.exchange && !message.threadId))
    } else if (!item || needsUpdate(message, before.message)) {
      const replacement = feedEntry(message,childId)
      if (item?.contains(document.activeElement)) focus = matchingControl(replacement,document.activeElement)
      if (item === cursor) cursor = item.nextElementSibling
      item?.remove()
      item = replacement
    }
    if (item !== cursor) el.insertBefore(item, cursor)
    if (item !== before?.node) toggles.push(...item.querySelectorAll('.message-toggle'))
    cursor = item.nextElementSibling
    next.set(id, {message, node: item})
  }
  updateMessageToggles(toggles)
  feedEntries.set(el, next)
  restoreTimelinePosition(el,view,position,preserveScroll)
  focus?.focus({preventScroll:true})
  if (reloadFocus && !sameView) {
    const draft = el.parentElement.parentElement.querySelector('.composer textarea')
    if (draft?.form.dataset.draft === reloadFocus.key && draft.getClientRects().length) {
      draft.focus({preventScroll:true})
      draft.setSelectionRange(reloadFocus.start,reloadFocus.end)
      reloadFocus = null
    }
  }
}
function composer(el, id = '') {
  const dest = project.threads.find(t => t.id === target)
  const main = !id
  const lead=main && !dest && project.lead?.active ? project.lead : null
  const coordinator = main && !lead && !dest ? project.coordinator : null
  const thread = main ? null : project.threads.find(t => t.id === id)
  const sessionId = externalSession(thread)
  const provider = externalProvider(thread)
  const managed = isCli(thread)
  const providerName = cliProviders[provider] || childProviders[provider]
  const handoff = leadHandoff(project)
  const originalDelivery = coordinator && handoff?.role==='coordinator' ||
    thread && handoff?.role==='member' && handoff.threadId===id
  const setupDraft = main && !dest && stagesLeadDraft(project)
  const key = setupDraft ? draftKey('setup') : lead ? draftKey('lead:'+lead.conversation) : main && project.coordinator
    ? draftKey(dest ? 'target:' + dest.id : 'coordinator:' + coordinator.id)
    : draftKey(managed ? id + ':' + provider : sessionId ? id + ':' + provider + ':' + sessionId : id)
  if (el.dataset.key !== key) {
    if (lead && hasLeadFlow(project)) moveSetupDraft(key)
    el.dataset.key = key
    el.innerHTML = `
      <form class="composer" data-thread="${id}">
        <div class="target"></div>
        ${lead ? leadUI.draft.banner : ''}
        <div class="draft-images"></div>
        <textarea rows="2" maxlength="32000" aria-label="${main ? translate("Coordinator 消息") : translate("子会话消息")}"></textarea>
        ${setupDraft ? `<p class="setup-draft-status" id="setup-draft-status">${translate("草稿保存在此标签页。设置后可手动发送。")}</p>` : ''}
        ${lead || managed ? `<div data-outbox-note hidden><div class="delivery"><span role="status"></span><span hidden><button type="button">${translate("取回草稿")}</button></span></div></div>` : ''}
        <div class="tools">
          ${main && !setupDraft ? button('mention','at',translate("指定子会话")) + '<span class="rule"></span>' : ''}
          ${setupDraft ? `<button type="button" class="primary" data-action="lead-setup" aria-haspopup="dialog">${translate("设置自建 Coordinator")}</button>
            <button type="button" class="setup-notes" data-action="local-notes">${translate("仅记笔记")}</button>`
          : main ? `<button type="button" class="mode" data-action="coordinators" aria-haspopup="dialog"></button>`
            : managed ? `<button type="button" class="mode" data-action="cli-settings" aria-label="${translate("设置成员模型")}" aria-haspopup="dialog"></button>
               <button type="button" class="send-option member-stop" data-action="stop-member" hidden>${translate("停止")}</button>`
            : `<button type="button" class="mode" data-action="thread-sessions" data-id="${esc(id)}" aria-haspopup="dialog"></button>`}
          ${lead ? leadUI.draft.tools : ''}
          ${coordinator ? `<button class="send-option steer" type="submit" value="steer" title="${translate("立即补充到 Codex 当前轮 · Ctrl + Enter")}">${translate("插话")}</button>
            <button class="send-option explicit-queue" type="submit" value="queue" title="${translate("按序排队，等当前轮结束再发送")}">${translate("排队")}</button>` : ''}
          <button ${setupDraft ? 'hidden' : ''} class="send${lead || coordinator || sessionId ? ' queue' : ''}" type="submit" value="queue">${lead || coordinator || sessionId ? `<span>${translate("排队")}</span>` : ''}${icon('arrow')}</button>
        </div>
      </form>`
    el.querySelector('textarea').value = sessionStorage.getItem(key) || ''
  }
  const area = el.querySelector('textarea')
  area.placeholder = setupDraft ? translate("先写下项目目标或想法…") : lead ? (lead.modelMissing?translate("请先更换模型或等级，消息将在本机排队…"):!lead.connected?translate("原账号未连接，发送后将在本机排队…"):
    lead.hold?translate("队列暂停中，消息将在本机排队…"):translate("告诉 Coordinator 目标，或继续讨论正在进行的任务…")+(lead.imageInput?translate("（可粘贴图片）"):'')) : main && coordinator ? coordinator.managed
    ? translate("告诉 Coordinator 目标和验收条件，也可以请它分派子任务…")
    : translate("发给 Codex Desktop，输入 @ 指定本地子会话…")
    : main && !dest ? translate("记录想法或任务，输入 @ 指定子会话…")
    : managed && project.messages.some(m=>m.threadId===id && m.questionOpen)
      ? translate("直接和成员交谈。要回答待回复的问题，请点击「回复此问题」。")
    : managed ? (thread.lastDelivery === 'running' ? translate("直接留言，当前轮结束后发送…") : thread.execution === 'workspace' ? translate("与成员对话，继续使用原工作副本…") : thread.execution === 'research' ? translate("继续调研原提交，只读，不运行测试…") : translate("直接发给这个成员，仅在此会话显示…"))
    : sessionId ? translate("发给 {0}，可粘贴图片…", providerName) : translate("写给这个子会话，可粘贴图片…")
  const form = area.form
  const pictureKey = lead ? key+':pictures:'+JSON.stringify([project.coordinator?.id,lead.provider,lead.profileId,lead.model]) : key
  const previousPictures = form.dataset.pictureDraft
  form.dataset.draft = key
  form.dataset.pictureDraft = pictureKey
  form.toggleAttribute('data-setup-draft', setupDraft)
  if (setupDraft) area.setAttribute('aria-describedby','setup-draft-status')
  if (previousPictures!==pictureKey) {
    showPictures(form)
    if (previousPictures && draftImages.count(previousPictures)) notify(translate("图片草稿已保留在原模型。"))
  }
  form.dataset.lead=lead?.conversation || ''
  form.dataset.leadVersion = lead?.version ?? ''
  form.dataset.coordinator = coordinator?.id || ''
  form.dataset.roleVersion = originalDelivery ? String(project.lead.version) : ''
  form.dataset.externalSession = sessionId || ''
  form.dataset.externalProvider = provider
  if (lead || managed) bindTextOutbox(form,lead,thread)
  const send = form.querySelector('.send')
  if (managed) {
    const busy = thread.lastDelivery === 'running'
    send.firstElementChild.textContent = busy ? translate("排队") : translate("发送")
    const stop = form.querySelector('.member-stop')
    const current = project.messages.findLast(m => m.threadId === id && m.kind === 'prompt' && m.delivery === 'running')
    stop.hidden = !current
    stop.dataset.id = current?.id || ''
    stop.textContent = current?.cancelling ? translate("停止中") : translate("停止")
    stop.disabled = Boolean(current?.cancelling)
  }
  if(lead) {
    const queue=!lead.connected || lead.hold || project.coordination.projectPause || project.coordination.turns.some(t=>t.status==='running'||t.status==='queued')
    send.firstElementChild.textContent=queue?translate("排队"):translate("发送")
  }
  const automatic = coordinator && projectMode(project) === 'create'
  if (coordinator) {
    const steer = form.querySelector('.steer')
    const queue = form.querySelector('.explicit-queue')
    if (document.activeElement === (automatic ? steer : queue)) send.focus({preventScroll:true})
    steer.hidden = Boolean(automatic)
    queue.hidden = !automatic
    send.value = automatic ? 'auto' : 'queue'
    const action = automatic ? translate("发送") : translate("排队")
    if (send.firstElementChild.textContent !== action) send.firstElementChild.textContent = action
  }
  const coordinatorLabel = coordinator?.managed ? 'Codex Coordinator' : 'Codex Desktop'
  send.setAttribute('aria-label', lead ? translate("发送给 Coordinator") : coordinator ? (automatic ? translate("发送给 ") : translate("排队发给 ")) + coordinatorLabel
    : managed ? translate("直接发给 ") + providerName : sessionId ? translate("排队发给 ") + providerName : translate("保存消息"))
  updateSendButton(area)
  if (main) leadUI?.draft.compose(form,project,{update:updateComposer,updateSend:updateSendButton,
    escape:esc,dialog,notify,send:leadAction},textOutboxes.get(form.dataset.outbox)?.draft)
  if (setupDraft) return
  const mode = form.querySelector('.mode')
  if (main) mode.dataset.action = handoff?.role==='coordinator' ? 'coordinator-handoff'
    : lead || hasLeadFlow(project) && !coordinator && !dest ? 'lead-setup' : 'coordinators'
  if (!main) mode.disabled = handoff?.threadId===id
  const label = lead ? leadUI.leadName(lead) : coordinator ? coordinatorName(coordinator)
    : managed ? providerName + ' · ' + cliChoice(thread) : sessionId ? providerName + ' · ' + (thread.sessionName || sessionId.slice(-8)) : translate("本地记录")
  if (mode.title !== label) {
    mode.title = label
    mode.innerHTML = `${icon('pc')}${text(label)}${icon('down')}`
  }
  mode.classList.toggle('bound', Boolean(lead || coordinator || sessionId))
  if (main) el.querySelector('.target').innerHTML = dest
    ? `<button type="button" data-action="unmention" title="${translate("取消指定子会话")}">@${text(dest.title)}${icon('x')}</button>` : ''
}
function updateSendButton(area) {
  const form = area.form
  const {draft, pictureDraft, coordinator, externalSession: sessionId, externalProvider: provider, thread} = form.dataset
  const status = sessionId ? childConnection(project.threads.find(t => t.id === thread)) : null
  const send = form.querySelector('.send')
  send.disabled = form.hasAttribute('data-listening') || form.hasAttribute('data-setup-draft') || (!area.value.trim() && !draftImages.count(pictureDraft)) || sendingDrafts.has(draft) || pendingPastes.has(pictureDraft)
  form.querySelectorAll('.send-option[type=submit]').forEach(button => {button.disabled = send.disabled})
  send.title = form.dataset.lead ? translate("Enter 发送，忙时按顺序排队。Shift + Enter 换行") : isCli({provider}) ? translate("直接对话，忙时按序排队。设置在下一轮生效。") : status?.online === false ? translate("{0} 恢复并空闲后自动发送，可撤回", childProviders[provider])
    : send.value === 'auto' ? translate("Enter 优先插话，当前轮无法接收时排队。Ctrl + Enter 只插话，Shift + Enter 换行")
      : coordinator || sessionId ? translate("Enter 排队发送，Shift + Enter 换行") : translate("Enter 保存，Shift + Enter 换行")
}
function updateComposer(area) {
  leadUI?.draft.changed(area.form)
  updateSendButton(area)
  const {draft,pictureDraft,outbox:key,binding} = area.form.dataset
  if (area.value) sessionStorage.setItem(draft,area.value)
  else sessionStorage.removeItem(draft)
  const outbox = textOutboxes.get(key)
  if (outbox) {
    const pictures=draftImages.count(pictureDraft)
    outbox.draft = area.value || pictures ? {draft,binding,text:area.value,pictureDraft,pictures,...draftProtection(area.form)} : null
    saveTextOutbox(outbox)
  }
}

// Keep the discussion intent attached to the text, even across a lost
// response or a change of model. Never restore it as a dispatch request.
function draftProtection(form) {
  return form.dataset.lead ? leadUI.draft.intent(form) : {}
}

function saveTextOutbox(outbox) {
  if (textOutboxes.get(outbox.key)!==outbox) return
  // Reloading is never an instruction to send. Even an in-flight send can
  // have committed before its response was lost.
  // Image bytes are never written to the tab store. Only their count is
  // kept, so a reloaded draft can say that its pictures are missing.
  const items = outbox.items.map(({text,status,clarification,clarifyFrom,replaceDraft,unbound,images,pictures,pictureDraft})=>
    ({text,status,clarification,clarifyFrom,replaceDraft,unbound,pictureDraft,pictures:images?.length||pictures}))
  try {
    if (items.length || outbox.draft) sessionStorage.setItem(outbox.key,JSON.stringify({items,draft:outbox.draft,account:outbox.account}))
    else sessionStorage.removeItem(outbox.key)
  } catch { /* An unavailable browser store leaves the current tab's outbox intact. */ }
}

function showTextOutbox(form, outbox) {
  const note = form.querySelector('[data-outbox-note]')
  const [status,recovery] = note.firstElementChild.children
  const button = recovery.firstElementChild
  const counts = {queued:0,sending:0,draft:0,unknown:0}
  for (const item of outbox.items) counts[item.status]++
  const otherModel = outbox.items.filter(item=>item.pictureDraft && item.pictureDraft!==form.dataset.pictureDraft)
    .filter(item=>item.status==='draft' || item.status==='unknown').length
  status.textContent = [counts.sending?translate("正在发送"):'',counts.queued?counts.queued+translate(" 条本机待发"):'',
    counts.unknown?counts.unknown+translate(" 条发送结果待核对"):'',counts.draft?counts.draft+translate(" 条草稿待取回"):'',otherModel?otherModel+translate(" 条图文草稿请切回原模型取回"):''].filter(Boolean).join(' · ')
  note.firstElementChild.hidden = !status.textContent
  note.hidden = !status.textContent && !note.querySelector('.previous-drafts')
  const saved = outbox.items.find(item=>(item.status==='draft' || item.status==='unknown') &&
    (!item.pictureDraft || item.pictureDraft===form.dataset.pictureDraft))
  recovery.hidden = !saved
  button.textContent = saved?.status==='unknown'?translate("取回待核对原文"):translate("取回草稿")
  if (saved?.unbound) button.textContent=translate("核对旧版草稿")
  button.onclick = () => {
    if (!saved) return
    if (saved.unbound) {
      dialog(translate("旧版草稿"),`<p>${translate("无法核实原账号或发送结果。请在原会话核对，需要时手动复制。")}</p><div class="draft-original">`+
        esc(saved.text)+'</div>',translate("已核对，移出待取回"),()=>{
          outbox.items.splice(outbox.items.indexOf(saved),1)
          saveTextOutbox(outbox)
          showTextOutbox(form,outbox)
        })
      return
    }
    const area = form.querySelector('textarea')
    if (sendingDrafts.has(form.dataset.draft) || pendingPastes.has(form.dataset.pictureDraft)) return
    const pictureDraft=form.dataset.pictureDraft
    const currentImages=draftImages.take(pictureDraft)
    if (area.value || currentImages.length) outbox.items.push({text:area.value,status:'draft',pictureDraft,
      images:currentImages,...draftProtection(form)})
    outbox.items.splice(outbox.items.indexOf(saved),1)
    area.value = saved.text
    if (form.dataset.lead) leadUI.draft.restore(form,saved)
    if (saved.images?.length) draftImages.restore(pictureDraft,saved.images)
    else if (saved.pictures) notify(translate("这条原稿的图片已随页面刷新清除，请重新粘贴。"))
    outbox.imageRetry=saved.status==='unknown' && saved.images?.length ? saved.data : undefined
    showPictures(form)
    updateComposer(area)
    showTextOutbox(form,outbox)
    area.focus()
    if (saved.status==='unknown') notify(outbox.imageRetry?translate("同一会话重发未改动的图文时将沿用原请求编号。"):translate("请先在原会话核对发送结果，再决定是否发送取回的原文。"))
  }
}

// Returning to an account starts a fresh conversation. Prior text can be
// inspected only within its original project, Coordinator and model account.
// It never becomes part of the new outbox or its send/retry actions.
function draftAccount(p) {
  const lead = p?.lead
  if (lead?.active && lead.provider && lead.profileId && p.coordinator?.id) {
    return JSON.stringify([p.id,p.coordinator.id,lead.provider,lead.profileId])
  }
}

function previousDrafts(outbox) {
  if (!outbox.account || draftAccount(project)!==outbox.account) return []
  const prefix = draftKey('outbox:lead:')
  const keys = new Set(textOutboxes.keys())
  try { for (const key of Object.keys(sessionStorage)) keys.add(key) } catch { /* In-memory drafts remain available. */ }
  const entries = []
  for (const key of keys) {
    if (key===outbox.key || !key.startsWith(prefix)) continue
    let saved = textOutboxes.get(key)
    if (!saved) {
      try { saved = JSON.parse(sessionStorage.getItem(key)) } catch { continue }
    }
    if (saved?.account!==outbox.account || !Array.isArray(saved.items)) continue
    for (const item of [...saved.items,saved.draft]) {
      if (item?.unbound || typeof item?.text!=='string' || !(item.text || item.pictures || item.images?.length)) continue
      entries.push({...item,images:item.images??draftImages.list(item.pictureDraft)})
    }
  }
  return entries
}

function offerPreviousDrafts(form,outbox) {
  if (!previousDrafts(outbox).length) return
  const note = form.querySelector('[data-outbox-note]')
  const row = document.createElement('div')
  row.className = 'delivery previous-drafts'
  row.innerHTML = `<button type="button" aria-haspopup="dialog">${translate("核对原会话草稿")}</button>`
  row.firstChild.onclick = () => {
    if (!form.isConnected || form.dataset.lead!==project.lead?.conversation) return
    const entries = previousDrafts(outbox)
    if (!entries.length) {
      row.remove()
      showTextOutbox(form,outbox)
      return
    }
    dialog(translate("原会话草稿"),`<p data-prior-drafts>${translate("本标签页中同一账号的旧稿。请先核对发送结果，按需手动复制。")}</p>`+
      entries.map(item=>{
        const status = ['queued','sending','unknown'].includes(item.status)?translate("发送结果待核对"):translate("未发送")
        const kind = item.clarification==='reframe'?translate("找术语"):item.clarification?translate("复述确认"):translate("普通消息")
        const pictures = item.images.length
          ? '<div class="draft-images">'+item.images.map(entry=>`<img alt="${translate("原会话草稿图片")}" src="${esc(entry.url)}">`).join('')+'</div>'
          : item.pictures ? `<p>${translate("原草稿的图片已随页面刷新清除。")}</p>` : ''
        return '<p>'+status+' · '+kind+'</p><div class="draft-original">'+esc(item.text)+'</div>'+pictures
      }).join(''))
  }
  note.append(row)
}

function bindTextOutbox(form, lead, thread) {
  // An account change starts a fresh model conversation. Keep recoverable
  // text in the original conversation's tab, including unacknowledged sends.
  const key = draftKey('outbox:'+(thread?.id ?? 'lead:'+lead.conversation))
  let outbox = textOutboxes.get(key)
  if (!outbox) {
    let saved = {}
    try {
      saved = JSON.parse(sessionStorage.getItem(key)) || {}
      // Before discussion mode, pre-upgrade pending sends used a project
      // key. They have no proven recipient. Never forward them on reload.
      const legacyKey = lead && draftKey('outbox:lead')
      const legacy = legacyKey && JSON.parse(sessionStorage.getItem(legacyKey))
      if (legacy) {
        const prior = JSON.parse(legacy.draft?.binding || '[]')[1]
        if (prior===lead.conversation && !saved.draft) saved.draft=legacy.draft
        saved.items=[...(saved.items || []),...(legacy.items || []).map(item=>({...item,unbound:true}))]
        sessionStorage.setItem(key,JSON.stringify(saved))
        sessionStorage.removeItem(legacyKey)
      }
    } catch { /* Ignore invalid saved state. */ }
    const items = (saved.items || []).map(({text,status,clarification,clarifyFrom,replaceDraft,unbound,pictures,pictureDraft})=>
      ({text,clarification,clarifyFrom,replaceDraft,unbound,pictures,pictureDraft,status:status==='sending' || status==='unknown'?'unknown':'draft'}))
    outbox = {key,items,draft:saved.draft,running:false,account:lead?draftAccount(project):undefined}
    textOutboxes.set(key,outbox)
    // An upgraded tab can establish ownership only for the exact conversation currently displayed.
    if (outbox.account && !saved.account && (items.length || outbox.draft)) saveTextOutbox(outbox)
  }
  if (lead && !form.dataset.outbox) offerPreviousDrafts(form,outbox)
  const binding = JSON.stringify([project.coordinator?.id,lead?.conversation,lead?.version,
    externalProvider(thread),externalSession(thread)])
  form.dataset.outbox = key
  form.dataset.binding = binding
  if (outbox.draft && outbox.draft.binding!==binding) {
    const saved = outbox.draft
    const area = form.querySelector('textarea')
    const images=saved.pictureDraft && draftImages.take(saved.pictureDraft)
    outbox.items.push({...saved,status:'draft',images})
    if (sessionStorage.getItem(saved.draft)===saved.text) sessionStorage.removeItem(saved.draft)
    if (form.dataset.draft===saved.draft && area.value===saved.text) area.value = ''
    outbox.draft = null
    saveTextOutbox(outbox)
    showPictures(form)
  }
  showTextOutbox(form,outbox)
}

async function drainTextOutbox(outbox) {
  if (outbox.running) return
  outbox.running = true
  const render = () => {
    saveTextOutbox(outbox)
    const form = app.querySelector(`[data-outbox="${CSS.escape(outbox.key)}"]`)
    if (form) showTextOutbox(form,outbox)
    return form
  }
  for (let item; (item=outbox.items.find(entry=>entry.status==='queued'));) {
    try {
      const p = state?.projects.find(project=>project.id===item.data.projectId)
      const thread = p?.threads.find(thread=>thread.id===item.data.threadId)
      const bound = item.conversation ? p?.lead?.active && p.lead.conversation===item.conversation && p.lead.version===item.data.version
        : thread?.status==='open' && externalProvider(thread)===item.provider && externalSession(thread)===item.data.sessionId
      if (!bound || p.coordinator?.id!==item.owner) throw Error(translate("会话绑定或设置已变化。"))
      item.status = 'sending'
      render()
      const route = item.conversation ? (item.images?.length?'/api/lead/images':'/api/lead') : '/api/action'
      const response = await fetch(route,{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(item.data),
        signal:AbortSignal.timeout(30000),
      })
      const result = await response.json()
      if (!response.ok) {
        if (response.status<500 && response.status!==408) item.status = 'draft'
        throw Error(translateApiError(result.error, translate("工作台暂时无法确认发送。")))
      }
      if (!result.id) throw Error(translate("未收到消息回执。"))
      outbox.items.splice(outbox.items.indexOf(item),1)
      if (item.images) {
        draftImages.release(item.images)
        item.images = undefined
      }
      if (item.clarification) {
        // Only a positive receipt from this tab can advance a locally
        // queued correction. A simultaneous edit in another tab gets a 409.
        for (const queued of outbox.items) {
          if (queued.status==='queued' && queued.binding===item.binding && queued.clarification && queued.clarifyFrom===item.clarifyFrom) {
            queued.clarifyFrom = queued.data.clarifyFrom = result.id
          }
        }
        const draft = outbox.draft
        if (draft?.binding===item.binding && draft.clarification && draft.clarifyFrom===item.clarifyFrom) draft.clarifyFrom=result.id
        const form = render()
        if (form?.dataset.binding===item.binding) leadUI.draft.accepted(form,item,result.id)
      } else render()
      // HTTP acceptance and UI refresh are separate. A delayed refresh must
      // not turn a confirmed send into an automatic retry.
      void refresh().catch(()=>{})
    } catch (issue) {
      if (item.status==='sending') item.status = 'unknown'
      for (const pending of outbox.items) if (pending.status==='queued') pending.status = 'draft'
      if (render()) notify(issue.message+(item.images?.length?translate(" 可从发送框取回图文。"):translate(" 可从发送框取回原文。")))
      break
    }
  }
  outbox.running = false
}
function latestMemberTasks() {
  const latestTasks = new Map()
  for (const task of project.brief?.tasks || []) {
    const previous = latestTasks.get(task.threadId)
    if (!previous || task.updatedAt > previous.updatedAt) latestTasks.set(task.threadId, task)
  }
  return latestTasks
}
function latestMemberDispatches() {
  const orders = new Map(project.coordination?.orders.filter(order=>order.messageId && order.job?.title)
    .map(order=>[order.messageId,order]))
  const latest = new Map()
  if (!orders.size) return latest
  const members = new Map(project.threads.map(thread=>[thread.id,thread]))
  for (const {id,threadId,kind,exchange} of project.messages) {
    if (kind!=='prompt' || exchange?.kind!=='assignment' || exchange.runId!==id || exchange.threadId!==threadId) continue
    const order = orders.get(id)
    const member = members.get(threadId)
    // A later native dispatch may have no separate title, and a Desktop
    // order belongs to the original binding even if the member is reused.
    if (order?.threadId===threadId && member && (order.job.mode!=='desktop' ||
      (order.targetSession===member.sessionId && order.job.agent===member.provider))) latest.set(threadId,order)
    else latest.delete(threadId)
  }
  return latest
}
function shortPreview(text, limit) {
  const characters = Array.from(text.replace(/\s+/gu,' ').trim())
  return characters.length>limit ? characters.slice(0,limit).join('').trimEnd()+'…' : characters.join('')
}
function markdownPreview(token) {
  switch (token.type) {
    case 'table': return [token.header,...token.rows].map(row=>
      row.map(cell=>cell.tokens.map(markdownPreview).join('')).join(' ')).join(' ')
    case 'list': return token.items.map(markdownPreview).join(' ')
    case 'list_item': case 'blockquote': return token.tokens.map(markdownPreview).join(' ')
    case 'image': return token.text || translate("[图片]")
    case 'br': return ' '
    case 'html': case 'def': return ''
    case 'text': return token.tokens?.map(markdownPreview).join('') ??
      token.text.replace(/\*\*([^\s*][^*\r\n]*?[：:])\*\*(?=[\p{L}\p{N}])/gu,'$1')
    default: return token.tokens?.map(markdownPreview).join('') ?? token.text ?? ''
  }
}
const replyPreviews = new WeakMap()
function replyPreview(message) {
  if (replyPreviews.has(message)) return replyPreviews.get(message)
  let result = ''
  // Read Markdown tokens as text. Rendering markup or attachments here can
  // start image requests even before the conversation opens.
  if (message.text && globalThis.marked?.lexer) {
    try { result = shortPreview(globalThis.marked.lexer(message.text,{gfm:true}).map(markdownPreview).join(' '),100) } catch {}
  }
  result ||= message.attachments?.length ? translate("[图片]") : message.text ? translate("成员已回复") : ''
  replyPreviews.set(message,result)
  return result
}
const memberLabels = {
  working:translate("正在工作"), idle:translate("空闲"), waiting_user:translate("等你回复"), waiting_peer:translate("等待成员"), blocked:translate("受阻"), archived:translate("已归档")
}
function memberState(t) {
  if (Object.hasOwn(memberLabels, t.lifecycle)) return t.lifecycle
  if (t.status === 'done') return 'archived'
  if (runningChildren.has(t.id) || t.lastDelivery === 'running') return 'working'
  if (['failed','unknown'].includes(t.lastDelivery)) return 'blocked'
  return 'idle'
}
function memberDot(value) {
  return `<span class="member-dot" data-state="${value}" aria-hidden="true"></span>`
}
function memberList(threads) {
  const groups = {working:[], attention:[], idle:[], archived:[]}
  for (const t of threads) {
    const value = memberState(t)
    groups[Object.hasOwn(groups, value) ? value : 'attention'].push(t)
  }
  const archived = groups.archived.length
  const tabs = [['all',translate("当前"),threads.length - archived],['archived',translate("已归档"),archived]]
  const sections = filter === 'archived' ? [['archived',translate("已归档")]]
    : [['working',translate("正在工作")],['attention',translate("需要关注")],['idle',translate("空闲")]]
  const latestTasks = latestMemberTasks()
  const dispatches = latestMemberDispatches()
  const content = sections.filter(([key]) => groups[key].length).map(([key,label]) =>
    `<section class="member-group"><h3>${label}<span>${groups[key].length}</span></h3>
      ${rows(groups[key], key, latestTasks, dispatches)}</section>`).join('')
  return `<nav class="tabs" aria-label="${translate("子会话范围")}">${tabs.map(([value,label,count]) =>
    `<button data-action="filter" data-id="${value}" aria-pressed="${filter === value}">${label} ${count}</button>`).join('')}</nav>
    <div class="thread-list">${content || `<p class="hint">${filter === 'archived' ? translate("暂无归档记录") : translate("当前没有子会话")}</p>`}</div>`
}
function memberAction(t) {
  return memberOperation(project,t,isCli(t),runningChildren.has(t.id) || waitingThreads.has(t.id) ||
    project.messages.some(m=>m.threadId===t.id && m.kind==='prompt' &&
      ['scheduled','waiting','steering','steered','sending','queued','running','held','sent','unknown'].includes(m.delivery)))
}
function confirmMemberStatus(id) {
  const p=project
  const thread=p.threads.find(t=>t.id===id)
  if(!thread) throw Error(translate("会话已变化，请刷新列表。"))
  const op=memberAction(thread)
  if(op.reason) throw Error(op.reason)
  dialog(op.label+translate("子会话"),`<p>${op.label}「${esc(thread.title)}」？</p><p>${translate("保留历史记录，不发送消息。")}</p>`,op.label,async()=>{
    const current=project?.threads.find(t=>t.id===id)
    const same=projectId===p.id && current && current.sessionId===thread.sessionId &&
      current.provider===thread.provider && p.lead?.version===project.lead?.version
    await submitMemberOperation(id,op,same && memberAction(current),(type,fields)=>
      type==='setStatus'?change(type,fields,p.id):leadAction(p,type,fields))
    if(projectId!==p.id) return
    if(thread.status==='open' && sessionStorage.getItem('target:'+p.id)===id) sessionStorage.removeItem('target:'+p.id)
    if(threadId===id) select(p.id,null,true)
    notify(translate("已")+op.label+'「'+thread.title+'」')
  })
}
function rows(threads, group, latestTasks, dispatches) {
  return threads.map(t => {
    const value = memberState(t)
    const attention = group === 'attention'
    const latest = project.messages.findLast(m => m.threadId === t.id && m.kind !== 'activity')
    const progress = runningChildren.get(t.id)
    const candidate = batchReplies.get(latest?.id)
    const preview = progress ? (stepLabel(progress.steps.at(-1)) || translate("执行中…"))
      : latest?.exchange ? (latest.exchange.kind==='report'?translate("成员已回报，进入查看原文"):translate("成员往来 · 展开查看"))
      : candidate ? batchResultLabel(candidate) : latest?.kind==='reply' ? replyPreview(latest) : latest && isConversationEntry(latest)
        ? (displayPrompt(latest).text || (latest.attachments?.length ? translate("[图片]") : '')) : ''
    const summary = t.lifecycleReason || preview
    const binding = childConnection(t)
    const dispatch = dispatches.get(t.id)
    const heading = dispatch?.job.title
    const briefTask = latestTasks.get(t.id)
    const {status:taskState,label:taskLabel} = taskDisplay(dispatch && briefTask?.messageId!==dispatch.messageId ? dispatch : briefTask)
    return `<div class="member-list-item"><button type="button" class="thread-row" data-action="thread" data-id="${t.id}">
      <span class="line">${memberDot(value)}${text(t.title)}${stamp(latest?.createdAt || t.createdAt)}</span>
      ${attention || binding || taskLabel ? `<span class="thread-row-meta">
        ${attention ? `<span class="member-alert">${memberLabels[value]}</span>` : ''}
        ${binding ? `<span class="thread-session-status${t.provider === 'antigravity' ? ' antigravity-status' : ''}"
          data-connected="${binding.online}" data-waiting="${Boolean(binding.online && (binding.waiting || binding.busy))}">${binding.label}</span>` : ''}
        ${taskLabel ? `<span class="brief-status" data-status="${esc(taskState)}" title="${translate("最近任务 · {0}", taskLabel)}">${translate("任务 · {0}", taskLabel)}</span>` : ''}
      </span>` : ''}
      ${heading && heading!==t.title ? `<span class="preview thread-dispatch" title="${esc(heading)}">${translate("最近任务 · {0}", esc(shortPreview(heading,40)))}</span>` : ''}
      ${summary ? `<span class="preview">${esc(summary)}</span>` : ''}</button>
      ${memberButton(t,memberAction(t),esc)}</div>`
  }).join('')
}
let workerListMarkup
function saveMemberList(pane) {
  const list = pane.querySelector('.thread-list')
  if (!list?.clientHeight) return
  const top = list.getBoundingClientRect().top
  const item = list.scrollTop && [...list.querySelectorAll('.thread-row')].find(row=>row.getBoundingClientRect().bottom>top)
  sessionStorage.setItem(pane.dataset.view,JSON.stringify({
    top:list.scrollTop,id:item?.dataset?.id,offset:item?item.getBoundingClientRect().top-top:0
  }))
}
function restoreMemberList(pane) {
  const list = pane.querySelector('.thread-list')
  if (!list) return
  const saved = JSON.parse(sessionStorage.getItem(pane.dataset.view))
  if (!saved?.top) return
  const anchor = saved.id && list.querySelector(`.thread-row[data-id="${CSS.escape(saved.id)}"]`)
  list.scrollTop = anchor?anchor.getBoundingClientRect().top-list.getBoundingClientRect().top-saved.offset:saved.top
}
const managedDetails = new WeakMap()
function renderManagedDetails(el, thread) {
  const {usage, workspace} = thread
  const key = JSON.stringify([thread.execution, usage, workspace])
  if (managedDetails.get(el) === key) return
  managedDetails.set(el, key)
  const counts = usage && [[translate("输入"), usage.input], [translate("输出"), usage.output], [translate("缓存输入"), usage.cached], [translate("推理"), usage.reasoning]]
    .filter(([,count]) => Number.isSafeInteger(count) && count >= 0)
    .map(([label,count]) => label + ' ' + tokenCount.format(count))
  const usageText = counts?.length ? counts.join(' · ') + ' tokens' : ''
  const check = workspace && (Object.hasOwn(workspaceLabels, workspace.status) ? workspaceLabels[workspace.status] : '')
  const verdict=status=>({pass:translate("通过"),assertion:translate("断言失败"),fail:translate("执行失败"),unavailable:translate("环境不可用")})[status]||translate("未测")
  const detailsOpen = el.querySelector('details')?.open
  const usageLine = usage?.model || usageText ? `<p>${translate("最近一轮{0}\n      {1}", usage?.model ? ' · ' + esc(usage.model) : '', usageText ? `<span>${usageText}</span>` : '')}</p>` : ''
  const refs = workspace?.citations
  const workspaceCheck = thread.execution === 'research' ? (refs ? `<details ${detailsOpen ? 'open' : ''}>
      <summary>${translate("引用核对 · 命中 {0} · 未命中 {1}", refs.matched.length, refs.mismatched)}</summary>
      <p>${translate("提交")} <code title="${esc(workspace.base)}">${esc(workspace.base.slice(0,12))}</code> ${translate("· 仅核实原文位置，结论仍需审查。")}</p>
      ${refs.truncated ? `<p>${translate("部分引文超出核对上限，未逐条检查。")}</p>` : ''}
      ${!refs.matched.length && !refs.mismatched ? `<p>${translate("未找到可核对的引用。")}</p>` : ''}
      ${refs.matched.length ? '<ul>' + refs.matched.map(ref => '<li><code>' + esc(ref.path) + ':' + ref.line + '</code></li>').join('') + '</ul>' : ''}
    </details>` : '') : check ? `<details ${detailsOpen ? 'open' : ''}>
      <summary>${translate("文件变更")} <span data-check="${esc(workspace.status)}">${check}</span></summary>
      ${workspace.base?`<p>${translate("提交基线")} <code title="${esc(workspace.base)}">${esc(workspace.base.slice(0,12))}</code></p>`:''}
      ${workspace.project?`<p>${translate("项目测试 · 基线{0} · 候选{1}", verdict(workspace.project.baseline?.status), verdict(workspace.project.candidate?.status))}</p>`:''}
      ${workspace.paths?.length ? `<ul>${workspace.paths.map(path => `<li><code>${esc(path)}</code></li>`).join('')}</ul>` : ''}
      ${workspace.messageId && workspace.paths?.length ? `<a href="/api/workspace.patch?message=${encodeURIComponent(workspace.messageId)}" download="threads.patch">${translate("下载变更补丁")}</a>` : ''}
      ${workspace.reason ? `<p>${esc(workspace.reason)}</p>` : ''}
    </details>` : ''
  el.innerHTML = usageLine + workspaceCheck
}
function renderWorkers(preserveScroll = false) {
  const pane = $('#workers')
  const threads = [...project.threads].reverse()
  const close = button('dismiss','x',translate("关闭子会话面板"))
  const dispatchLink=project.dispatchRecords?.length?`<button type="button" class="secondary" data-action="dispatches" aria-haspopup="dialog">${translate("派单详情")}</button>`:''
  const invite = project.residentDispatch
    ? `<button type="button" class="invite-member" data-action="invite-member" aria-haspopup="dialog" title="${translate("邀请已有会话")}">${translate("邀请")}</button>` : ''
  if (!active) {
    const key = 'list:' + projectId + ':' + filter
    const markup = `<header class="topbar">${icon('chats')}<strong>${translate("子会话")}</strong><span class="count">${threads.length}</span>
      <div class="spacer"></div>${dispatchLink}${invite}<span class="mobile">${close}</span></header>
      ${threads.length ? memberList(threads)
      : `<div class="worker-empty">
        <div class="sketch"><i></i><b><em></em></b></div>
        <strong>${translate("还没有子会话")}</strong>
        <p>${translate("子会话创建后会显示在这里")}</p>
      </div>`}`
    const sameList = pane.dataset.view === key
    if (sameList && markup === workerListMarkup) return
    const log = pane.querySelector('.timeline')
    if (log) messageSizes.unobserve(log)
    saveMemberList(pane)
    const focused = pane.contains(document.activeElement) ? document.activeElement.dataset : null
    pane.dataset.view = key
    pane.innerHTML = workerListMarkup = markup
    restoreMemberList(pane)
    if (sameList && focused?.id) {
      pane.querySelector(`[data-action="${CSS.escape(focused.action)}"][data-id="${CSS.escape(focused.id)}"]`)?.focus({preventScroll:true})
    }
    return
  }
  const key = JSON.stringify([projectId, active.id])
  const handoff = leadHandoff(project)
  const original = handoff?.threadId===active.id
  const actingAsLead = original && handoff.role==='coordinator'
  const done = active.status === 'done'
  const managed = isCli(active)
  const execution = active.execution || (managed && active.provider !== 'codex-cli' ? 'review' : '')
  if (pane.dataset.view !== key) {
    const log = pane.querySelector('.timeline')
    if (log) messageSizes.unobserve(log)
    saveMemberList(pane)
    pane.dataset.view = key
    pane.innerHTML = `<header class="topbar">
      ${button('list','back',translate("返回子会话列表"))}<strong>${translate("子会话")}</strong><div class="spacer"></div>${invite}
      <span class="desktop">${button('expand','expand',translate("展开或还原"))}</span>${button('dismiss','x',translate("关闭详情"))}
      </header><div class="detail-head"><h2></h2>
      <div class="line"><span class="member-state"></span><span class="member-controls"></span></div>
      <p class="member-reason" hidden></p>
      <div class="thread-connection">
        <span class="thread-session-status" role="status" hidden></span>
        <span class="cli-execution" hidden></span>
        <button type="button" class="mode edit-thread-binding" data-action="thread-sessions" data-id="${esc(active.id)}"
          aria-haspopup="dialog" hidden>${translate("更改接入")}</button>
      </div>
      <div class="managed-details"></div>
      <div class="thread-task" hidden>
        <button type="button" data-action="brief-task" aria-haspopup="dialog">${icon('board')}<span class="truncate"></span><span class="brief-status"></span></button>
        <p class="thread-task-result"></p>
      </div></div><section class="timeline" aria-label="${translate("子会话记录")}" aria-live="polite"></section>
      <div class="child-write"></div>`
  }
  briefText(pane,'.detail-head h2',active.title)
  const controls = pane.querySelector('.member-controls')
  const operation = original ? null : memberAction(active)
  const controlsKey = JSON.stringify([active.status,active.title,active.provider,active.model,active.effort,active.lastDelivery === 'running',original,operation])
  if (controls.dataset.key !== controlsKey) {
    const focused = controls.contains(document.activeElement) && document.activeElement
    controls.dataset.key = controlsKey
    const modelButton = managed ? `<button class="secondary cli-choice" data-action="cli-settings" data-provider="${active.provider}"
      title="${esc(cliChoice(active))}" ${done?'disabled':''}>
      ${text((active.lastDelivery === 'running' ? translate("下轮 · ") : '') + cliChoice(active))}</button>`
      : ''
    controls.innerHTML = operation ? modelButton + memberButton(active,operation,esc,true) : ''
    if (focused) matchingControl(controls,focused)?.focus({preventScroll:true})
  }
  const executionLabel = pane.querySelector('.cli-execution')
  executionLabel.hidden = !managed || !Object.hasOwn(cliExecutionLabels, execution)
  if (!executionLabel.hidden) briefText(pane,'.cli-execution',cliExecutionLabels[execution])
  pane.querySelector('.edit-thread-binding').hidden = original || !done || managed
  const lifecycle = memberState(active)
  const member = pane.querySelector('.member-state')
  if (member.dataset.state !== lifecycle) {
    member.dataset.state = lifecycle
    member.innerHTML = memberDot(lifecycle) + memberLabels[lifecycle]
  }
  const reason = pane.querySelector('.member-reason')
  const reasonText = actingAsLead ? translate("原 Codex 正临时担任主会话。请在中栏继续对话。")
    : original ? translate("原 Codex 保留为常驻成员。可直接对话，派单需另行授权。") : active.lifecycleReason || ''
  reason.hidden = !reasonText
  if (reason.textContent !== reasonText) reason.textContent = reasonText
  const write = pane.querySelector('.child-write')
  const unavailable = managed && (!project.path || (!active.confirmed && active.lastDelivery!=='running'))
  if (!done && !actingAsLead && !unavailable) composer(write, active.id)
  else {
    if (write.dataset.key) {
      write.replaceChildren()
      delete write.dataset.key
    }
    if (managed && !actingAsLead && !write.firstElementChild) write.innerHTML = '<p class="cli-note"></p>'
    if (managed && !actingAsLead) briefText(write,'.cli-note',done?translate("已归档，恢复后可在这里继续对话"):translate("原会话未确认或项目目录不可用，当前只读。"))
  }
  const details = pane.querySelector('.managed-details')
  if (managed) renderManagedDetails(details, active)
  else if (details.firstElementChild) {
    details.replaceChildren()
    managedDetails.delete(details)
  }
  const binding = pane.querySelector('.thread-session-status')
  const sessionId = externalSession(active)
  const connection = childConnection(active)
  binding.hidden = !connection
  binding.classList.toggle('antigravity-status', active.provider === 'antigravity')
  if (connection) {
    binding.dataset.connected = connection.online
    binding.dataset.waiting = Boolean(connection.online && (connection.waiting || connection.busy))
    const name = [active.sessionName,sessionId].filter(Boolean).join(' · ')
    binding.title = !connection.online && Object.hasOwn(childProviders,active.provider)
      ? translate("请在 ") + childProviders[active.provider] + translate(" 中打开原会话，连接并空闲后将自动按顺序发送。\n") + name : name
    if (binding.textContent !== connection.label) binding.textContent = connection.label
  }
  const task = latestMemberTasks().get(active.id)
  const taskPanel = pane.querySelector('.thread-task')
  taskPanel.hidden = !task
  if (task) {
    const link = taskPanel.querySelector('button')
    const label = taskPanel.querySelector('.brief-status')
    link.dataset.id = task.id
    link.title = translate("查看任务 · {0}", task.title)
    const display = taskDisplay(task)
    label.dataset.status = display.status
    briefText(taskPanel, '.truncate', task.title)
    briefText(taskPanel, '.brief-status', display.label || translate("状态未知"))
    briefText(taskPanel, '.thread-task-result', batchTask(task) ? batchResultLabel(currentBatchReplies.get(task.id))
      : task.status !== 'stale' && task.summary
        ? project.messages.some(m=>m.threadId===active.id && m.kind==='reply' &&
            (m.exchange?.runId===task.messageId || m.originRunId===task.messageId))
          ? translate("交付正文见下方") : translate("仅有摘要或状态记录 · ")+task.summary
        : '')
  }
  const notes = project.messages.filter(m => (m.threadId === active.id && (isConversationEntry(m) || m.kind === 'activity')) ||
    (!m.threadId && m.exchange?.threadId===active.id && ['notice','response'].includes(m.exchange.kind) && m.kind!=='activity'))
    .map(m => batchReplies.has(m.id) ? {...m, batchReply:batchReplies.get(m.id)} : m)
    .flatMap(m=>managed ? memberEntries(m) : [m])
  if(managed) notes.sort((a,b)=>a.createdAt-b.createdAt)
  const log = pane.querySelector('.timeline')
  feed(log, notes, preserveScroll, active.id)
  log.classList.toggle('no-messages', !notes.length)
}

function dialog(title, body, submit, action) {
  modal.className = ''
  modal.innerHTML = `<header><h2 id="dialog-title">${title}</h2>${button('cancel','x',translate("关闭"))}</header>
    ${submit ? `<form id="dialog-form">${body}<p class="error" role="alert"></p>
      <footer><button type="button" class="secondary" data-action="cancel">${translate("取消")}</button><button class="primary" type="submit">${submit}</button></footer>
    </form>` : body}`
  if (!modal.open) modal.showModal()
  modal.querySelector('input, textarea')?.focus()
  if (action) $('#dialog-form').onsubmit = async e => {
    e.preventDefault()
    const form = e.currentTarget
    const submit = form.querySelector('[type=submit]')
    if (submit.disabled) return
    submit.disabled = true
    try {
      await action(Object.fromEntries(new FormData(form)))
      if (form.isConnected) modal.close()
    } catch (error) { form.querySelector('.error').textContent = error.message }
    finally { submit.disabled = false }
  }
}
function projectForm(p) {
  projectDialog(p, {dialog,modal,change,select,icon,esc,notify})
}
function search() {
  dialog(translate("搜索"), `<input id="query" type="search" placeholder="${translate("搜索项目、子会话和消息")}" aria-label="${translate("搜索工作台")}"><div id="results" class="results"></div>`)
  const query = $('#query')
  query.oninput = () => {
    const term = query.value.trim().toLocaleLowerCase()
    const matches = []
    for (const p of state.projects) {
      const add = (label, description, id = '', message = '') => {
        if (matches.length === 60 || !label.toLocaleLowerCase().includes(term)) return
        matches.push(`<button data-action="result" data-id="${esc(p.id)}" data-child="${esc(id)}" data-entry="${esc(message)}">
          ${icon(message || id ? 'thread' : 'folder')}<span>${text(label)}<small>${esc(description)}</small></span></button>`)
      }
      add(p.name, p.environment)
      for (const t of p.threads) add(t.title, p.name, t.id)
      if (term) for (const m of p.messages.toReversed()) {
        if (isConversationEntry(m)) {
          add(m.text, p.name + ' / ' + (p.threads.find(t => t.id === m.threadId)?.title || 'Coordinator'), m.threadId || '', m.id)
        }
      }
    }
    $('#results').innerHTML = matches.join('') || `<p class="hint">${translate("没有找到相关内容")}</p>`
  }
  query.oninput()
}
function showBrief(taskId) {
  dialog(translate("项目简报"), `<nav class="brief-nav" aria-label="${translate("简报目录")}">
    <button type="button" data-action="brief-section" data-id="brief-orders-title" hidden>${translate("派单详情")}</button>
    <button type="button" data-action="brief-section" data-id="brief-plan-title" hidden>${translate("工作计划")}</button>
    <button type="button" data-action="brief-section" data-id="brief-task-title">${translate("任务清单")}</button>
    <button type="button" data-action="brief-section" data-id="brief-inbox-title">${translate("成员来信")}</button>
  </nav><div class="brief-scroll">
    <p class="brief-project"></p>
    <details class="brief-resources" hidden>
      <summary>${translate("成员模型与额度")}</summary>
      <div class="resource-actions">
        <span>${translate("仅统计本项目各 CLI 最近 64 次派单。模型目录不代表调用权限。")}</span>
        <button type="button" class="secondary" data-action="refresh-resources" hidden>${translate("刷新 Codex")}</button>
      </div>
      <div class="resource-cards"></div>
    </details>
    <section id="brief-orders" hidden>
      <h3 id="brief-orders-title" tabindex="-1">${translate("派单详情与协调记录")}</h3>
      <details class="brief-steps" hidden><summary>${translate("任务进度与依赖")}</summary>
        <p class="lead-work-next" hidden></p>
        <ol class="lead-work-steps" aria-label="${translate("任务进度清单")}"></ol>
      </details>
      <div class="brief-orders-list"></div>
    </section>
    <section class="brief-plan" aria-labelledby="brief-plan-title" hidden>
      <div class="brief-plan-header">
        <h3 tabindex="-1" id="brief-plan-title">${translate("{0}工作计划", icon('board'))} <span class="brief-plan-version"></span></h3>
        <div class="brief-plan-progress" hidden>
          <progress aria-label="${translate("工作计划进度")}"></progress><span></span>
        </div>
      </div>
      <p class="brief-plan-goal"></p>
      <ol class="brief-plan-steps" role="list"></ol>
    </section>
    <details class="brief-item brief-contexts" hidden>
      <summary><span class="brief-identity"><strong>${translate("共享资料")}</strong></span><span class="count"></span>${icon('down')}</summary>
      <ul class="brief-details brief-context-list"></ul>
    </details>
    <div class="brief-grid">
      <section aria-labelledby="brief-task-title">
        <h3 tabindex="-1" id="brief-task-title">${translate("任务清单")} <span class="count"></span></h3>
        <div id="brief-tasks"></div>
        <p class="brief-empty" id="brief-tasks-empty">${translate("还没有任务。可以让 Coordinator 分派任务。")}</p>
      </section>
      <section aria-labelledby="brief-inbox-title">
        <h3 tabindex="-1" id="brief-inbox-title">${translate("成员来信")} <span class="count"></span></h3>
        <div id="brief-inbox"></div>
        <p class="brief-empty" id="brief-inbox-empty">${translate("还没有成员主动来信。")}</p>
      </section>
    </div>
  </div>`)
  modal.className = 'project-brief'
  renderBrief()
  if (taskId) {
    const task = modal.querySelector(`#brief-tasks > [data-id="${CSS.escape(taskId)}"]`)
    if (task) {
      task.open = true
      const heading = task.querySelector('summary')
      heading.scrollIntoView({block:'start'})
      heading.focus({preventScroll:true})
    }
  }
}
function briefText(parent, selector, value) {
  const item = parent.querySelector(selector)
  if (item.textContent !== value) item.textContent = value
}
function syncBriefPlan(plan) {
  const section = modal.querySelector('.brief-plan')
  section.hidden = !plan && projectMode(project) !== 'work'
  modal.querySelector('[data-id="brief-plan-title"]').hidden = section.hidden
  if (section.hidden) return

  const steps = plan?.steps || []
  const done = steps.filter(step => step.status === 'done').length
  const progress = section.querySelector('.brief-plan-progress')
  progress.hidden = !steps.length
  const bar = progress.querySelector('progress')
  bar.max = steps.length || 1
  bar.value = done
  briefText(progress, 'span', translate("已完成 {0} / {1}", done, steps.length))
  briefText(section, '.brief-plan-version', plan ? `v${plan.version}` : '')
  briefText(section, '.brief-plan-goal', plan?.goal || (project.coordinator
    ? translate("尚无计划。可以请 Coordinator 整理目标和步骤。") : translate("绑定 Coordinator 后可以建立工作计划。")))
  const titles = new Map(steps.map(step => [step.id, step.title]))
  const ready = new Set(plan?.ready)
  const list = section.querySelector('.brief-plan-steps')
  const markup = steps.map(step => {
    const status = Object.hasOwn(planLabels, step.status) ? step.status : 'pending'
    const dependencies = step.dependsOn.map(id => titles.get(id) || id).join('、')
    const statusLabel = status === 'pending' && ready.has(step.id) ? translate("可开始") : planLabels[status]
    const evidenceLabel = status === 'blocked' ? translate("受阻原因") : status === 'done' ? translate("验收依据") : translate("证据")
    return `<li data-status="${status}">
      <div class="brief-plan-step">
        <strong>${esc(step.title)}</strong>${step.critical ? `<span class="plan-critical">${translate("关键步骤")}</span>` : ''}
        <span class="brief-status" data-status="${status}">${statusLabel}</span>
      </div>
      ${step.owner || dependencies ? `<p class="brief-plan-meta">${esc([
        step.owner, dependencies && translate("依赖 {0}", dependencies)
      ].filter(Boolean).join(' · '))}</p>` : ''}
      ${step.evidence ? `<p class="brief-plan-evidence"><span>${evidenceLabel}</span> ${esc(step.evidence)}</p>` : ''}
    </li>`
  }).join('')
  if (list.innerHTML !== markup) list.innerHTML = markup
}
function briefItem(task) {
  const row = document.createElement('details')
  row.className = 'brief-item'
  row.innerHTML = `<summary>
    <span class="brief-identity"><strong></strong><span class="brief-meta"></span></span>
    <span class="brief-status"></span>${icon('down')}
    </summary>
    <div class="brief-details">
      ${task ? `<dl>
        <div class="brief-requirement"><dt>${translate("当前要求")}</dt><dd></dd></div>
        <div class="brief-context-reference" hidden><dt>${translate("引用的共享资料")}</dt><dd></dd></div>
        <div class="brief-batch-paths" hidden><dt>${translate("授权文件")}</dt><dd><code></code></dd></div>
        <div class="brief-batch-base" hidden><dt>${translate("原始基线")}</dt><dd><code></code></dd></div>
        <div class="brief-result"><dt></dt><dd></dd></div>
        <div class="brief-evidence"><dt></dt><dd></dd></div>
      </dl>
      <section class="brief-verification" hidden>
        <h4>${translate("{0}独立验收", icon('check'))} <span class="brief-status"></span></h4>
        <p class="brief-verification-summary"></p>
        <dl>
          <div><dt>${translate("基线")}</dt><dd><code></code></dd></div>
          <div><dt>${translate("验收修订")}</dt><dd><code></code></dd></div>
          <div class="brief-verification-files"><dt>${translate("文件")}</dt><dd><code></code></dd></div>
        </dl>
      </section>` : '<p class="brief-letter"></p>'}
      <div class="brief-footer">
        <time></time>
        <button type="button" data-action="result">${icon('chats')}<span>${translate("打开子会话")}</span></button>
      </div>
    </div>`
  return row
}
function updateBriefItem(row, entry, task, threads) {
  const assignment = task && batchTask(entry) ? entry.assignment : null
  const candidate = assignment ? currentBatchReplies.get(entry.id) : null
  briefText(row, '.brief-identity strong', task ? entry.title : entry.owner)
  briefText(row, '.brief-meta', task
    ? [entry.owner, translate("要求 v{0}", entry.version), entry.attempt > 0 ? translate("第 {0} 次派发", entry.attempt) : '',
      assignment ? translate("{0} · {1} 个授权文件", batchRoles[assignment.role], assignment.paths.length) : ''].filter(Boolean).join(' · ') : '')
  const label = row.querySelector('.brief-status')
  const display = task && taskDisplay(entry)
  const status = task ? display.status : entry.delivery
  label.dataset.status = status
  briefText(row, '.brief-status', task
    ? (display.label || translate("状态未知"))
    : (Object.hasOwn(noticeLabels, status) ? noticeLabels[status] : translate("投递状态未知")))
  if (task) {
    const outdated = (entry.summary || entry.evidence) && (entry.status === 'stale' || (entry.runVersion && entry.runVersion !== entry.version))
    const run = entry.runVersion > 0 ? translate(" · 派发时要求 v{0}", entry.runVersion) : ''
    const order=language==='en' && project.coordination?.orders.find(o=>o.taskId===entry.id && o.version===entry.version)
    briefText(row, '.brief-requirement dd', assignmentLabel(entry.requirement,order?.job) || translate("未记录要求。"))
    const reference = row.querySelector('.brief-context-reference')
    reference.hidden = !entry.context
    if (entry.context) {
      const {name, version, latest} = entry.context
      const update = Number.isFinite(latest) && latest !== version
        ? translate(" · 最新 v{0}，请按最新版重新核对。", latest) : ''
      briefText(reference, 'dd', `「${name}」v${version}${update}`)
    }
    row.querySelector('.brief-batch-paths').hidden = !assignment
    row.querySelector('.brief-batch-base').hidden = !assignment
    if (assignment) {
      briefText(row, '.brief-batch-paths code', assignment.paths.join('\n'))
      briefText(row, '.brief-batch-base code', assignment.baseline)
      briefText(row, '.brief-result dt', translate("候选摘要") + run)
      const candidateSummary = candidate?.status === 'ready'
        ? candidate.files.map(file => translate("{0} · {1} 字符", file.path, file.content.length)).join('\n')
        : batchResultLabel(candidate)
      briefText(row, '.brief-result dd', candidateSummary)
    } else {
      briefText(row, '.brief-result dt', (outdated ? translate("过期结果 · 仅供参考") : translate("结果摘要")) + run)
      briefText(row, '.brief-result dd', entry.summary || translate("暂无结果。"))
    }
    briefText(row, '.brief-evidence dt', outdated ? translate("过期结果的证据") : translate("验收证据"))
    briefText(row, '.brief-evidence dd', entry.evidence || '')
    row.querySelector('.brief-evidence').hidden = !entry.evidence
    const verification = row.querySelector('.brief-verification')
    verification.hidden = !entry.verification
    if (entry.verification) {
      const {passed, baseline, revision, summary, files} = entry.verification
      const verificationStatus = verification.querySelector('.brief-status')
      const stale = entry.verification.stale || entry.status === 'stale' || (entry.runVersion && entry.runVersion !== entry.version)
      verificationStatus.dataset.status = stale ? 'stale' : passed ? 'accepted' : 'returned'
      briefText(verification, '.brief-status', stale ? translate("记录已过期") : passed ? translate("通过") : translate("未通过"))
      briefText(verification, '.brief-verification-summary', summary)
      briefText(verification, 'dl > div:nth-child(1) code', baseline)
      briefText(verification, 'dl > div:nth-child(2) code', revision)
      briefText(verification, '.brief-verification-files code', files.join('\n'))
      verification.querySelector('.brief-verification-files').hidden = !files.length
    }
  } else {
    briefText(row, '.brief-letter', entry.text)
  }
  const timestamp = task ? entry.updatedAt : entry.createdAt
  const time = row.querySelector('time')
  if (time.dataset.timestamp !== String(timestamp)) {
    time.dataset.timestamp = String(timestamp)
    time.hidden = !Number.isFinite(timestamp)
    if (!time.hidden) {
      const date = new Date(timestamp)
      time.dateTime = date.toISOString()
      time.textContent = (task ? translate("更新于 ") : translate("收到于 ")) + dateTime.format(date)
    }
  }
  const link = row.querySelector('.brief-footer button')
  link.hidden = !threads.has(entry.threadId)
  link.dataset.id = projectId
  link.dataset.child = entry.threadId
  link.dataset.entry = candidate?.id || (task ? entry.messageId || '' : '')
  briefText(link, 'span', candidate ? translate("查看成员交付") : translate("打开子会话"))
}
function syncBriefItems(id, entries, task, threads) {
  const list = $(id)
  const remaining = new Map([...list.children].map(row => [row.dataset.id, row]))
  let cursor = list.firstElementChild
  for (const entry of entries) {
    const row = remaining.get(entry.id) || briefItem(task)
    row.dataset.id = entry.id
    updateBriefItem(row, entry, task, threads)
    if (row !== cursor) {
      if (row.parentNode === list && list.moveBefore) list.moveBefore(row, cursor)
      else list.insertBefore(row, cursor)
    }
    cursor = row.nextElementSibling
    remaining.delete(entry.id)
  }
  for (const row of remaining.values()) row.remove()
  $(id + '-empty').hidden = entries.length > 0
}
function syncBriefContexts(contexts) {
  const section = modal.querySelector('.brief-contexts')
  const list = section.querySelector('.brief-context-list')
  section.hidden = !contexts.length && !(sourcesUI && project.lead?.active && project.coordination?.guide)
  briefText(section, '.count', String(contexts.length))
  const remaining = new Map([...list.children].map(row => [row.dataset.name, row]))
  let cursor = list.firstElementChild
  for (const {name, version, preview} of contexts) {
    let row = remaining.get(name)
    if (!row) {
      row = document.createElement('li')
      row.dataset.name = name
      row.innerHTML = '<div class="brief-context-heading"><strong></strong><span></span></div><p></p>'
    }
    briefText(row, 'strong', name)
    briefText(row, 'span', `v${version}`)
    briefText(row, 'p', preview)
    if (row !== cursor) list.insertBefore(row, cursor)
    cursor = row.nextElementSibling
    remaining.delete(name)
  }
  for (const row of remaining.values()) row.remove()
  if(sourcesUI) sourcesUI.renderSources(section,project,leadAction,readSource)
}
function taskMessage(m,tasks) {
  const task = tasks.get(m.taskId)
  const stale = m.taskVersion != null && task && m.taskVersion !== task.version
  const batchReport = m.kind === 'report' && m.reportStatus === 'answered' && batchTask(task)
  return stale || batchReport ? {...m, stale: m.stale || stale, batchReport} : m
}
function syncDispatches() {
  const section=modal.querySelector('#brief-orders')
  workUI?.renderBriefSteps(section.querySelector('.brief-steps'),project)
  const list=section.querySelector('.brief-orders-list')
  const records=project.dispatchRecords||[]
  const active=list.contains(document.activeElement) ? document.activeElement : null
  let replacement
  const tasks=new Map(project.brief?.tasks.map(task=>[task.id,task]))
  const exchanges=project.lead?.active?project.messages.filter(m=>!m.threadId && m.exchange).map(m=>taskMessage(m,tasks)).reverse():[]
  section.hidden=!records.length && !exchanges.length && !project.coordination?.work?.steps?.length
  modal.querySelector('[data-id="brief-orders-title"]').hidden=section.hidden
  const prior=new Map(Array.from(list.children,node=>[node.dataset.entry,node]))
  let cursor=list.firstElementChild
  for(const m of [...records,...exchanges]) {
    let node=prior.get(m.id)
    prior.delete(m.id)
    if(node && m.kind==='activity' && node.record.kind==='activity') {
      updateActivityEntry(node,m.activity,node.record.activity,true)
      node.record=m
    } else if(!node || needsUpdate(m,node.record) || node.guide!==project.coordination?.guide?.version) {
      const next=m.kind==='coordination'?leadUI.coordinationEntry(m,project):feedEntry(m,'')
      next.record=m
      next.guide=project.coordination?.guide?.version
      if(active && node?.contains(active)) replacement=matchingControl(next,active)
      if(node===cursor) cursor=node.nextElementSibling
      node?.remove()
      node=next
    }
    if(node!==cursor) list.insertBefore(node,cursor)
    cursor=node.nextElementSibling
  }
  for(const node of prior.values()) node.remove()
  if(active && !active.isConnected) return replacement || section.querySelector('#brief-orders-title')
}
function renderBrief() {
  const tasks = project.brief?.tasks || []
  const decisions=leadUI?.dispatchAttention(project) || new Set()
  for(const task of tasks) if(taskAttention.has(task.status)) decisions.add(task.id)
  const attention=decisions.size
  const trigger = $('#brief-button')
  briefText(trigger, '.brief-attention', String(attention))
  trigger.querySelector('.brief-attention').hidden = !attention
  trigger.setAttribute('aria-label', attention ? translate("项目简报，{0} 项任务需关注", attention) : translate("项目简报"))
  if (!modal.open || !modal.classList.contains('project-brief')) return

  const focused = modal.contains(document.activeElement) ? document.activeElement : null
  const inbox = project.brief?.inbox || []
  const threads = new Set(project.threads.map(thread => thread.id))
  briefText(modal, '.brief-project', project.name)
  const box=modal.querySelector('.brief-resources')
  const snapshot=project.lead?.active && project.lead.shareResources?project.coordination?.resources:undefined
  box.hidden=!snapshot
  if(!snapshot || box.dataset.project!==project.id) {
    box.open=false
    box.dataset.project=project.id
    resourcesUI?.renderResources(box.querySelector('.resource-cards'),undefined)
  }
  if(snapshot) {
    box.querySelector('button').hidden=!project.lead.probeCodex
    resourcesUI?.renderResources(box.querySelector('.resource-cards'),snapshot)
  }
  const restoreDispatch=syncDispatches()
  briefText(modal, '#brief-task-title .count', String(tasks.length))
  briefText(modal, '#brief-inbox-title .count', String(inbox.length))
  syncBriefPlan(project.brief?.plan)
  syncBriefContexts(project.brief?.contexts || [])
  syncBriefItems('#brief-tasks', tasks, true, threads)
  syncBriefItems('#brief-inbox', inbox, false, threads)
  if (focused && (focused !== document.activeElement || focused.closest('[hidden]'))) {
    const fallback = focused.closest('details')?.querySelector('summary')
    const candidate = restoreDispatch || (focused.hidden ? fallback : focused)
    const restore = candidate?.isConnected && !candidate.closest('[hidden]') && candidate
    const nextFocus = restore || modal.querySelector('header button')
    nextFocus.focus({preventScroll: true})
  }
}
function mention() {
  if(project.lead?.active) {
    const threads=project.threads.filter(t=>t.status==='open')
    return dialog(translate("进入成员对话"),`<p>${translate("打开右栏，在成员原会话中直接交谈。中栏草稿会保留。")}</p>
      <div class="results">${threads.map(t=>`<button data-action="thread" data-id="${esc(t.id)}">${memberDot(memberState(t))}${text(t.title)}</button>`).join('')||`<p>${translate("派发后可在这里选择成员。")}</p>`}</div>`)
  }
  const threads = project.threads.filter(t => t.status === 'open' && !isCli(t))
  dialog(translate("指定子会话"), `<p>${translate("{0} 要发送到桌面会话，请使用右侧子会话的输入框。", project.coordinator
    ? translate("选中后打开该子会话的本地草稿，Codex Desktop 草稿会保留。")
    : translate("输入框里的内容将保存到选中的子会话。"))}</p>
    <div class="results">${threads.map(t => `<button data-action="target" data-id="${t.id}">${memberDot(memberState(t))}${text(t.title)}</button>`).join('')}
    </div>`)
}
async function coordinators() {
  const selectedProject = project
  const bound = selectedProject.coordinator
  dialog(translate("选择 Coordinator 会话"), `<p>${translate("{0} 切换时会保留原有草稿。", coordinatorScope)}</p>
    <p>${coordinatorInstructions(bound)}</p>
    <div class="results coordinator-options" data-bound="${esc(bound?.id)}">
      <button data-action="bind-coordinator" ${bound ? '' : 'disabled'}>
        ${icon('pc')}<span>${translate("本地记录")}</span>${bound ? '' : `<small>${translate("当前使用")}</small>`}</button>
      ${bound ? '' : `<button data-action="create-coordinator">${translate("{0}创建 Codex Coordinator", icon('plus'))}</button>`}
      ${selectedProject.path ? `<div class="coordinator-sessions" aria-live="polite"><p>${translate("正在查找同一项目的 Codex Desktop 会话…")}</p></div>`
        : `<button data-action="edit">${translate("{0}设置用于连接 Desktop 的项目目录", icon('folder'))}</button>`}
    </div>
    <p class="error" role="alert"></p>`)
  const list = modal.querySelector('.coordinator-sessions')
  if (!list) return
  try {
    const response = await fetch('/api/coordinators?' + new URLSearchParams({projectId: selectedProject.id}), {cache:'no-store'})
    const result = await response.json()
    if (!response.ok) throw Error(translateApiError(result.error, translate("无法加载 Codex Desktop 会话")))
    if (!list.isConnected || !modal.open) return
    list.innerHTML = result.sessions.map(session => {
      const selected = bound?.id === session.id
      const statusLabel = Object.hasOwn(sessionLabels, session.status) ? sessionLabels[session.status] : sessionLabels.unknown
      return `<button data-action="bind-coordinator" data-id="${esc(session.id)}" title="${esc(session.name)} · ${esc(session.id)}" ${selected ? 'disabled' : ''}>
        ${icon('chats')}<span>${text(session.name)}<small>${esc(session.id.slice(-8))} · ${statusLabel}</small></span>
        ${selected ? `<small>${translate("已绑定")}</small>` : ''}</button>`
    }).join('') || `<p>${translate("当前项目没有可选的 Codex Desktop 会话。")}</p>`
  } catch (error) {
    if (list.isConnected && modal.open) list.textContent = error.message
  }
}
function focusCoordinator(selectedProjectId) {
  if (selectedProjectId !== projectId) return
  if (project.coordinator) {
    sessionStorage.removeItem(notesKey(projectId))
    sessionStorage.removeItem('target:' + projectId)
  } else {
    sessionStorage.setItem(notesKey(projectId), 'yes')
    if (hasLeadFlow(project)) moveSetupDraft(draftKey())
  }
  render()
  $('#write textarea').focus()
}
async function createCoordinator(selectedProjectId) {
  try {
    await change('createCoordinator', {}, selectedProjectId)
  } catch (error) {
    if (error.status === 409) await refresh().catch(() => {})
    throw error
  }
}
async function submitCoordinatorSetup(form, action) {
  const selected = project
  if (settingUpCoordinators.has(selected.id) || selected.coordinator) return
  const errorLine = form.querySelector('.setup-error')
  const path = form.elements.path.value.trim()
  errorLine.textContent = ''
  if (action === 'connect' && !path) {
    errorLine.textContent = translate("请输入现有 Codex Desktop 会话所在的项目目录。")
    form.elements.path.focus()
    return
  }
  settingUpCoordinators.add(selected.id)
  renderCoordinatorSetup(true)
  try {
    if (path !== selected.path) {
      await change('editProject', {name:selected.name, environment:selected.environment, path}, selected.id)
    }
    if (action==='lead') {
      if (selected.id===projectId) setupLead(project)
    } else if (action === 'connect') {
      if (selected.id === projectId) await coordinators()
    } else {
      await createCoordinator(selected.id)
      focusCoordinator(selected.id)
    }
  } catch (error) {
    if (selected.id === projectId && form.isConnected && !form.parentElement.hidden) errorLine.textContent = error.message
    else {
      if (selected.id === projectId && error.status === 409 && project.coordinator) focusCoordinator(selected.id)
      notify(error.message)
    }
  } finally {
    settingUpCoordinators.delete(selected.id)
    if (selected.id === projectId && !$('#coordinator-setup').hidden) renderCoordinatorSetup(true)
  }
}
async function bindThread(options, threadId, provider, sessionId) {
  if (options.dataset.busy) return
  const errorLine = modal.querySelector('.error')
  options.dataset.busy = 'yes'
  errorLine.textContent = ''
  try {
    await change('bindThread', {
      threadId,
      provider,
      sessionId: sessionId || null,
      expectedSessionId: options.dataset.session || null,
      expectedProvider: options.dataset.originalProvider || undefined,
    }, options.dataset.project)
    if (options.isConnected && modal.open) {
      modal.close()
      $('#workers .child-write textarea')?.focus()
    }
  } catch (error) {
    if (options.isConnected && modal.open) errorLine.textContent = error.message
    else notify(error.message)
  } finally {
    delete options.dataset.busy
  }
}
async function threadSessions(id) {
  if (leadHandoff(project)?.threadId===id) return
  const thread = project.threads.find(t => t.id === id)
  if (!thread) return
  const selectedProjectId = projectId
  const bound = externalSession(thread)
  dialog(translate("选择子会话接入"), `<p>${translate("绑定后，右侧输入框会发送到选中的会话，发送的消息和回复也会留在此子会话。")}</p>
    <div class="thread-session-options">
      <div class="results coordinator-options">
        <button data-action="bind-thread" data-child="${esc(id)}" data-provider="${externalProvider(thread)}" ${bound ? '' : 'disabled'}>
          ${icon('pc')}<span>${translate("本地记录")}</span><small>${bound ? translate("解除绑定") : translate("当前使用")}</small></button>
        ${Object.entries(childProviders).map(([provider, name]) => `
          <section class="thread-session-group" data-provider="${provider}" aria-labelledby="sessions-${provider}">
            <h3 id="sessions-${provider}">${name}</h3>
            ${provider === 'antigravity' ? `<p class="thread-session-status antigravity-status" data-connected="${Boolean(state.antigravityConnected)}" role="status">${antigravityStatus(state.antigravityConnected)}</p>` : ''}
            <div class="coordinator-sessions" aria-live="polite"><p>${translate("正在查找本机 {0} 会话…", name)}</p></div>
          </section>`).join('')}
      </div>
      <form class="manual-thread-binding" hidden>
        <label>${translate("Antigravity Desktop 会话 UUID")}<input name="sessionId" maxlength="36" required autocapitalize="off" spellcheck="false"
          pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"></label>
        <button class="primary" type="submit">${translate("绑定会话")}</button>
      </form>
    </div>
    <p class="error" role="alert"></p>`)
  const options = modal.querySelector('.thread-session-options')
  options.dataset.project = selectedProjectId
  options.dataset.session = bound
  options.dataset.originalProvider = externalProvider(thread)
  const manual = options.querySelector('.manual-thread-binding')
  manual.onsubmit = e => {
    e.preventDefault()
    bindThread(options, id, 'antigravity', manual.elements.sessionId.value)
  }
  await Promise.all(Object.entries(childProviders).map(async ([provider, name]) => {
    const group = options.querySelector(`.thread-session-group[data-provider="${provider}"]`)
    const list = group.querySelector('.coordinator-sessions')
    try {
      const query = new URLSearchParams({projectId: selectedProjectId})
      const response = await fetch(`/api/${provider==='codex-desktop'?'coordinators':provider+'/sessions'}?${query}`, {cache:'no-store'})
      const result = await response.json()
      if (!response.ok) throw Error(translateApiError(result.error, translate("无法加载 ") + name + translate(" 会话")))
      if (!options.isConnected || !modal.open) return
      if (provider === 'antigravity') {
        const status = group.querySelector('.antigravity-status')
        status.dataset.connected = Boolean(result.connected)
        status.textContent = antigravityStatus(result.connected)
        manual.hidden = result.sessions.length > 0
      }
      list.innerHTML = result.sessions.map(session => {
        const selected = thread.provider === provider && bound === session.id
        const statusLabel = Object.hasOwn(sessionLabels, session.status) ? sessionLabels[session.status] : sessionLabels.unknown
        return `<button data-action="bind-thread" data-id="${esc(session.id)}" data-child="${esc(id)}" data-provider="${provider}"
          title="${esc(session.name)} · ${esc(session.id)}" ${selected ? 'disabled' : ''}>
          ${icon('chats')}<span>${text(session.name)}<small>${esc(session.id.slice(-8))} · ${statusLabel}</small></span>
          ${selected ? `<small>${translate("已绑定")}</small>` : ''}</button>`
      }).join('') || (provider === 'antigravity'
        ? `<p>${translate("会话列表为空。可以输入会话 UUID 绑定。")}</p>`
        : `<p>${translate("当前项目没有可选的 {0} 会话。", name)}</p>`)
    } catch (error) {
      if (!options.isConnected || !modal.open) return
      list.textContent = error.message
      if (provider === 'antigravity') manual.hidden = false
    }
  }))
}
async function loadCodexCapabilities(form) {
  const {model, effort} = form.elements
  const statusLine = form.querySelector('.codex-capabilities')
  try {
    const response = await fetch('/api/codex-capabilities', {cache:'no-store'})
    if (!response.ok) throw Error(translate("无法加载 Codex 模型与额度。"))
    const {models, available, windows, asOf} = await response.json()
    if (!form.isConnected || !modal.open) return
    const list = form.querySelector('datalist')
    list.replaceChildren(new Option(translate("沿用 Codex 默认模型"), 'default'),
      ...models.map(item => new Option(item.default ? item.model + translate(" · 默认") : item.model, item.model)))
    function showEfforts() {
      const selected = model.value.trim()
      const supported = selected === 'default' ? models.find(item => item.default) : models.find(item => item.model === selected)
      const choices = supported?.efforts?.length ? ['default', ...supported.efforts] : codexEfforts
      const current = effort.value
      effort.replaceChildren(...[...new Set([...choices, current])].map(value => new Option(value, value)))
      effort.value = current
    }
    model.addEventListener('input', showEfforts)
    showEfforts()
    const limits = windows.map(limit => translate("额度已用 {0}%", tokenCount.format(limit.usedPercent)) +
      (limit.resetsAt ? translate(" · {0} 重置", dateTime.format(limit.resetsAt * 1000)) : ''))
    statusLine.textContent = [available === false ? translate("当前账户额度受限") : '', ...limits].filter(Boolean).join(' / ')
    if (!statusLine.textContent && available === null) statusLine.textContent = translate("额度暂不可用。")
    if (asOf) statusLine.title = translate("更新于 ") + dateTime.format(asOf)
  } catch {
    if (form.isConnected && modal.open) statusLine.textContent = translate("暂时无法读取 Codex 模型与额度。")
  }
}
async function coordinatorHandoff() {
  const p = project
  const handoff = leadHandoff(p)
  if (!handoff) return
  const review = p.handoffCheck ? (await import('/lead-setup.js')).handoffReview(p) : null
  if (projectId!==p.id) return
  const role = handoff.role==='coordinator' ? 'member' : 'coordinator'
  const label = handoffLabel(handoff)
  const reason = role==='coordinator'
    ? translate("原 Codex 将在原会话继续，并重新获得本项目的主会话权限，可查阅简报和已发布资料。自建主对话与历史会保留。")+
      (handoff.managed ? '' : translate("对这个常驻成员的现有派单授权将撤销。"))
    : (handoff.managed ? translate("原托管 Codex 会保留原会话并交回主会话权限。")
      : translate("原 Codex 将回到右栏并交回主会话权限。再次派单需要重新授权。"))+
      translate("自建 Coordinator 会继续原来的主对话。原账号未连接时，消息会留在本机排队。")
  dialog(label,`<p><strong>${esc(handoff.name)}</strong></p><p>${reason}</p>
    <p>${translate("还有执行中、排队或待核对的工作时，请先在原会话和任务回执中处理。")}</p>`,label,async ()=>{
    if (projectId!==p.id) throw Error(translate("项目已切换，请重新核对。"))
    if (review && !review.input.checked) throw Error(translate("请先在原会话核对结果未知的记录。"))
    if (review) review.input.disabled = true
    try {
      await leadAction(p,'handoff',{role,confirm:true,...(review ? {handoffStamp:review.stamp} : {})})
    } finally {
      if (review) review.input.disabled = false
    }
  })
  if (review) {
    const form = modal.querySelector('form')
    const submit = form.querySelector('[type=submit]')
    form.querySelector('.error').before(review.fieldset)
    submit.disabled = true
    review.input.onchange = () => { submit.disabled = !review.input.checked }
  }
}
function languageControls() {
  return `<div class="setting interface-language"><span>${translate("界面语言")}</span>
    <div class="line"><button type="button" class="secondary" data-action="set-language" data-id="zh-CN"
      lang="zh-CN" aria-pressed="${language==='zh-CN'}">${translate("简体中文")}</button>
      <button type="button" class="secondary" data-action="set-language" data-id="en"
      lang="en" aria-pressed="${language==='en'}">English</button></div></div>`
}
function changeLanguage(value) {
  if (value===language) return
  if (document.querySelector('dialog[open]:not(#modal)') || modal.open && !modal.querySelector('.interface-language')) {
    notify(translate("请先关闭当前对话框，再切换界面语言。"))
    return
  }
  if (sendingDrafts.size) {
    notify(translate("请等待当前消息发送完成，再切换界面语言。"))
    return
  }
  const pendingPictures=[...textOutboxes.values()].some(outbox=>outbox.items.some(item=>item.images?.length))
  if (draftImages.hasImages() || pendingPastes.size || pendingPictures || app.querySelector('[data-listening]')) {
    notify(translate("请先处理未发送的图片或结束录音，再切换界面语言。"))
    return
  }
  try {
    if (!saveLanguage(value)) return
    if (globalThis.threadsDesktop?.reloadForLanguage) globalThis.threadsDesktop.reloadForLanguage(value)
    else location.reload()
  }
  catch { notify(translate("浏览器未能保存语言偏好。")) }
}
globalThis.threadsDesktop?.onLanguageRequested?.(changeLanguage)

function settings() {
  if (!project) return dialog(translate("工作台设置"), `${languageControls()}<div class="setting"><span>${translate("外观")}</span><button class="secondary" data-action="theme">${translate("切换外观")}</button></div>`)
  dialog(translate("工作台设置"), `${languageControls()}<div class="setting"><span>${translate("本地服务")}</span><span><i class="connection"></i>${connected ? translate("已连接") : translate("重新连接中")}</span></div>
    <div class="setting"><span>${translate("外观")}</span><button class="secondary" data-action="theme">${theme() === 'dark' ? translate("切换到浅色") : translate("切换到深色")}</button></div>
    <div class="setting"><span>Coordinator</span><button class="secondary" data-action="coordinators">${text(project.lead?.active?leadUI.leadName(project.lead):project.coordinator ? coordinatorName(project.coordinator) : translate("本地记录"))}${icon('down')}</button></div>
    ${leadHandoff(project)?`<div class="setting"><span>${translate("原 Codex")}</span><button class="secondary" data-action="coordinator-handoff">${handoffLabel(leadHandoff(project))}</button></div>`:''}
    <p>${project.lead?.active?translate("Coordinator 使用选定的独立模型。成员对话留在各自会话中。"):coordinatorScope+' '+coordinatorInstructions(project.coordinator)}</p>
    <p>${translate("Enter 发送或保存消息，Shift + Enter 换行，Ctrl + K 搜索。点击 @ 可以指定子会话。")}</p>`)
}
function toggleWorkers() {
  if (isMobile()) app.classList.toggle('show-workers')
  else {
    app.classList.remove('expanded')
    app.classList.toggle('hide-workers')
  }
}
async function handle(action, el) {
  const {id, child, entry} = el.dataset
  if(action.startsWith('lead-') && leadUI && project) {
    const p=project
    return leadUI.handleLead(action.slice(5),id,p,{
      dialog,isCurrent:()=>p.id===projectId && p.lead.version===project.lead?.version,send:(type,fields)=>leadAction(p,type,fields),setup:()=>setupLead(p),
      history:()=>{if(earlier.has(p.id)) earlier.delete(p.id);else earlier.add(p.id);render()}
    })
  }
  switch (action) {
    case 'left': app.classList.toggle(isMobile() ? 'show-nav' : 'hide-nav'); break
    case 'right': toggleWorkers(); break
    case 'dismiss':
      app.classList.remove('show-nav','show-workers','expanded')
      if (active && el.closest('#workers')) select(projectId)
      break
    case 'theme':
      setTheme(theme() === 'dark' ? 'light' : 'dark')
      if (modal.open) settings()
      break
    case 'cancel': modal.close(); break
    case 'settings': settings(); break
    case 'language': dialog(translate("界面语言"),languageControls()); break
    case 'set-language': changeLanguage(id); break
    case 'coordinator-handoff': await coordinatorHandoff(); break
    case 'coordinators':
      if (project.lead?.active || hasLeadFlow(project) && !project.coordinator) setupLead(project)
      else if (leadHandoff(project)?.role==='coordinator') await coordinatorHandoff()
      else await coordinators()
      break
    case 'thread-sessions': await threadSessions(id); break
    case 'bind-thread': await bindThread(el.closest('.thread-session-options'), child, el.dataset.provider, id); break
    case 'local-notes': focusCoordinator(projectId); break
    case 'create-coordinator':
    case 'bind-coordinator': {
      const options = modal.querySelector('.coordinator-options')
      const errorLine = modal.querySelector('.error')
      const selectedProjectId = projectId
      if (options.dataset.busy || settingUpCoordinators.has(selectedProjectId)) break
      options.dataset.busy = 'yes'
      errorLine.textContent = ''
      try {
        if (action === 'create-coordinator') {
          settingUpCoordinators.add(selectedProjectId)
          await createCoordinator(selectedProjectId)
        } else await change('bindCoordinator', {sessionId:id || null,expectedSessionId:options.dataset.bound || null}, selectedProjectId)
        if (options.isConnected && modal.open) {
          modal.close()
          focusCoordinator(selectedProjectId)
        }
      } catch (error) {
        if (options.isConnected && modal.open) errorLine.textContent = error.message
        else notify(error.message)
      } finally {
        if (action === 'create-coordinator') settingUpCoordinators.delete(selectedProjectId)
        if (selectedProjectId === projectId && !$('#coordinator-setup').hidden) renderCoordinatorSetup(true)
        delete options.dataset.busy
      }
      break
    }
    case 'resolve-chat': {
      const selected=project.id
      const message=project.messages.find(m=>m.id===id && m.source==='member-chat' && m.delivery==='unknown')
      const thread=message && project.threads.find(t=>t.id===message.threadId && t.confirmed && isCli(t))
      if(!thread?.sessionId) throw Error(translate("请先核对原成员身份和消息状态。"))
      const fields={threadId:thread.id,sessionId:thread.sessionId,messageId:id,confirmed:true}
      return dialog(translate("核对中断"),`<p>${translate("请在原会话检查这条消息是否已经执行。确认后将结束本条记录，不会重发。排在后面的消息会继续发送。")}</p>`,
        translate("已核对，继续队列"),()=>change('resolveMemberChat',fields,selected))
    }
    case 'stop-member':
      if (id) {
        el.disabled = true
        try { await change('cancelMember',{messageId:id}) }
        catch (error) { el.disabled = false; notify(error.message) }
      }
      break
    case 'cancel-coordinator':
      el.disabled = true
      try {
        const sent = project.messages.find(m => m.id===id)
        await change(sent?.source==='member-chat' ? 'withdrawMemberChat' : 'cancelCoordinator', {messageId: id})
      } catch (error) {
        notify(error.message)
      } finally {
        el.disabled = false
      }
      break
    case 'project-new': projectForm(); break
    case 'invite-member': inviteDialog(project,{dialog,modal,change,select,esc,notify}); break
    case 'edit': projectForm(id ? state.projects.find(p => p.id === id) : project); break
    case 'project': select(id); break
    case 'project-mode': {
      const selectedProjectId = projectId
      if (!project || id === projectMode(project) || switchingModes.has(selectedProjectId)) break
      switchingModes.add(selectedProjectId)
      renderProjectMode()
      try {
        await change('setMode', {mode: id}, selectedProjectId)
      } finally {
        switchingModes.delete(selectedProjectId)
        if (selectedProjectId === projectId) renderProjectMode()
      }
      break
    }
    case 'environment': {
      const env = state.projects.find(p => p.id === id).environment
      dialog(translate("环境中的项目"), `<p>${esc(env)}</p><div class="results">${state.projects.filter(p => p.environment === env).map(p =>
        `<button data-action="result" data-id="${p.id}">${icon('folder')}${text(p.name)}</button>`).join('')}</div>`)
      break
    }
    case 'refresh-resources': {
      if(!project.lead?.active || !project.lead.probeCodex) break
      el.disabled=true
      el.textContent=translate("查询中…")
      try { await leadAction(project,'refreshResources',{}) }
      catch(error) { notify(error.message) }
      finally { el.disabled=false;el.textContent=translate("刷新 Codex") }
      break
    }
    case 'dispatches':
    case 'brief': if (project) showBrief(); break
    case 'brief-task': if (project) showBrief(id); break
    case 'brief-section': {
      const section = document.getElementById(id)
      section.scrollIntoView({block:'start'})
      section.focus({preventScroll:true})
      break
    }
    case 'search': search(); break
    case 'history':
      dialog(translate("项目动态"), `<div class="results">${project.messages.filter(m => m.kind !== 'activity').toReversed().slice(0,100).map(m => `
        <button data-action="result" data-id="${esc(projectId)}" data-child="${esc(m.threadId)}" data-entry="${esc(m.id)}">
          ${icon(m.threadId ? 'thread' : 'layers')}${text((verbs[m.kind] || '') + ' ' + m.text)}${stamp(m.createdAt)}</button>`).join('') || `<p class="hint">${translate("还没有项目动态")}</p>`}</div>`)
      break
    case 'result': {
      if (!state.projects.some(p => p.id === id)) {
        modal.close()
        notify(translate("项目已删除。"))
        break
      }
      if (el.hasAttribute('data-keep-thread') && id === projectId) {
        if (modal.open) modal.close()
      } else select(id, child || null)
      if(!child && entry && (project.dispatchRecords?.some(m=>m.id===entry) ||
          project.lead?.active && project.messages.some(m=>m.id===entry && m.exchange))) {
        showBrief()
        modal.querySelector(`#brief-orders [data-entry="${CSS.escape(entry)}"]`)?.scrollIntoView({block:'center'})
        break
      }
      const log = $(child ? '#workers .timeline' : '#timeline')
      const item = entry && log?.querySelector(`:scope > [data-entry="${CSS.escape(entry)}"]`)
      if (item) {
        item.scrollIntoView({block:'center'})
        item.classList.remove('highlight')
        requestAnimationFrame(() => item.classList.add('highlight'))
      }
      break
    }
    case 'mention': mention(); break
    case 'target':
    case 'unmention':
      target = id || null
      if (target) sessionStorage.setItem('target:' + projectId, target)
      else sessionStorage.removeItem('target:' + projectId)
      modal.close()
      composer($('#write'))
      $('#write textarea').focus()
      break
    case 'thread': select(projectId, id); break
    case 'list': select(projectId, null, true); break
    case 'filter': filter = id; renderWorkers(); break
    case 'expand':
      el.innerHTML = icon(app.classList.toggle('expanded') ? 'shrink' : 'expand')
      break
    case 'cli-settings': {
      const member = active, project = projectId
      if (!isCli(member) || member.status!=='open') break
      const options = (choices, selected, labels={}) => choices.map(value =>
        `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(labels[value] ?? value)}</option>`).join('')
      const agy = member.provider === 'agy-cli'
      const codex = member.provider === 'codex-cli'
      const customModel = agy || codex
      const profile = !customModel && state.claudeCli
      const userProfile = profile && !profile.profile && typeof member.userSettings === 'boolean'
      const pending = userProfile && state.projects.find(p => p.id === project)?.messages.some(m =>
        m.threadId === member.id && ['running','scheduled','queued'].includes(m.delivery))
      const choices = profile ? [...profile.models,'custom'] : ['haiku','sonnet','opus']
      const selection = member.model && !choices.includes(member.model) ? 'custom' : member.model
      const model = customModel
        ? `<input name="model" value="${esc(member.model ?? 'default')}" maxlength="128" required
            pattern="[A-Za-z0-9][A-Za-z0-9._:\\x2F\\x2D]{0,127}" autocapitalize="off" spellcheck="false"
            title="${translate("输入 default 或有效的 {0} 模型标识", cliProviders[member.provider])}"
            ${codex ? 'list="codex-model-options"' : ''}>`
        : `<select name="model">${options(choices,selection,{default:translate("沿用 CLI 配置"),custom:translate("自定义模型 ID…"),
            'MiniMax-M4-Highspeed':translate("MiniMax-M4-Highspeed · 按量计费")})}</select>`
      const efforts = agy ? ['default','none','low','medium','high','xhigh','max']
        : codex ? codexEfforts : profile?.efforts ?? ['low','medium','high']
      dialog(cliProviders[member.provider],`
        <p>${translate("Agent 已固定。调整从下一轮开始生效，不打断当前任务。")}</p>
        <label>${translate("模型{0}", model)}</label>
        ${profile ? `<label data-custom-claude hidden>${translate("模型 ID")}<input name="customId" disabled required maxlength="128" autocapitalize="off" spellcheck="false"
          value="${selection==='custom' ? esc(member.model) : ''}" placeholder="${translate("例如 MiniMax-M4")}"></label>
          ${userProfile ? `<div class="handoff-check">
            <label><input name="userSettings" type="checkbox" aria-describedby="profile-warning"
              ${member.userSettings?'checked':''} ${pending?'disabled':''}>${translate("使用本机 Claude Code 用户设置")}</label>
            <p id="profile-warning">${translate("仅在你信任服务端 ~/.claude/settings.json 时勾选。续接时，原会话上下文和后续消息可能发给其中配置的服务商。")}</p>
            ${pending?`<p>${translate("请等此成员的任务和待发消息处理完，再切换设置来源。")}</p>`:''}
          </div>` : profile.profile ? `<p>${translate("工作台已指定 Claude Code 设置文件。")}</p>` : ''}
          <p>${translate("MiniMax 需要已配置的兼容网关。实际型号以回执为准。")}</p>
          ${member.usage?.model ? `<p>${translate("上轮实际模型 · {0}", esc(member.usage.model))}</p>` : ''}` : ''}
        ${codex ? '<datalist id="codex-model-options"></datalist>' : ''}
        <label>${translate("推理等级")}<select name="effort">${options(efforts,member.effort ?? 'default',{default:translate("沿用 CLI 配置")})}</select></label>
        ${codex ? '<p class="codex-capabilities" role="status"></p>' : ''}
        ${customModel ? `<p>${translate("填写 default 以沿用 {0} 的默认设置。", cliProviders[member.provider])}</p>` : ''}`,
        translate("保存"),data=>change('cliSettings',{threadId:member.id,
          ...(userProfile && !pending && !!data.userSettings!==member.userSettings ? {userSettings:!!data.userSettings} : {}),
          model:data.model==='custom' && profile ? data.customId.trim() : data.model,effort:data.effort},project))
      if (profile) {
        const form=$('#dialog-form')
        const sync=()=>{
          const custom=form.elements.model.value==='custom'
          form.querySelector('[data-custom-claude]').hidden=!custom
          form.elements.customId.disabled=!custom
        }
        form.elements.model.onchange=sync
        sync()
      }
      if (codex) void loadCodexCapabilities($('#dialog-form'))
      break
    }
    case 'member-status': return confirmMemberStatus(id)
    case 'copy':
      {
        const bubble=el.closest('[data-entry]')?.querySelector('.rich-message')
        const message=project.messages.find(m=>m.id===id)
        const original=memberTexts.get(bubble) ?? (!message?.body && message?.text)
        if(typeof original!=='string') return notify(translate("请等待正文加载完成"))
        await navigator.clipboard.writeText(original)
      }
      notify(translate("已复制"))
      break
    case 'reply-member-question': {
      const question=project.messages.find(m=>m.id===id && m.questionOpen)
      const thread=project.threads.find(t=>t.id===question?.threadId)
      if(!thread?.sessionId) return notify(translate("原问题已更新，请刷新后核对。"))
      const p=projectId
      dialog(translate("回复成员问题"),`<label>${translate("回复")}<textarea name="text" rows="5" maxlength="32000" required></textarea></label>`,
        translate("发送回复"),({text})=>change('sendMemberChat',{threadId:thread.id,sessionId:thread.sessionId,questionId:id,text},p))
      break
    }
    case 'toggle-message': {
      const key = messageKey(id)
      const expanded = !expandedMessages.has(key)
      if (expanded) expandedMessages.add(key)
      else expandedMessages.delete(key)
      el.closest('.note').querySelector('.message-plain').toggleAttribute('data-collapsed', !expanded)
      el.setAttribute('aria-expanded', expanded)
      el.textContent = expanded ? translate("收起") : translate("展开")
      break
    }
    case 'copy-code':
      await navigator.clipboard.writeText(el.closest('.code-block').querySelector('pre code').textContent)
      notify(translate("已复制代码"))
      break
    case 'copy-writing':
      await navigator.clipboard.writeText(el.closest('.writing-block').querySelector('.writing-content').innerText)
      notify(translate("已复制文稿"))
      break
    case 'preview-image': {
      const image = el.querySelector('img')
      if (!mediaUrl(image?.getAttribute('src'))) break
      dialog(translate("图片预览"), '')
      modal.className = 'image-preview'
      const preview = document.createElement('img')
      preview.src = image.src
      preview.alt = image.alt
      modal.append(preview)
      break
    }
  }
}

document.addEventListener('click', event => {
  const el = event.target.closest('[data-action]')
  if (!el || el.disabled) return
  handle(el.dataset.action, el).catch(error => notify(error.message))
})
$('.project-mode-switch').addEventListener('mousedown', event => {
  if (event.button === 0 && event.target.closest('button') && document.activeElement?.matches('.composer textarea')) {
    event.preventDefault()
  }
})
modal.addEventListener('click', e => {
  if (e.target !== modal) return
  const rect = modal.getBoundingClientRect()
  if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) modal.close()
})
document.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229 || $('.lead-setup[open]')) return
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !modal.open && state) {
    e.preventDefault()
    search()
  } else if (e.key === 'Escape' && !modal.open) {
    app.classList.remove('show-nav','show-workers','expanded')
  } else if (e.target.matches('.composer:not([data-setup-draft]) textarea') && e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    const form = e.target.form
    const submitter = (e.ctrlKey || e.metaKey) && form.querySelector('.steer') || form.querySelector('.send')
    if (!submitter.disabled) form.requestSubmit(submitter)
  }
})
app.addEventListener('input', e => {
  if (!e.target.matches('.composer textarea')) return
  if (!e.isComposing && e.target.value === '@' && !e.target.form.dataset.thread &&
      !e.target.form.matches('[data-clarifying],[data-listening]') &&
      !e.target.form.hasAttribute('data-setup-draft')) {
    e.target.value = ''
    mention()
  }
  updateComposer(e.target)
})
app.addEventListener('submit', async e => {
  e.preventDefault()
  const form = e.target
  if (form.matches('.coordinator-setup-form')) {
    await submitCoordinatorSetup(form, e.submitter?.value || 'create')
    return
  }
  if (!form.matches('.composer:not([data-setup-draft]):not([data-listening])')) return
  const area = form.querySelector('textarea')
  const {draft: key, pictureDraft, coordinator, externalSession: sessionId, externalProvider: provider, thread: rightThread} = form.dataset
  const roleProof = form.dataset.roleVersion ? {roleVersion:Number(form.dataset.roleVersion)} : {}
  const images = draftImages.list(pictureDraft)
  if ((!area.value.trim() && !images.length) || sendingDrafts.has(key) || pendingPastes.has(pictureDraft)) return
  const refusal = images.length && pictureRefusal(form)
  if (refusal) return notify(refusal+translate(" 草稿中的原图已保留。"))
  const child = rightThread || target
  const childThread = project.threads.find(t => t.id === child)
  const handoff = leadHandoff(project)
  if (child && handoff?.threadId===child && handoff.role==='coordinator') {
    notify(translate("原 Codex 正临时担任主会话，请在中栏继续。草稿已保留。"))
    return
  }
  if (childThread?.status === 'done') {
    notify(translate("子会话已完成。请先重新打开，或取消指定。"))
    return
  }
  if (rightThread && ((externalSession(childThread) || '') !== sessionId || externalProvider(childThread) !== provider)) {
    notify(translate("子会话接入已更改。草稿已保留。"))
    return
  }
  const mode = e.submitter?.value || form.querySelector('.send').value
  const savedProject = projectId
  const value = area.value
  const outbox = textOutboxes.get(form.dataset.outbox)
  if (outbox) {
    if (form.dataset.lead && !leadUI.draft.ready(form)) return
    const protection = draftProtection(form)
    // Discussion turns are text only. Keep everything so the user decides.
    if (images.length && (protection.clarification || discussionShortcut.test(value.trimStart()))) {
      notify(translate("需求讨论暂不接收图片。草稿已保留，请先移除图片或结束讨论。"))
      return
    }
    const destination = form.dataset.lead
      ? {type:'send',version:Number(form.dataset.leadVersion),...protection}
      : {type:'sendMemberChat',threadId:rightThread,sessionId}
    // The images now belong to this one queued message, not to the draft.
    const attached = images.length ? draftImages.take(pictureDraft) : undefined
    const pictures = attached?.map(entry=>entry.encoded)
    const data={...destination,projectId:savedProject,text:value,...(pictures?{pictures}:{})}
    const retry=outbox.imageRetry
    if (retry) {
      const {requestId,...original}=retry
      if (JSON.stringify(original)===JSON.stringify(data)) data.requestId=requestId
      outbox.imageRetry=undefined
    }
    data.requestId ||= crypto.randomUUID()
    outbox.items.push({text:value,status:'queued',owner:project.coordinator?.id,conversation:form.dataset.lead,provider,
      binding:form.dataset.binding,...protection,images:attached,pictureDraft:attached?pictureDraft:undefined,data})
    area.value = ''
    showPictures(form)
    if (protection.clarification) leadUI.draft.submitted(form,protection.clarification)
    updateComposer(area)
    showTextOutbox(form,outbox)
    area.focus({preventScroll:true})
    void drainTextOutbox(outbox)
    return
  }
  sendingDrafts.add(key)
  updateComposer(area)
  try {
    if (coordinator) await change('sendCoordinator', {sessionId: coordinator, text: value, mode,...roleProof})
    else {
      const pictures = images.length ? images.map(entry=>entry.encoded) : undefined
      const details = {threadId: child, text: value, pictures}
      await change(sessionId ? 'sendThread' : 'message',
        sessionId ? {...details,provider,sessionId,mode,...roleProof} : details, savedProject,images.map(i=>i.url))
      if (images.length) {
        draftImages.drop(pictureDraft)
        const current = app.querySelector(`[data-picture-draft="${CSS.escape(pictureDraft)}"]`)
        if (current) showPictures(current)
      }
    }
    if (sessionStorage.getItem(key) === value) {
      sessionStorage.removeItem(key)
      const current = app.querySelector(`[data-draft="${CSS.escape(key)}"] textarea`)
      if (current?.value === value) current.value = ''
    }
    if (!form.isConnected || savedProject !== projectId || form.dataset.draft !== key) return
    if (!form.dataset.thread && child && target === child) {
      target = null
      sessionStorage.removeItem('target:' + projectId)
      select(projectId, child)
    }
  } catch (error) {
    notify((coordinator || sessionId) && error.status === 409 ? translate("{0}。草稿已保留。", error.message) : error.message)
  } finally {
    sendingDrafts.delete(key)
    if (savedProject === projectId) {
      composer($('#write'))
      const worker = $('#workers .child-write:has(.composer)')
      if (worker && active) composer(worker, active.id)
    }
  }
})

const events = new EventSource('/api/events')
function load() {
  refresh().catch(() => {
    connection(false)
    notify(translate("连接工作台失败，正在重试…"))
    setTimeout(load, 3000)
  })
}
events.onopen = () => {
  connection(true)
  load()
  // Resume interrupted reads only. Message submission has its own receipts.
  for(const button of document.querySelectorAll('#workers button.member-body-load:enabled')) button.click()
}
events.onmessage = load
events.onerror = () => connection(false)
load()

// Older, still-running workbenches can continue to display the existing page
// during an upgrade. New send routes fail closed until the service reloads.
import('/panes.js').then(({setupPanes}) => setupPanes(app)).catch(() => notify(translate("请重启工作台以启用新布局和排队发送。")))
