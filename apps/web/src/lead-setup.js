const providers = {'codex-subscription':'ChatGPT 订阅',openrouter:'OpenRouter'}
const agents = [['claude-cli','Claude Code'],['codex-cli','Codex CLI'],['agy-cli','Antigravity']]
const efforts = {none:'无',minimal:'极低',low:'低',medium:'中',high:'高',xhigh:'极高',max:'最高',ultra:'超高',persistent:'持续'}
let activeDialog

async function request(path, signal, body) {
  const response = await fetch(path, {
    cache:'no-store', credentials:'same-origin', redirect:'error',
    signal:AbortSignal.any([signal,AbortSignal.timeout(body?60000:10000)]),
    ...(body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {}),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(typeof data.error==='string' ? data.error : '工作台暂时无法处理此操作。')
  return data
}

function options(select, rows, value) {
  const previous = Array.from(select.options, option=>[option.value,option.textContent])
  if (JSON.stringify(previous)!==JSON.stringify(rows)) {
    select.replaceChildren(...rows.map(([id,label])=>new Option(label,id)))
  }
  if (select.value!==value) select.value=rows.some(([id])=>id===value)?value:''
}

function modelLabel({id,label}) {
  const name = label && label!==id ? label+' · '+id : id
  return id.startsWith('~') ? name+'（可变别名）' : name
}

export function openLeadSetup({project,onSaved}) {
  if (activeDialog?.open) return activeDialog
  const restoreFocus = document.activeElement
  const dialog = document.createElement('dialog')
  dialog.className = 'lead-setup'
  dialog.setAttribute('aria-labelledby','lead-setup-title')
  dialog.innerHTML = `
    <form>
      <header>
        <div><h2 id="lead-setup-title">自建 Coordinator</h2><p class="lead-project"></p></div>
        <button type="button" class="lead-close" aria-label="关闭" autofocus>×</button>
      </header>
      <div class="lead-setup-body">
        <section aria-labelledby="lead-account-title">
          <h3 id="lead-account-title">账号与模型</h3>
          <div class="lead-grid">
            <div><label for="lead-provider">服务</label><select id="lead-provider" name="provider">
              ${Object.entries(providers).map(([id,label])=>`<option value="${id}">${label}</option>`).join('')}
            </select></div>
            <div><label for="lead-profile">账号</label><select id="lead-profile" name="profile"></select></div>
          </div>
          <div class="lead-account-actions">
            <button class="secondary" type="button" data-account="add"></button>
            <button class="secondary" type="button" data-account="login" hidden>重新登录</button>
            <button class="secondary" type="button" data-account="refresh" hidden>刷新模型</button>
            <button class="secondary" type="button" data-account="logout" hidden>退出账号</button>
            <button class="secondary" type="button" data-account="reload" hidden>刷新账号状态</button>
          </div>
          <div class="lead-key" hidden>
            <label>OpenRouter 密钥
              <input type="password" maxlength="262" autocomplete="off" autocapitalize="off" spellcheck="false">
            </label>
            <button class="secondary" type="button" data-account="connect">连接</button>
            <p>工作台只在内存中使用密钥连接 OpenRouter。重启后须重新输入同一密钥。重新连接原账号后，已授权的排队工作可继续。</p>
          </div>
          <p class="lead-account-status" role="status" aria-live="polite"></p>
          <div class="lead-model-filter" hidden>
            <label for="lead-model-search">搜索模型</label>
            <input id="lead-model-search" type="search" placeholder="输入模型名称或 ID" autocomplete="off" spellcheck="false">
            <p class="lead-model-search-status" role="status" hidden></p>
          </div>
          <div class="lead-grid">
            <div><label for="lead-model">模型</label><select id="lead-model" name="model" aria-describedby="lead-model-note"></select></div>
            <div><label for="lead-effort">推理等级</label><select id="lead-effort" name="effort"></select></div>
          </div>
          <p class="lead-model-alias" hidden>可变别名 <code></code> 由上游解析，实际模型以回执为准。</p>
          <p id="lead-model-note">授权后可选择账号与模型。更换账号或服务会开启一段新的主对话上下文。</p>
        </section>
        <section aria-labelledby="lead-work-title">
          <h3 id="lead-work-title">派单权限</h3>
          <div class="lead-grid">
            <div><label for="lead-policy">执行策略</label><select id="lead-policy" name="policy"><option value="confirm">逐项确认</option><option value="auto">自动执行文本任务</option></select></div>
            <label>并行任务上限<input name="maxParallel" type="number" min="1" max="24" step="1" required></label>
          </div>
          <p>自动模式仅直接执行文本任务。仓库任务和归档仍需逐项确认。</p>
          <fieldset>
            <legend>可派发的成员</legend>
            <div class="lead-agents">${agents.map(([value,label])=>`<label><input type="checkbox" name="agent" value="${value}">${label}</label>`).join('')}</div>
          </fieldset>
        </section>
        <section aria-labelledby="lead-sharing-title">
          <h3 id="lead-sharing-title">发送范围</h3>
          <p>所选模型会收到本次主对话、任务状态、要求和回报的摘录。后台汇总会使用模型额度。你与成员的单独对话留在成员会话中。登录令牌不写入项目数据库。</p>
          <label class="lead-checkbox"><input type="checkbox" name="shareDetails">允许按需查阅本次协调中已派任务的完整要求和回报</label>
          <label class="lead-checkbox"><input type="checkbox" name="shareMembers">纳入本项目原有 CLI 成员名单及已发布资料的名称和版本</label>
          <label class="lead-checkbox"><input type="checkbox" name="shareReports">纳入已绑定 Desktop 成员主动来信的摘录</label>
          <label class="lead-checkbox lead-consent"><input type="checkbox" name="consent">我同意发送上述内容，允许所选模型在后台处理已授权的回报</label>
        </section>
        <p class="error lead-error" role="alert" hidden></p>
      </div>
      <footer>
        <button type="button" class="secondary lead-cancel">取消</button>
        <button type="submit" class="primary">保存设置</button>
      </footer>
    </form>`
  dialog.querySelector('.lead-project').textContent = project.name || ''
  const form = dialog.querySelector('form')
  const {provider,profile,model,effort,policy,maxParallel,shareReports,shareMembers,shareDetails,consent} = form.elements
  const keyBox = dialog.querySelector('.lead-key')
  const keyField = keyBox.querySelector('input')
  const modelFilter = dialog.querySelector('.lead-model-filter')
  const modelSearch = modelFilter.querySelector('input')
  const searchStatus = modelFilter.querySelector('p')
  const aliasNote = dialog.querySelector('.lead-model-alias')
  const aliasId = aliasNote.querySelector('code')
  const status = dialog.querySelector('.lead-account-status')
  const errorBox = dialog.querySelector('.lead-error')
  const save = form.querySelector('[type=submit]')
  const permissions = form.querySelectorAll('[name=policy],[name=maxParallel],input[type=checkbox]')
  const buttons = Object.fromEntries(Array.from(form.querySelectorAll('[data-account]'),button=>[button.dataset.account,button]))
  const owner = project.coordinator?.id ?? null
  const version = project.lead?.version ?? 0
  const lead = project.lead
  provider.value = Object.hasOwn(providers,lead?.provider) ? lead.provider : 'codex-subscription'
  policy.value = lead?.policy === 'auto' ? 'auto' : 'confirm'
  maxParallel.value = lead?.maxParallel ?? 2
  shareMembers.checked = Boolean(lead?.shareMembers)
  shareReports.checked = Boolean(lead?.shareReports)
  shareDetails.checked = Boolean(lead?.shareDetails)
  form.querySelectorAll('[name=agent]').forEach(input=>{input.checked = lead?.agents?.includes(input.value) ?? false})
  let selectedProfile = lead?.profileId ?? ''
  let selectedModel = lead?.model ?? ''
  let selectedEffort = lead?.effort ?? 'default'
  let accounts = [], login, timer, pendingPopup, attempt
  let reading = false, busy = false, saving = false, closed = false, loadFailed = false, sequence = 0
  const stop = new AbortController()
  const isOpenRouter = () => provider.value==='openrouter'
  const selectedAccount = () => accounts.find(row=>row.provider===provider.value && row.profileId===selectedProfile)

  function error(message = '') {
    errorBox.textContent = message
    errorBox.hidden = !message
  }

  function render() {
    const selected = selectedAccount()
    const accountRows = accounts.filter(row=>row.provider===provider.value)
    const accountsList = accountRows.map((row,index)=>[row.profileId,
      '账号 '+(index+1)+' · '+row.profileId.slice(-6)+(row.canInfer?'':'（不可用）')])
    if (selectedProfile && !selected) accountsList.push([selectedProfile,'已设置的账号（不可用）'])
    options(profile,[['','选择账号'],...accountsList],selectedProfile)
    profile.disabled = !accountsList.length || busy
    const models = selected?.canInfer ? selected.models : []
    const searchable = models.length>12
    const query = searchable ? modelSearch.value.trim().toLowerCase() : ''
    const visibleModels = query ? models.filter(row=>
      row.id.toLowerCase().includes(query) || row.label?.toLowerCase().includes(query)) : models
    modelFilter.hidden = !searchable
    modelSearch.disabled = busy
    options(model,[['','选择模型'],...visibleModels.map(row=>[row.id,modelLabel(row)])],selectedModel)
    model.disabled = !visibleModels.length || busy
    const modelInfo = visibleModels.find(row=>row.id===selectedModel)
    // A filter can hide a selection without replacing it or changing its effort.
    const searchMessage = !visibleModels.length ? '没有匹配的模型。' :
      selectedModel && !modelInfo ? '当前模型不在搜索结果中。清除搜索或明确选择一个结果。' : ''
    searchStatus.hidden = !query || !searchMessage
    searchStatus.textContent = query ? searchMessage : ''
    const alias = modelInfo?.id.startsWith('~') ? modelInfo.id : ''
    aliasNote.hidden = !alias
    aliasId.textContent = alias
    const modelEfforts = [...new Set((modelInfo?.efforts ?? []).filter(value=>typeof value==='string' && value!=='default'))]
    options(effort,[['default','默认'],...modelEfforts.map(value=>[value,Object.hasOwn(efforts,value)?efforts[value]:value])],
      modelEfforts.includes(selectedEffort) ? selectedEffort : 'default')
    effort.disabled = !modelEfforts.length || busy
    buttons.add.textContent = isOpenRouter() ? '添加 OpenRouter 账号' : '登录 ChatGPT'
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
    permissions.forEach(input=>{input.disabled=saving})
    status.textContent = loadFailed ? '暂时无法读取账号，请刷新。' :
      !isOpenRouter() && login?.status==='pending' ? '请在登录窗口完成授权。这里会自动更新。' :
      selected?.status==='loading' ? '正在加载账号的模型…' :
      selected?.error || (!isOpenRouter() && login?.status==='error' && login.error) ||
      (reading && accounts.length===0 ? '正在读取已授权的账号…' :
        selected?.canInfer ? '账号已授权' : accountRows.length ? '选择账号后可查看模型。' : '先授权一个账号，再选择模型。')
    save.disabled = busy || loadFailed || !modelInfo || !consent.checked
    save.textContent = saving ? '正在保存…' : '保存设置'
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
      const result = await request('/api/lead/accounts',stop.signal,body)
      if (!dialog.open) return
      if (popup) {
        if (typeof result.path!=='string' || !/^\/api\/lead\/login\/[a-f\d-]{36}$/iu.test(result.path)) {
          throw new Error('工作台没有返回可用的登录入口。')
        }
        if (popup.closed) throw new Error('登录窗口已关闭。')
        popup.location.replace(new URL(result.path,location.origin).href)
        pendingPopup = undefined
        login = {status:'pending'}
      }
      if (body.type==='connectOpenRouter') keyBox.hidden = true
    } catch (issue) {
      popup?.close()
      if (!closed) error(body.type==='connectOpenRouter' ? '无法连接 OpenRouter，请核对密钥后重试。' : issue.message)
    } finally {
      if (!closed) {
        busy = false
        await load()
      }
    }
  }

  function startLogin(profileId) {
    if (busy || login?.status==='pending') return
    const popup = window.open('about:blank','_blank','popup,width=560,height=720')
    if (!popup) {
      error('浏览器拦截了登录窗口，请允许工作台打开弹窗后重试。')
      return
    }
    popup.opener = null
    pendingPopup = popup
    void accountAction({type:'begin',...(profileId?{profileId}:{})},popup)
  }

  const resetSharing = () => {
    shareDetails.checked = shareMembers.checked = shareReports.checked = consent.checked = false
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
    selectedEffort = 'default'
    render()
  }
  effort.onchange = () => {selectedEffort = effort.value}
  modelSearch.oninput = render
  modelSearch.onkeydown = event => { if (event.key==='Enter') event.preventDefault() }
  consent.onchange = render
  for(const control of permissions) if(control!==consent) control.addEventListener('change',()=>{
    consent.checked=false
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
    const config = {provider:provider.value,profileId:selectedProfile,model:selectedModel,effort:effort.value,
      policy:policy.value,maxParallel:maxParallel.valueAsNumber,
      agents:Array.from(form.querySelectorAll('[name=agent]:checked'),input=>input.value),
      shareReports:shareReports.checked,shareMembers:shareMembers.checked,shareDetails:shareDetails.checked}
    const signature = JSON.stringify(config)
    if (attempt?.signature!==signature) attempt = {signature,requestId:crypto.randomUUID()}
    busy = saving = true
    error()
    render()
    let result
    try {
      result = await request('/api/lead',stop.signal,{type:'configure',requestId:attempt.requestId,
        projectId:project.id,expectedOwner:owner,version,config,consent:true})
    } catch (issue) {
      if (!closed) {
        busy = saving = false
        error(issue.message)
        render()
      }
      return
    }
    if (dialog.open) {
      dialog.close()
      onSaved?.(result)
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
