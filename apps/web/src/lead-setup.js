import {language,translate,translateApiError} from './localization.js'
const providers = {'codex-subscription':translate("ChatGPT 订阅"),openrouter:'OpenRouter'}
const agents = [['claude-cli','Claude Code'],['codex-cli','Codex CLI'],['agy-cli','Antigravity']]
const residentProviders = {'codex-desktop':'Codex Desktop',antigravity:'Antigravity Desktop'}
const efforts = {none:translate("无"),minimal:translate("极低"),low:translate("低"),medium:translate("中"),high:translate("高"),xhigh:translate("极高"),max:translate("最高"),ultra:translate("超高"),persistent:translate("持续")}
const effortName = value => value==='default' ? translate("默认") : Object.hasOwn(efforts,value) ? efforts[value] : value
const sameResident = (a,b) => a.threadId===b.threadId && a.provider===b.provider && a.sessionId===b.sessionId
let activeDialog

async function request(path, signal, body) {
  const response = await fetch(path, {
    cache:'no-store', credentials:'same-origin', redirect:'error',
    signal:AbortSignal.any([signal,AbortSignal.timeout(body?60000:10000)]),
    ...(body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {}),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(translateApiError(data.error, translate("工作台暂时无法处理此操作。")))
  return data
}

function options(select, rows, value) {
  const previous = Array.from(select.options, option=>[option.value,option.textContent])
  if (JSON.stringify(previous)!==JSON.stringify(rows)) {
    select.replaceChildren(...rows.map(([id,label])=>new Option(label,id)))
  }
  if (select.value!==value) select.value=rows.some(([id])=>id===value)?value:''
}

function modelLabel({id,label,imageInput}) {
  const name = label && label!==id ? label+' · '+id : id
  // Only a catalog that confirms image input earns the marker.
  return name+(id.startsWith('~')?translate("（可变别名）"):'')+(imageInput?translate("（可接收图片）"):'')
}

export function handoffReview(project) {
  const check = project.handoffCheck
  if (!check?.stamp || !check.items?.length) return
  const fieldset = document.createElement('fieldset')
  fieldset.className = 'handoff-check'
  const heading = document.createElement('legend')
  heading.textContent = translate("结果待核对 · ")+check.items.length+translate(" 条")
  const list = document.createElement('ul')
  const messages = new Map((project.messages ?? []).map(message=>[message.id,message]))
  const dates = new Intl.DateTimeFormat(language,{dateStyle:'medium',timeStyle:'short'})
  for (const {id,threadId,createdAt} of check.items) {
    const row = document.createElement('li')
    const time = document.createElement('time')
    const date = new Date(createdAt)
    if (Number.isFinite(date.getTime())) {
      time.dateTime = date.toISOString()
      time.textContent = dates.format(date)
    } else time.textContent = translate("时间未知")
    row.append(time)
    const message = messages.get(id)
    if (message && (message.threadId ?? null)===threadId && message.text?.trim()) {
      const snippet = document.createElement('span')
      const text = Array.from(message.text.replace(/\s+/gu,' ').trim())
      snippet.textContent = text.slice(0,120).join('')+(text.length>120?'…':'')
      row.append(snippet)
    }
    list.append(row)
  }
  const label = document.createElement('label')
  const input = document.createElement('input')
  input.type = 'checkbox'
  input.name = 'handoffReviewed'
  input.required = true
  label.append(input,translate("我已在原会话核对这些记录，允许交接。保留结果未知，不重发、不计作成功"))
  fieldset.append(heading,list,label)
  return {fieldset,input,stamp:check.stamp}
}

export function openLeadSetup({project,onSaved,backgroundUI}) {
  if (activeDialog?.open) return activeDialog
  const restoreFocus = document.activeElement
  const currentFlow = project.coordinationVersion===5
  const adopt = currentFlow && project.coordinator && !project.coordinator.managed &&
    !project.lead?.local && !project.lead?.handoff
  const retainedCodex = currentFlow && !project.lead?.handoff && (project.coordinator?.managed || project.lead?.local)
  const members = (project.threads ?? []).filter(thread=>project.residentDispatch && thread.status==='open' && thread.sessionId &&
    Object.hasOwn(residentProviders,thread.provider))
  const dialog = document.createElement('dialog')
  dialog.className = 'lead-setup'
  dialog.setAttribute('aria-labelledby','lead-setup-title')
  dialog.innerHTML = `
    <form>
      <header>
        <div><h2 id="lead-setup-title">${translate("自建 Coordinator")}</h2><p class="lead-project"></p></div>
        <button type="button" class="lead-close" aria-label="${translate("关闭")}" autofocus>×</button>
      </header>
      <div class="lead-setup-body">
        ${adopt ? `<section class="lead-adopt" aria-labelledby="lead-adopt-title">
          <h3 id="lead-adopt-title">${translate("原 Codex 改为常驻成员")}</h3>
          <p><strong class="lead-adopt-name"></strong> ${translate("将移到右栏，交回此项目的主会话权限。原会话和已有历史保留在本机。仍可直接对话，默认不会授权派单。需要时可手动临时恢复原 Codex。")}</p>
          <p>${translate("请先处理原主会话正在执行、排队或待核对的工作。")}</p>
          <label class="lead-checkbox"><input type="checkbox" name="adopt">${translate("确认把原 Codex 主会话改为常驻成员")}</label>
        </section>` : retainedCodex ? `<section class="lead-adopt" aria-labelledby="lead-adopt-title">
          <h3 id="lead-adopt-title">${translate("保留原托管 Codex")}</h3>
          <p>${translate("原会话和已有历史会保留。已有原生会话时，可从主栏临时恢复原 Codex。")}</p>
        </section>` : ''}
        <section aria-labelledby="lead-account-title">
          <h3 id="lead-account-title">${translate("账号与模型")}</h3>
          <div class="lead-grid">
            <div><label for="lead-provider">${translate("服务")}</label><select id="lead-provider" name="provider">
              ${Object.entries(providers).map(([id,label])=>`<option value="${id}">${label}</option>`).join('')}
            </select></div>
            <div><label for="lead-profile">${translate("账号")}</label><select id="lead-profile" name="profile"></select></div>
          </div>
          <div class="lead-account-actions">
            <button class="secondary" type="button" data-account="add"></button>
            <button class="secondary" type="button" data-account="login" hidden>${translate("重新登录")}</button>
            <button class="secondary" type="button" data-account="refresh" hidden>${translate("刷新模型")}</button>
            <button class="secondary" type="button" data-account="logout" hidden>${translate("退出账号")}</button>
            <button class="secondary" type="button" data-account="reload" hidden>${translate("刷新账号状态")}</button>
          </div>
          <div class="lead-key" hidden>
            <label>${translate("OpenRouter 密钥")}
              <input type="password" maxlength="262" autocomplete="off" autocapitalize="off" spellcheck="false">
            </label>
            <button class="secondary" type="button" data-account="connect">${translate("连接")}</button>
            <p>${translate("工作台只在内存中使用密钥连接 OpenRouter。重启后须重新输入同一密钥。重新连接原账号后，已授权的排队工作可继续。")}</p>
          </div>
          <p class="lead-account-status" role="status" aria-live="polite"></p>
          <div class="lead-model-filter" hidden>
            <label for="lead-model-search">${translate("搜索模型")}</label>
            <input id="lead-model-search" type="search" placeholder="${translate("输入模型名称或 ID")}" autocomplete="off" spellcheck="false">
            <p class="lead-model-search-status" role="status" hidden></p>
          </div>
          <div class="lead-grid">
            <div><label for="lead-model">${translate("模型")}</label><select id="lead-model" name="model" aria-describedby="lead-model-note"></select></div>
            <div><label for="lead-effort">${translate("推理等级")}</label><select id="lead-effort" name="effort"></select></div>
          </div>
          <p class="lead-model-alias" hidden>${translate("可变别名")} <code></code> ${translate("由上游解析，实际模型以回执为准。")}</p>
          <p class="lead-model-unavailable" role="status" hidden></p>
          <p id="lead-model-note">${translate("授权后可选择账号与模型。更换账号或服务会开启一段新的主对话上下文。")}</p>
          <fieldset class="lead-queue-change" hidden>
            <legend>${translate("保留未发送的队列")}</legend>
            <p class="lead-queue-summary"></p>
            <p>${translate("已发送的请求不会重试。保存后仍须点击「继续队列」。")}</p>
            <p class="lead-queue-conflict" role="status" hidden>${translate("切换队列模型时，请保持成员、共享权限、执行策略和并行任务上限不变。")}</p>
            <label class="lead-checkbox"><input type="checkbox" name="carryQueue">${translate("我同意未发送的队列使用新模型或推理等级")}</label>
          </fieldset>
        </section>
        <section aria-labelledby="lead-work-title">
          <h3 id="lead-work-title">${translate("派单权限")}</h3>
          <div class="lead-grid">
            <div><label for="lead-policy">${translate("执行策略")}</label><select id="lead-policy" name="policy"><option value="cli">${translate("授权范围内自动执行 CLI 任务")}</option><option value="confirm">${translate("逐项确认")}</option><option value="auto">${translate("自动执行文本任务")}</option></select></div>
            <label>${translate("并行任务上限")}<input name="maxParallel" type="number" min="1" max="24" step="1" required></label>
          </div>
          <p>${translate("CLI 自动策略允许所选成员评审文本、只读调研当前提交、在隔离副本开发和归档已验收的空闲成员。共享附件、未授权的项目测试和常驻成员派单仍需确认。")}</p>
          <div data-cli-policy hidden>
            <label for="lead-auto-test">${translate("允许在隔离副本自动运行的项目测试")}</label>
            <select id="lead-auto-test" name="autoTest">
              <option value="">${translate("运行前确认")}</option><option value="node">node --test</option><option value="npm">npm test</option>
            </select>
            <label class="lead-checkbox"><input type="checkbox" name="autoReview">${translate("由 Coordinator 验收新派发的 CLI 任务，符合条件时继续已安排的后续工作")}</label>
            <p>${translate("需允许查阅完整要求和回报。仅核验文本和有可核对引用的只读调研。改代码或证据不足时由你验收，系统不会自动合并。")}</p>
          </div>
          <fieldset>
            <legend>${translate("可派发的成员")}</legend>
            <div class="lead-agents">${agents.map(([value,label])=>`<label><input type="checkbox" name="agent" value="${value}">${label}</label>`).join('')}</div>
          </fieldset>
          ${members.length ? `<fieldset class="lead-residents">
            <legend>${translate("可派发的常驻成员")}</legend>
            <p>${translate("{0}成员沿用原软件的权限与会话上下文，回报可能引用旧对话。每次派发都需确认。", currentFlow?translate("所选模型可见勾选成员的代号、Threads 编号、状态和派单回报。"):translate("所选模型可见勾选成员的名称、Threads 编号、状态和派单回报。"))}</p>
            <div class="lead-resident-list"></div>
          </fieldset>` : ''}
        </section>
        ${project.projectBackground && backgroundUI && !project.lead?'<section class="project-background"></section>':''}
        <section aria-labelledby="lead-sharing-title">
          ${project.projectBackground && project.lead?`<p>${translate("可在中栏「项目背景」查看并调整已授权的资料和自动派单权限。切换账号后需重新选择。")}</p>`:''}
          <h3 id="lead-sharing-title">${translate("发送范围")}</h3>
          <p>${translate("所选模型会收到本次主对话、任务状态、要求和回报的摘录。已验收且引用匹配的调研会保留近期摘要和原提交位置。后台汇总会使用模型额度。你与成员的单独对话留在成员会话中。登录令牌不写入项目数据库。")}</p>
          <label class="lead-checkbox"><input type="checkbox" name="shareResources">${translate("允许按任务难度选择新 CLI 成员，分享所选 CLI 的模型预设与本项目近期交付统计")}</label>
          <label class="lead-checkbox"><input type="checkbox" name="probeCodex">${translate("另向本机 Codex 查询可见模型和账号额度，分享给主模型")}</label>
          <p>${translate("在项目简报中查看。仅汇总每种 CLI 最近 64 次派单，不含私聊。目录不保证调用权限，选定后不会自动更换成员。Claude 默认不指定型号。使用 MiniMax 前，须为工作台配置兼容网关。")}</p>
          <label class="lead-checkbox"><input type="checkbox" name="shareDetails">${translate("允许按需查阅本次协调中已派任务的完整要求和回报")}</label>
          <label class="lead-checkbox"><input type="checkbox" name="shareMembers">${translate("纳入本项目原有 CLI 成员{0}及已发布资料的名称和版本", currentFlow?translate("代号"):translate("名单"))}</label>
          <label class="lead-checkbox" ${currentFlow?'':'hidden'}><input type="checkbox" name="shareSources">${translate("允许主模型按需读取已批准派单所附的资料正文。须同时勾选完整要求和资料索引，只开放相同任务的当前版本。")}</label>
          <label class="lead-checkbox"><input type="checkbox" name="shareReports">${translate("纳入已绑定 Desktop 成员主动来信的摘录")}</label>
          <label class="lead-checkbox lead-consent"><input type="checkbox" name="consent">${translate("我同意按所选执行策略派单和管理成员，发送上述内容，并允许所选模型在后台处理已授权的回报")}</label>
        </section>
        <p class="error lead-error" role="alert" hidden></p>
      </div>
      <footer>
        <button type="button" class="secondary lead-cancel">${translate("取消")}</button>
        <button type="submit" class="primary">${translate("保存设置")}</button>
      </footer>
    </form>`
  dialog.querySelector('.lead-project').textContent = project.name || ''
  if (adopt) dialog.querySelector('.lead-adopt-name').textContent = project.coordinator.name || translate("原 Codex")
  const form = dialog.querySelector('form')
  const {provider,profile,model,effort,policy,maxParallel,shareReports,shareMembers,shareDetails,shareSources,consent,carryQueue} = form.elements
  const acceptAdoption = form.elements.adopt
  const review = adopt ? handoffReview(project) : null
  if (review) form.querySelector('.lead-adopt').append(review.fieldset)
  const keyBox = dialog.querySelector('.lead-key')
  const keyField = keyBox.querySelector('input')
  const modelFilter = dialog.querySelector('.lead-model-filter')
  const modelSearch = modelFilter.querySelector('input')
  const searchStatus = modelFilter.querySelector('p')
  const aliasNote = dialog.querySelector('.lead-model-alias')
  const aliasId = aliasNote.querySelector('code')
  const unavailable = dialog.querySelector('.lead-model-unavailable')
  const queuePanel = dialog.querySelector('.lead-queue-change')
  const queueSummary = queuePanel.querySelector('.lead-queue-summary')
  const queueConflict = queuePanel.querySelector('.lead-queue-conflict')
  const status = dialog.querySelector('.lead-account-status')
  const errorBox = dialog.querySelector('.lead-error')
  const save = form.querySelector('[type=submit]')
  const buttons = Object.fromEntries(Array.from(form.querySelectorAll('[data-account]'),button=>[button.dataset.account,button]))
  const owner = project.coordinator?.id ?? null
  const version = project.lead?.version ?? 0
  const lead = project.lead
  const queueChange = lead?.queueChange
  const oldEffort = lead?.effort ?? 'default'
  const oldAgents = lead?.agents ?? []
  const oldResidents = lead?.residents ?? []
  const residentList = form.querySelector('.lead-resident-list')
  const residents = members.map(({id,provider,sessionId,title,sessionName})=>{
    const grant = {threadId:id,provider,sessionId}
    const label = document.createElement('label')
    label.className = 'lead-checkbox'
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.name = 'resident'
    input.checked = Boolean(lead?.profileId && Object.hasOwn(providers,lead.provider) &&
      oldResidents.some(previous=>sameResident(grant,previous)))
    const name = document.createElement('span')
    name.textContent = sessionName || title || translate("未命名成员")
    const detail = document.createElement('small')
    detail.textContent = residentProviders[provider]+' · '+sessionId.slice(-8)
    label.append(input,name,detail)
    residentList.append(label)
    return {grant,input}
  })
  const panel=form.querySelector('.project-background')
  const background=panel?backgroundUI.backgroundFields(panel,project,()=>{
    consent.checked=false
    render()
  }):undefined
  if(background) dialog.addEventListener('close',background.close,{once:true})
  const {autoTest,autoReview,shareResources,probeCodex}=form.elements
  const permissions = [policy,maxParallel,shareReports,shareMembers,shareDetails,shareSources,autoTest,autoReview,shareResources,probeCodex,
    ...form.querySelectorAll('[name=agent]'),...residents.map(({input})=>input)]
  if (queueChange) {
    queueSummary.textContent = translate("原模型 ")+lead.model+' · '+effortName(oldEffort)+translate("。未发送的用户消息 ")+queueChange.users+
      translate(" 条，未汇总事件 ")+queueChange.reports+translate(" 条。")
    const unknown=project.coordination?.turns.filter(t=>t.conversation===lead.conversation && t.status==='unknown').length
    const waiting=project.coordination?.orders.filter(o=>o.conversation===lead.conversation && o.status==='queued').length
    if(unknown) queueSummary.textContent+=translate("另有 ")+unknown+translate(" 轮历史请求结果不明，不会重发。")
    if(waiting) queueSummary.textContent+=translate("继续队列也会恢复 ")+waiting+translate(" 项待派任务的调度。")
  }
  provider.value = Object.hasOwn(providers,lead?.provider) ? lead.provider : 'codex-subscription'
  policy.value = lead?.policy ?? 'cli'
  autoTest.value=lead?.autoTest || ''
  autoReview.checked=Boolean(lead?.autoReview)
  shareResources.checked=Boolean(lead?.shareResources)
  probeCodex.checked=Boolean(lead?.probeCodex)
  maxParallel.value = lead?.maxParallel ?? 2
  shareMembers.checked = Boolean(lead?.shareMembers)
  shareReports.checked = Boolean(lead?.shareReports)
  shareDetails.checked = Boolean(lead?.shareDetails)
  shareSources.checked = Boolean(lead?.shareSources)
  form.querySelectorAll('[name=agent]').forEach(input=>{input.checked = lead?.agents?.includes(input.value) ?? false})
  let selectedProfile = lead?.profileId ?? ''
  let selectedModel = lead?.model ?? ''
  let selectedEffort = oldEffort
  let accounts = [], login, timer, pendingPopup, attempt
  let reading = false, busy = false, saving = false, closed = false, loadFailed = false, sequence = 0
  const stop = new AbortController()
  const isOpenRouter = () => provider.value==='openrouter'
  const selectedAccount = () => accounts.find(row=>row.provider===provider.value && row.profileId===selectedProfile)
  const sameAccount = () => lead?.provider===provider.value && lead.profileId===selectedProfile
  const changingQueue = () => Boolean(queueChange && sameAccount() && selectedModel &&
    (selectedModel!==lead.model || selectedEffort!==oldEffort))
  const selectedAgents = () => Array.from(form.querySelectorAll('[name=agent]:checked'),input=>input.value)
  const selectedResidents = () => residents.filter(({input})=>input.checked).map(({grant})=>grant)

  function changedPermissions() {
    const activeAgents = selectedAgents()
    const activeResidents = selectedResidents()
    return policy.value!==lead.policy || maxParallel.valueAsNumber!==lead.maxParallel ||
      autoTest.value!==(lead.autoTest||'') || autoReview.checked!==Boolean(lead.autoReview) ||
      shareResources.checked!==Boolean(lead.shareResources) || probeCodex.checked!==Boolean(lead.probeCodex) ||
      shareReports.checked!==Boolean(lead.shareReports) || shareMembers.checked!==Boolean(lead.shareMembers) ||
      shareDetails.checked!==Boolean(lead.shareDetails) || shareSources.checked!==Boolean(lead.shareSources) ||
      activeAgents.length!==oldAgents.length || activeAgents.some(agent=>!oldAgents.includes(agent)) ||
      activeResidents.length!==oldResidents.length ||
      activeResidents.some(grant=>!oldResidents.some(previous=>sameResident(grant,previous)))
  }

  function error(message = '') {
    errorBox.textContent = message
    errorBox.hidden = !message
  }

  function render() {
    const selected = selectedAccount()
    const accountRows = accounts.filter(row=>row.provider===provider.value)
    const accountsList = accountRows.map((row,index)=>[row.profileId,
      translate("账号 ")+(index+1)+' · '+row.profileId.slice(-6)+(row.canInfer?'':translate("（不可用）"))])
    if (selectedProfile && !selected) accountsList.push([selectedProfile,translate("已设置的账号（不可用）")])
    options(profile,[['',translate("选择账号")],...accountsList],selectedProfile)
    profile.disabled = !accountsList.length || busy
    const models = selected?.canInfer ? selected.models : []
    const searchable = models.length>12
    const query = searchable ? modelSearch.value.trim().toLowerCase() : ''
    const visibleModels = query ? models.filter(row=>
      row.id.toLowerCase().includes(query) || row.label?.toLowerCase().includes(query)) : models
    modelFilter.hidden = !searchable
    modelSearch.disabled = busy
    options(model,[['',translate("选择模型")],...visibleModels.map(row=>[row.id,modelLabel(row)])],selectedModel)
    model.disabled = !visibleModels.length || busy
    const modelInfo = visibleModels.find(row=>row.id===selectedModel)
    // A filter can hide a selection without replacing it or changing its effort.
    const searchMessage = !visibleModels.length ? translate("没有匹配的模型。") :
      selectedModel && !modelInfo ? translate("当前模型不在搜索结果中。清除搜索或明确选择一个结果。") : ''
    searchStatus.hidden = !query || !searchMessage
    searchStatus.textContent = query ? searchMessage : ''
    const alias = modelInfo?.id.startsWith('~') ? modelInfo.id : ''
    aliasNote.hidden = !alias
    aliasId.textContent = alias
    const modelEfforts = [...new Set((modelInfo?.efforts ?? []).filter(value=>typeof value==='string' && value!=='default'))]
    const effortMissing = Boolean(modelInfo && selectedEffort!=='default' && !modelEfforts.includes(selectedEffort))
    options(effort,[...(effortMissing?[['',translate("选择推理等级")]]:[]),['default',translate("默认")],
      ...modelEfforts.map(value=>[value,effortName(value)])],modelInfo?selectedEffort:'default')
    effort.disabled = busy || !modelInfo || (!modelEfforts.length && !effortMissing)
    let unavailableMessage = ''
    if (sameAccount() && lead.model) {
      const original = models.find(row=>row.id===lead.model)
      if (selected?.canInfer && !original) unavailableMessage = translate("原模型 ")+lead.model+translate(" 已不在可用目录中，请手动选择模型。")
      else if (original && oldEffort!=='default' && !original.efforts?.includes(oldEffort)) {
        unavailableMessage = translate("原模型 ")+lead.model+translate(" 的推理等级「")+effortName(oldEffort)+translate("」已不可用，请手动选择等级。")
      } else if (!selected?.canInfer && lead.modelMissing) {
        unavailableMessage = translate("原模型 ")+lead.model+translate(" 或其推理等级已不可用，请检查账号的模型目录。")
      }
    }
    const explainSelectedEffort = effortMissing &&
      (!unavailableMessage || selectedModel!==lead?.model || selectedEffort!==oldEffort)
    unavailable.textContent = [unavailableMessage,explainSelectedEffort ?
      translate("所选模型不支持推理等级「")+effortName(selectedEffort)+translate("」，请手动选择等级。"):''].filter(Boolean).join(' ')
    unavailable.hidden = !unavailable.textContent
    const queueSwitch = changingQueue()
    const conflict = queueSwitch && changedPermissions()
    queuePanel.hidden = !queueSwitch
    queueConflict.hidden = !conflict
    carryQueue.disabled = busy || conflict || !modelInfo || effortMissing
    buttons.add.textContent = isOpenRouter() ? translate("添加 OpenRouter 账号") : translate("登录 ChatGPT")
    buttons.add.disabled = busy || (!isOpenRouter() && login?.status==='pending')
    buttons.login.hidden = isOpenRouter() || !selected
    buttons.login.disabled = busy || login?.status==='pending' || selected?.status==='loading'
    for (const kind of ['refresh','logout']) buttons[kind].hidden = !selected
    buttons.refresh.disabled = busy || selected?.status==='loading' || (!isOpenRouter() && login?.status==='pending')
    buttons.logout.disabled = busy || selected?.status==='disconnected'
    buttons.reload.hidden = !loadFailed
    buttons.reload.disabled = busy || reading
    keyField.disabled = busy
    buttons.connect.disabled = busy || !keyField.value.trim()
    provider.disabled = busy
    permissions.forEach(input=>{input.disabled=saving || (input.name==='resident' && (busy || !selected?.canInfer))})
    shareSources.disabled=saving || !currentFlow || !shareDetails.checked || !shareMembers.checked
    form.querySelector('[data-cli-policy]').hidden=policy.value!=='cli'
    const authorized=selectedAgents()
    if(!authorized.length) shareResources.checked=false
    shareResources.disabled=saving || !authorized.length
    if(!shareResources.checked || !authorized.includes('codex-cli')) probeCodex.checked=false
    probeCodex.disabled=saving || !shareResources.checked || !authorized.includes('codex-cli')
    autoReview.disabled=saving || !shareDetails.checked || policy.value!=='cli'
    if(policy.value!=='cli') autoTest.value=''
    if(!shareDetails.checked || policy.value!=='cli') autoReview.checked=false
    if(background) {
      panel.inert=saving
      background.update()
    }
    consent.disabled = saving
    if (acceptAdoption) acceptAdoption.disabled = saving
    if (review) review.input.disabled = saving
    status.textContent = loadFailed ? translate("暂时无法读取账号，请刷新。") :
      !isOpenRouter() && login?.status==='pending' ? translate("请在登录窗口完成授权。这里会自动更新。") :
      selected?.status==='loading' ? translate("正在加载账号的模型…") :
      selected?.error || (!isOpenRouter() && login?.status==='error' && login.error) ||
      (reading && accounts.length===0 ? translate("正在读取已授权的账号…") :
        selected?.canInfer ? translate("账号已授权") : accountRows.length ? translate("选择账号后可查看模型。") : translate("先授权一个账号，再选择模型。"))
    save.disabled = busy || loadFailed || !modelInfo || effortMissing || !consent.checked ||
      Boolean(acceptAdoption && !acceptAdoption.checked || review && !review.input.checked) ||
      (queueSwitch && (!carryQueue.checked || conflict))
    save.textContent = saving ? translate("正在保存…") : translate("保存设置")
  }

  async function load() {
    if (closed) return
    const refreshId = ++sequence
    clearTimeout(timer)
    reading = true
    render()
    try {
      const state = await request('/api/lead/accounts',stop.signal)
      if (closed || refreshId!==sequence) return
      accounts = state.accounts
      login = state.login
      loadFailed = false
    } catch {
      if (closed || refreshId!==sequence) return
      loadFailed = true
    } finally {
      if (!closed && refreshId===sequence) {
        reading = false
        render()
        if (login?.status==='pending' || accounts.some(account=>account.status==='loading')) {
          timer = setTimeout(load,1000)
        }
      }
    }
  }

  async function accountAction(body, popup) {
    if (busy || closed) return
    error()
    busy = true
    ++sequence
    clearTimeout(timer)
    render()
    try {
      if (body.type==='begin' && !popup) {
        const outcome = await window.threadsDesktop.beginLogin(body.profileId)
        if (outcome==='cancelled' || !dialog.open) return
        if (outcome==='blocked') throw new Error(translate("请确认工作台在线，并在桌面窗口中点击登录。"))
        if (outcome!=='opened') throw new Error(translate("登录请求超时或系统浏览器无法打开。请检查连接和默认浏览器，待当前登录结束后重试。"))
        login = {status:'pending'}
        return
      }
      const result = await request('/api/lead/accounts',stop.signal,body)
      if (!dialog.open) return
      if (popup) {
        if (typeof result.path!=='string' || !/^\/api\/lead\/login\/[a-f\d-]{36}$/iu.test(result.path)) {
          throw new Error(translate("工作台没有返回可用的登录入口。"))
        }
        if (popup.closed) throw new Error(translate("登录窗口已关闭。"))
        popup.location.replace(new URL(result.path,location.origin).href)
        pendingPopup = undefined
        login = {status:'pending'}
      }
      if (body.type==='connectOpenRouter') keyBox.hidden = true
    } catch (issue) {
      popup?.close()
      if (!closed) error(body.type==='connectOpenRouter' ? translate("无法连接 OpenRouter，请核对密钥后重试。") : issue.message)
    } finally {
      if (!closed) {
        busy = false
        await load()
      }
    }
  }

  function startLogin(profileId) {
    if (busy || login?.status==='pending') return
    const body = {type:'begin',...(profileId?{profileId}:{})}
    if (typeof window.threadsDesktop?.beginLogin==='function') return void accountAction(body)
    const popup = window.open('about:blank','_blank','popup,width=560,height=720')
    if (!popup) {
      error(translate("浏览器拦截了登录窗口，请允许工作台打开弹窗后重试。"))
      return
    }
    popup.opener = null
    pendingPopup = popup
    void accountAction(body,popup)
  }

  const resetSharing = () => {
    background?.reset()
    autoTest.value=''
    shareResources.checked = probeCodex.checked = autoReview.checked = shareSources.checked = shareDetails.checked = shareMembers.checked = shareReports.checked = consent.checked = carryQueue.checked = false
    if (acceptAdoption) acceptAdoption.checked = false
    if (review) review.input.checked = false
    residents.forEach(({input})=>{input.checked=false})
  }
  provider.onchange = () => {
    selectedProfile = selectedModel = ''
    selectedEffort = 'default'
    modelSearch.value = ''
    resetSharing()
    keyBox.hidden = true
    keyField.value = ''
    error()
    render()
  }
  profile.onchange = () => {
    selectedProfile = profile.value
    selectedModel = ''
    selectedEffort = 'default'
    modelSearch.value = ''
    resetSharing()
    render()
  }
  model.onchange = () => {
    selectedModel = model.value
    if (!queueChange || !sameAccount()) selectedEffort = 'default'
    carryQueue.checked = false
    render()
  }
  effort.onchange = () => {
    selectedEffort = effort.value
    carryQueue.checked = false
    render()
  }
  modelSearch.oninput = render
  modelSearch.onkeydown = event => { if (event.key==='Enter') event.preventDefault() }
  consent.onchange = render
  carryQueue.onchange = render
  if (acceptAdoption) acceptAdoption.onchange = render
  if (review) review.input.onchange = render
  for (const control of permissions) control.addEventListener(control===maxParallel?'input':'change',()=>{
    if(!shareMembers.checked || !shareDetails.checked) shareSources.checked=false
    consent.checked = carryQueue.checked = false
    render()
  })
  keyField.oninput = render
  keyField.onkeydown = event => { if (event.key==='Enter') event.preventDefault() }
  buttons.add.onclick = () => {
    if (isOpenRouter()) {
      keyBox.hidden = false
      keyField.focus()
      error()
    } else startLogin()
  }
  buttons.login.onclick = () => startLogin(selectedProfile)
  buttons.refresh.onclick = () => accountAction({type:'refresh',provider:provider.value,profileId:selectedProfile})
  buttons.logout.onclick = () => accountAction({type:'logout',provider:provider.value,profileId:selectedProfile})
  buttons.reload.onclick = () => load()
  buttons.connect.onclick = () => {
    const key = keyField.value.trim()
    keyField.value = ''
    if (key) void accountAction({type:'connectOpenRouter',key})
  }
  form.onsubmit = async event => {
    event.preventDefault()
    if (save.disabled) return
    const queueStamp = changingQueue() ? {queueStamp:queueChange.stamp} : {}
    const residentGrants = queueStamp.queueStamp ? oldResidents : selectedResidents()
    const config = {provider:provider.value,profileId:selectedProfile,model:selectedModel,effort:effort.value,
      policy:policy.value,maxParallel:maxParallel.valueAsNumber,
      ...(autoTest.value?{autoTest:autoTest.value}:{}),...(autoReview.checked?{autoReview:true}:{}),
      agents:queueStamp.queueStamp ? oldAgents : selectedAgents(),
      shareReports:shareReports.checked,shareMembers:shareMembers.checked,shareDetails:shareDetails.checked,
      ...(shareResources.checked?{shareResources:true}:{}),...(probeCodex.checked?{probeCodex:true}:{}),
      ...(shareSources.checked ? {shareSources:true} : {}),
      ...(residentGrants.length ? {residents:residentGrants} : {})}
    const handoffStamp = review?.input.checked ? {handoffStamp:review.stamp} : {}
    const selection=background?{background:background.selected()}:{}
    const signature = JSON.stringify({config,...selection,...queueStamp,...handoffStamp})
    if (attempt?.signature!==signature) attempt = {signature,requestId:crypto.randomUUID()}
    busy = saving = true
    error()
    render()
    let result
    try {
      result = await request('/api/lead',stop.signal,{type:'configure',requestId:attempt.requestId,
        projectId:project.id,expectedOwner:owner,version,config,consent:true,...selection,...queueStamp,...handoffStamp,
        ...(acceptAdoption?.checked ? {adopt:true} : {})})
    } catch (issue) {
      if (!closed) {
        busy = saving = false
        error(issue.message)
        render()
      }
      return
    }
    if (dialog.open) {
      // Keep the old composer inert until the new conversation and its
      // controls are ready. Never submit a draft on successful setup.
      let afterClose
      try { afterClose=await onSaved?.(result) }
      catch {
        error(translate("设置已保存。页面更新失败，请关闭窗口并刷新，无需重新保存。"))
        for(const button of form.querySelectorAll('.lead-close,.lead-cancel')) button.disabled=false
        return
      }
      if(dialog.open) {
        dialog.close()
        if(typeof afterClose==='function') afterClose()
      }
    }
  }
  form.querySelectorAll('.lead-close,.lead-cancel').forEach(button=>{button.onclick=()=>dialog.close()})
  dialog.addEventListener('close',()=>{
    closed = true
    stop.abort()
    clearTimeout(timer)
    pendingPopup?.close()
    keyField.value = ''
    dialog.remove()
    if (activeDialog===dialog) activeDialog = undefined
    if (restoreFocus?.isConnected && document.activeElement===document.body) restoreFocus.focus()
  },{once:true})
  document.body.append(dialog)
  activeDialog = dialog
  dialog.showModal()
  void load()
  return dialog
}
