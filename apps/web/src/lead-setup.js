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
  const retainedCodex = currentFlow && !project.lead?.handoff && project.coordinator?.managed
  const members = (project.threads ?? []).filter(thread=>project.residentDispatch && thread.status==='open' && thread.sessionId &&
    Object.hasOwn(residentProviders,thread.provider))
  const lead = project.lead
  const editing = Boolean(lead?.profileId && Object.hasOwn(providers,lead.provider))
  const accountFields = `
        <details class="lead-options lead-account" data-lead-accounts ${editing?'':'open'}>
          <summary>${translate("模型账号")}<span data-account-caption></span></summary>
          <div class="lead-option-fields">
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
            ${editing?`<p>${translate("更换账号或服务会开启一段新对话。")}</p>`:''}
          </div>
        </details>`
  const modelFields = `
          <div class="lead-model-filter" hidden>
            <label for="lead-model-search">${translate("搜索模型")}</label>
            <input id="lead-model-search" type="search" placeholder="${translate("输入模型名称或 ID")}" autocomplete="off" spellcheck="false">
            <p class="lead-model-search-status" role="status" hidden></p>
          </div>
          <div><label for="lead-model">${translate("模型")}</label><select id="lead-model" name="model"></select></div>
          <details class="lead-options lead-effort" data-lead-effort>
            <summary>${translate("推理等级")}<span data-effort-caption></span></summary>
            <div class="lead-option-fields"><label for="lead-effort">${translate("推理等级")}</label><select id="lead-effort" name="effort"></select></div>
          </details>
          <p class="lead-model-alias" hidden>${translate("可变别名")} <code></code> ${translate("由上游解析，实际模型以回执为准。")}</p>
          <p class="lead-model-unavailable" role="status" hidden></p>
  `
  const dialog = document.createElement('dialog')
  dialog.className = 'lead-setup'
  dialog.setAttribute('aria-labelledby','lead-setup-title')
  dialog.innerHTML = `
    <form>
      <header>
        <div><h2 id="lead-setup-title">${editing?translate("模型设置"):translate("连接模型")}</h2><p class="lead-project"></p></div>
        <button type="button" class="lead-close" aria-label="${translate("关闭")}" autofocus>×</button>
      </header>
      <div class="lead-setup-body">
        <section class="lead-model-settings">
          ${editing ? modelFields : accountFields}
          ${editing ? accountFields : modelFields}
          <fieldset class="lead-queue-change" hidden>
            <legend>${translate("保留未发送的队列")}</legend>
            <p class="lead-queue-summary"></p>
            <p>${translate("已发送的请求不会重试。保存后仍须点击「继续队列」。")}</p>
            <p class="lead-queue-conflict" role="status" hidden>${translate("切换队列模型时，请保持成员、共享权限、执行策略和并行任务上限不变。")}</p>
            <label class="lead-checkbox"><input type="checkbox" name="carryQueue">${translate("我同意未发送的队列使用新模型或推理等级")}</label>
          </fieldset>
        </section>
        ${adopt ? `<section class="lead-adopt" aria-labelledby="lead-adopt-title">
          <h3 id="lead-adopt-title">${translate("切换原 Codex 主会话")}</h3>
          <p><strong class="lead-adopt-name"></strong> ${translate("将移到右栏。原会话和历史保留在本机，你仍可直接与它对话，也可临时切回原 Codex 主会话。")}</p>
          <p>${translate("请先处理原主会话正在执行、排队或待核对的工作。")}</p>
          <label class="lead-checkbox"><input type="checkbox" name="adopt">${translate("确认将原 Codex 主会话移到右栏")}</label>
        </section>` : retainedCodex ? `<section class="lead-adopt" aria-labelledby="lead-adopt-title">
          <h3 id="lead-adopt-title">${translate("原 Codex 会话")}</h3>
          <p>${translate("原会话和历史会保留。已有原生会话时，可从中栏切回原 Codex。")}</p>
        </section>` : ''}
        <section class="lead-optional">
          <details class="lead-options" data-lead-members>
            <summary>${translate("添加或管理协作成员")}</summary>
            <div class="lead-option-fields">
              <fieldset>
                <legend>${translate("可帮你做事的本机助手")}</legend>
                <div class="lead-agents">${agents.map(([value,label])=>`<label><input type="checkbox" name="agent" value="${value}">${label}</label>`).join('')}</div>
              </fieldset>
              ${members.length ? `<fieldset class="lead-residents">
                <legend>${translate("可派发的常驻成员")}</legend>
                <p>${translate("{0}成员沿用原软件的权限与会话上下文，回报可能引用旧对话。每次派发都需确认。", currentFlow?translate("所选模型可见勾选成员的代号、Threads 编号、状态和派单回报。"):translate("所选模型可见勾选成员的名称、Threads 编号、状态和派单回报。"))}</p>
                <div class="lead-resident-list"></div>
              </fieldset>` : ''}
              <div class="lead-member-policy">
                <label for="lead-policy">${translate("执行策略")}</label>
                <select id="lead-policy" name="policy"><option value="cli">${translate("授权范围内自动执行 CLI 任务")}</option><option value="confirm">${translate("逐项确认")}</option><option value="auto">${translate("自动执行文本任务")}</option></select>
                <p data-cli-description>${translate("所选 CLI 可自动评审文本、只读调研当前提交、在独立副本中改代码，并归档已验收的空闲成员。共享附件、未授权的测试和桌面会话派发需要确认。")}</p>
              </div>
            </div>
          </details>
          ${project.projectBackground && backgroundUI && !project.lead?`<details class="lead-options" data-lead-background>
            <summary>${translate("添加要分享的项目背景")}</summary>
            <section class="project-background lead-option-fields"></section>
          </details>`:''}
          <details class="lead-options" data-lead-advanced>
            <summary>${translate("更多权限与设置")}</summary>
            <div class="lead-option-fields">
              <label>${translate("并行任务上限")}<input name="maxParallel" type="number" min="1" max="24" step="1" required></label>
              <div data-cli-policy hidden>
                <label for="lead-auto-test">${translate("允许在隔离副本自动运行的项目测试")}</label>
                <select id="lead-auto-test" name="autoTest">
                  <option value="">${translate("运行前确认")}</option><option value="node">node --test</option><option value="npm">npm test</option>
                </select>
                <label class="lead-checkbox"><input type="checkbox" name="autoReview">${translate("由 Coordinator 验收新派发的 CLI 任务，符合条件时继续已安排的后续工作")}</label>
                <p>${translate("需要共享完整的任务要求和回报。助手只可检查文本及有明确引用的只读调研。代码改动由你检查和合并。")}</p>
              </div>
              <label class="lead-checkbox"><input type="checkbox" name="shareResources">${translate("允许按任务难度选择新 CLI 成员，分享所选 CLI 的模型预设与本项目近期交付统计")}</label>
              <label class="lead-checkbox"><input type="checkbox" name="probeCodex">${translate("另向本机 Codex 查询可见模型和账号额度，分享给主模型")}</label>
              <label class="lead-checkbox"><input type="checkbox" name="shareDetails">${translate("允许按需查阅本次协调中已派任务的完整要求和回报")}</label>
              <label class="lead-checkbox"><input type="checkbox" name="shareMembers">${translate("纳入本项目原有 CLI 成员{0}及已发布资料的名称和版本", currentFlow?translate("代号"):translate("名单"))}</label>
              <label class="lead-checkbox" ${currentFlow?'':'hidden'}><input type="checkbox" name="shareSources">${translate("允许模型读取已批准任务的当前版本附件。需要同时启用完整任务内容和资料索引。")}</label>
              <label class="lead-checkbox"><input type="checkbox" name="shareReports">${translate("纳入已绑定 Desktop 成员主动来信的摘录")}</label>
            </div>
          </details>
        </section>
        <section class="lead-sharing">
          <p>${translate("对话和相关任务的状态、要求与回报摘录会发送给所选模型。已验收的调研可能附带近期摘要和原提交位置。你与成员的私聊留在成员会话中。后台整理回报也会使用模型额度。")}</p>
          <p class="lead-scope" data-members-caption></p>
          <p class="lead-scope" data-automation-caption hidden></p>
          <p class="lead-scope" data-background-caption hidden></p>
          <p class="lead-scope" data-sharing-caption hidden></p>
          <p class="lead-scope lead-scope-warning" data-resident-warning role="status" hidden>${translate("原来授权的部分桌面会话已解绑或换绑。保存将移除这些授权。")}</p>
          <label class="lead-checkbox lead-consent"><input type="checkbox" name="consent"><span></span></label>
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
  const accountPanel = form.querySelector('[data-lead-accounts]')
  const accountCaption = form.querySelector('[data-account-caption]')
  const effortPanel = form.querySelector('[data-lead-effort]')
  const effortCaption = form.querySelector('[data-effort-caption]')
  const cliDescription = form.querySelector('[data-cli-description]')
  const membersCaption = form.querySelector('[data-members-caption]')
  const automationCaption = form.querySelector('[data-automation-caption]')
  const backgroundCaption = form.querySelector('[data-background-caption]')
  const sharingCaption = form.querySelector('[data-sharing-caption]')
  const residentWarning = form.querySelector('[data-resident-warning]')
  const consentLabel = consent.closest('label')
  const consentText = consentLabel.querySelector('span')
  const status = dialog.querySelector('.lead-account-status')
  const errorBox = dialog.querySelector('.lead-error')
  const save = form.querySelector('[type=submit]')
  const buttons = Object.fromEntries(Array.from(form.querySelectorAll('[data-account]'),button=>[button.dataset.account,button]))
  const owner = project.coordinator?.id ?? null
  const version = lead?.version ?? 0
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
    return {grant,input,name:name.textContent,detail:detail.textContent}
  })
  const panel=form.querySelector('.project-background')
  const background=panel?backgroundUI.backgroundFields(panel,project,()=>{
    consent.checked=false
    render()
  }):undefined
  if(background) {
    // The standalone background editor has its own defaults. Setup requires
    // an explicit choice before the project name is included.
    form.elements.backgroundName.checked = false
    dialog.addEventListener('close',background.close,{once:true})
  }
  form.addEventListener('invalid',event=>{
    const details = event.target.closest('details')
    if(details) details.open = true
  },true)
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

  const sharingChoices = [
    [shareDetails,translate("完整任务要求与回报")],
    [shareMembers,translate("原有成员与资料索引")],
    [shareSources,translate("已批准任务的资料正文")],
    [shareReports,translate("桌面成员来信摘录")],
    [shareResources,translate("CLI 模型预设与近期交付统计")],
    [probeCodex,translate("Codex 可用模型与账号额度")],
  ]
  const join = items => new Intl.ListFormat(language).format(items)
  const needsConsent = () => !sameAccount() || changedPermissions()

  function renderScope() {
    const activeAgents = selectedAgents()
    const activeResidents = residents.filter(({input})=>input.checked)
    const memberScope = []
    if(activeAgents.length) {
      const cliNames = agents.filter(([id])=>activeAgents.includes(id)).map(([,name])=>name)
      memberScope.push(translate("{0}，{1}。",join(cliNames),policy.selectedOptions[0].label))
    }
    if(activeResidents.length) {
      const residentNames = activeResidents.map(({name,detail})=>name+' ('+detail+')')
      memberScope.push(translate("桌面会话 {0}，每次派发都需确认。",join(residentNames)))
    }
    membersCaption.textContent = memberScope.join(' ') || translate("只对话，未授权协作成员。")
    cliDescription.hidden = policy.value!=='cli' || !activeAgents.length
    const automation = [
      autoTest.value && translate("自动运行 {0}",autoTest.selectedOptions[0].label),
      autoReview.checked && translate("自动检查符合条件的交付"),
    ].filter(Boolean)
    automationCaption.textContent = automation.length ? translate("还允许{0}。",join(automation)) : ''
    automationCaption.hidden = !automation.length

    const selectedBackground = background?.selected() ?? (sameAccount()?lead.background:undefined)
    const backgroundScope = [
      selectedBackground?.name && translate("项目名称「{0}」",selectedBackground.name),
      selectedBackground?.note && translate("项目说明与已填写的出处"),
      selectedBackground?.sources?.length && translate("{0} 份资料摘录",selectedBackground.sources.length),
    ].filter(Boolean)
    const backgroundUse = policy.value==='cli' && selectedBackground?.allowCli ?
      translate("允许所选 CLI 自动使用此背景。") :
      policy.value!=='confirm' && selectedBackground?.allowAuto ?
        translate("允许自动文本任务使用此背景。") : ''
    backgroundCaption.textContent = backgroundScope.length ? translate("发送的项目背景包括{0}。",join(backgroundScope))+' '+backgroundUse :
      lead?.background && !sameAccount() ? translate("更换账号后，需重新选择要分享的项目背景。") :
        translate("未选择发送项目背景。")
    backgroundCaption.hidden = !project.projectBackground && !selectedBackground

    const shares = sharingChoices.filter(([control])=>control.checked).map(([,label])=>label)
    sharingCaption.textContent = shares.length ? translate("额外分享{0}。",join(shares)) : ''
    sharingCaption.hidden = !shares.length
    residentWarning.hidden = !sameAccount() || oldResidents.every(old=>residents.some(({grant})=>sameResident(grant,old)))
    consentLabel.hidden = !needsConsent()
    consentText.textContent = memberScope.length ? translate("我同意以上成员权限和发送范围。") : translate("我同意以上发送范围。")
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
    accountCaption.textContent = selected ? providers[provider.value]+' · '+selected.profileId.slice(-6) : providers[provider.value]
    if(loadFailed || !reading && !selected?.canInfer) accountPanel.open = true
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
    effortPanel.hidden = !modelEfforts.length && !effortMissing
    effortCaption.textContent = effortMissing ? '' : effortName(selectedEffort)
    if(effortMissing) effortPanel.open = true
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
    const authorized=selectedAgents()
    form.querySelector('[data-cli-policy]').hidden=policy.value!=='cli' || (!authorized.length && !autoTest.value && !autoReview.checked)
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
    renderScope()
    consent.disabled = saving
    if (acceptAdoption) acceptAdoption.disabled = saving
    if (review) review.input.disabled = saving
    status.textContent = loadFailed ? translate("暂时无法读取账号，请刷新。") :
      !isOpenRouter() && login?.status==='pending' ? translate("请在登录窗口完成授权。这里会自动更新。") :
      selected?.status==='loading' ? translate("正在加载账号的模型…") :
      selected?.error || (!isOpenRouter() && login?.status==='error' && login.error) ||
      (reading && accounts.length===0 ? translate("正在读取已授权的账号…") :
        selected?.canInfer ? translate("账号已授权") : accountRows.length ? translate("选择账号后可查看模型。") : translate("先授权一个账号，再选择模型。"))
    save.disabled = busy || loadFailed || !modelInfo || effortMissing || (needsConsent() && !consent.checked) ||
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
    if(background) {
      background.reset()
      form.elements.backgroundName.checked = false
    }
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
        projectId:project.id,expectedOwner:owner,version,config,consent:true,allowReported:true,...selection,...queueStamp,...handoffStamp,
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
