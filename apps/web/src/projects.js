// A native browser file picker cannot give the WSL server an absolute path.
// Browse through the same-origin workbench instead. Only directory names cross the wire.
async function loadList(endpoint, query = {}) {
  const r = await fetch('/api/' + endpoint + '?' + new URLSearchParams(query), {cache: 'no-store'})
  const result = await r.json()
  if (!r.ok) throw Error(result.error || '列表暂时不可用，请手动输入。')
  return result
}

function directoryPicker(form, chooseName, esc, icon) {
  const path = form.elements.path
  const browse = form.querySelector('[data-browse]')
  const box = form.querySelector('.folder-picker')
  let sequence = 0
  async function open(at) {
    const serial = ++sequence
    box.hidden = false
    browse.setAttribute('aria-expanded', 'true')
    box.innerHTML = '<p role="status">正在读取目录…</p>'
    try {
      const listing = await loadList('directories', at ? {path:at} : {})
      if (serial !== sequence || !box.isConnected) return
      box.innerHTML = `<div class="line folder-current">
        <button type="button" aria-label="上一级" title="上一级" ${listing.parent ? '' : 'disabled'}>${icon('back')}</button>
        <span title="${esc(listing.path)}">${esc(listing.path)}</span></div>
        <div class="folder-list">${listing.entries.map(({name}) =>
          `<button type="button">${icon('folder')}<span class="truncate">${esc(name)}</span></button>`).join('') ||
          '<p>没有可选的子目录</p>'}</div>
        <div class="line folder-actions"><button type="button" class="secondary">选择此目录</button></div>`
      box.querySelector('.folder-current button').onclick = () => open(listing.parent)
      box.querySelectorAll('.folder-list button').forEach((button,i) => {
        button.onclick = () => open(listing.entries[i].path)
      })
      box.querySelector('.folder-actions button').onclick = () => {
        path.value = listing.path
        path.dispatchEvent(new Event('input'))
        close()
        path.focus()
      }
    } catch (error) {
      if (serial !== sequence || !box.isConnected) return
      box.innerHTML = `<p role="alert">${esc(error.message)}</p><button class="secondary" type="button">返回主目录</button>`
      box.querySelector('button').onclick = () => open()
    }
  }
  function close() {
    ++sequence
    box.hidden = true
    browse.setAttribute('aria-expanded','false')
  }
  path.oninput = () => {
    if (form.dataset.source === 'local') chooseName(path.value)
  }
  browse.onclick = () => box.hidden ? open(path.value.trim()) : close()
  return close
}

export function projectDialog(project, {dialog, modal, change, select, icon, esc, notify}) {
  const edit = !!project
  const title = edit ? '项目设置' : '新建项目'
  const sources = [['empty','plus','空白项目'],['local','folder','本机目录'],['github','branch','GitHub']]
  const body = `
    ${edit ? '' : `<div class="project-sources" role="group" aria-label="项目来源">
      ${sources.map(([value,symbol,label])=>`<button type="button" data-source="${value}">${icon(symbol)}${label}</button>`).join('')}
    </div>`}
    <div class="github-source" hidden>
      <label for="repo-input">GitHub 仓库</label>
      <input type="text" name="repository" id="repo-input" placeholder="所有者/仓库名 或 GitHub 仓库链接" maxlength="360" autocomplete="off" spellcheck="false">
      <div class="repo-list"></div>
    </div>
    <div class="project-location">
      <label for="project-path">本机目录</label>
      <div class="line">
        <input name="path" type="text" id="project-path" value="${esc(project?.path)}"
          maxlength="4096" placeholder="输入本机绝对路径" autocomplete="off" spellcheck="false">
        <button type="button" class="secondary" data-browse aria-expanded="false">${icon('folder')}浏览</button>
      </div>
      <div class="folder-picker" hidden></div>
    </div>
    <p class="source-note"></p>
    <label>项目名称<input name="name" maxlength="200" value="${esc(project?.name)}" required placeholder="给项目起个名字" autocomplete="off"></label>
    <details class="project-extra"${edit?' open':''}>
      <summary>环境设置</summary>
      <label>环境标签<input name="environment" maxlength="100" value="${esc(project?.environment)}" placeholder="默认使用本机环境"></label>
    </details>`
  dialog(title, body, edit ? '保存' : '创建项目', async fields => {
    const fromGit = form.dataset.source === 'github'
    const previous = submit.textContent
    if (fromGit) submit.textContent = '正在克隆…'
    const controls = [...form.querySelectorAll('button:not([type=submit]),input')].filter(el=>!el.disabled)
    controls.forEach(el=>{el.disabled=true})
    try {
      const id = await change(edit ? 'editProject' : 'createProject',
        {name:fields.name,environment:fields.environment,path:fields.path || '',projectId:project?.id,
          ...(fromGit ? {repository:fields.repository} : {})})
      if (!edit && form.isConnected && modal.open) select(id)
      else if (!edit) notify('已创建项目「'+fields.name+'」')
    } finally {
      submit.textContent = previous
      controls.forEach(el=>{el.disabled=false})
    }
  })
  modal.className = 'project-dialog'
  const form = modal.querySelector('form')
  const submit = form.querySelector('button[type=submit]')
  const {path,repository,name} = form.elements
  let repos, suggested='', customized=edit
  const locations = {local:path.value,github:''}
  function chooseName(input) {
    const value = input.trim().split('/').filter(Boolean).at(-1)?.replace(/\.git$/i,'') || ''
    if (!customized && !['github.com','https:'].includes(value)) name.value = suggested = value
  }
  name.oninput = () => {customized=!!name.value && name.value!==suggested}
  const closePicker = directoryPicker(form, chooseName, esc, icon)
  const repoList = form.querySelector('.repo-list')
  function showRepos() {
    if (!repos) return
    const term = repository.value.trim().toLowerCase()
    const options = repos.filter(value=>value.toLowerCase().includes(term) && value.toLowerCase()!==term)
    repoList.innerHTML = repos.length ? options.map(value=>
      `<button type="button">${icon('branch')}<span class="truncate">${esc(value)}</span></button>`).join('')
      : '<p>未读取到仓库列表。可直接粘贴链接，私有仓库需要本机已获访问权限。</p>'
    repoList.querySelectorAll('button').forEach((button,i)=>{
      button.onclick=()=>{
        repository.value=options[i]
        chooseName(repository.value)
        repoList.replaceChildren()
        name.focus()
      }
    })
  }
  repository.oninput = () => {chooseName(repository.value);showRepos()}
  function source(value) {
    if (form.dataset.source) locations[form.dataset.source]=path.value
    form.dataset.source=value
    const github=value==='github', empty=value==='empty'
    form.querySelectorAll('button[data-source]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.source===value)))
    form.querySelector('.github-source').hidden=!github
    form.querySelector('.project-location').hidden=empty
    form.querySelector('label[for=project-path]').textContent=github?'克隆到（父目录，可留空）':'本机目录'
    repository.disabled=!github
    repository.required=github
    path.disabled=empty
    path.required=!edit && value==='local'
    path.placeholder=github?'自动分配私有目录':'输入本机绝对路径'
    path.value=locations[value]||''
    form.querySelector('.error').textContent=''
    form.querySelector('.source-note').textContent=edit?'更换目录会解除此项目的会话绑定。'
      :github?'创建时克隆到新的子目录，保留已有文件。'
      :empty?'创建 Coordinator 时自动分配本机目录。':'使用已有的本机目录，开发任务会读取已提交的代码。'
    closePicker()
    if (github && !repos) {
      repoList.innerHTML='<p role="status">正在读取本机 GitHub 账户的仓库…</p>'
      loadList('github-repos').then(result=>{repos=result.repos;showRepos()}).catch(()=>{repos=[];showRepos()})
    }
    chooseName(github?repository.value:path.value)
    const focus = edit || empty ? name : github ? repository : path
    focus.focus()
  }
  form.querySelectorAll('button[data-source]').forEach(button=>{button.onclick=()=>source(button.dataset.source)})
  source(edit?'local':'empty')
  if (edit) {
    // A long-running workbench can serve newer static assets before its
    // backend has been restarted. Never offer a binding it cannot store.
    if(project.residentDispatch) residentMembers(form,project,{change,select,modal,esc,notify})
    const remove=document.createElement('button')
    remove.type='button'
    remove.className='delete-link'
    remove.textContent='删除项目'
    form.querySelector('footer').prepend(remove)
    remove.onclick=()=>{
      dialog('删除项目',`<p class="delete-warning">将从 Threads 删除「<strong>${esc(project.name)}</strong>」的聊天记录、成员绑定、任务和共享资料。此操作无法撤销。</p>
        <p>本机项目文件、任务副本、原软件中的对话和 GitHub 仓库都会保留。</p>
        <label>输入项目名称 <strong>${esc(project.name)}</strong> 确认删除<input name="name" required autocomplete="off"></label>`,
        '确认删除',async fields=>{
          if (fields.name!==project.name) throw Error('请完整输入项目名称。')
          await change('deleteProject',{name:fields.name},project.id)
          notify('项目记录已删除，原文件已保留。')
        })
      modal.className='project-dialog confirm-delete'
    }
  }
}

export function inviteDialog(project,options) {
  const {dialog,modal,esc}=options
  dialog('邀请已有会话',`<div class="invite-picker"><p>加入「${esc(project.name)}」后沿用原对话。邀请不会发送消息。</p></div>`)
  modal.className='project-dialog'
  residentMembers(modal.querySelector('.invite-picker'),project,options,true)
}

// Invitations commit independently of edits to the project directory.
function residentMembers(form,project,{change,select,modal,esc,notify},standalone=false) {
  const names={'codex-desktop':'Codex Desktop',antigravity:'Antigravity'}
  const members=project.threads.filter(t=>t.sessionId && Object.hasOwn(names,t.provider))
  const original=project.coordinationVersion===5 ? project.lead?.handoff : undefined
  const panel=document.createElement('section')
  panel.className='project-extra resident-members'
  panel.innerHTML=`<strong>常驻成员</strong>
    <p>保留原会话上下文，重启后自动重连。邀请和解除立即生效。</p>
    ${original?`<p>原 Codex「${esc(original.name)}」${original.role==='coordinator'?'正临时担任主会话':original.managed?'保留原托管会话':'保留为常驻成员'}。请从主栏切换其角色。</p>`:''}
    ${members.map(t=>`<div class="line"><span class="truncate" title="${esc(t.sessionId)}">${names[t.provider]} · ${esc(t.sessionName)} · ${esc(t.sessionId.slice(-8))}</span>
      <button type="button" class="secondary" data-release ${t.id===original?.threadId?'disabled title="此成员用于保留原 Codex 会话"':''}>解除</button></div>`).join('')}
    <details><summary>邀请已有会话</summary>
      <div class="line">${Object.entries(names).map(([key,name])=>`<button type="button" class="secondary" data-service="${key}">${name}</button>`).join('')}</div>
      <input type="search" placeholder="搜索会话名称或 UUID" aria-label="搜索会话名称或 UUID" autocomplete="off" spellcheck="false">
      <p class="scope"></p>
      <div class="repo-list" role="status"></div>
      <button type="button" class="secondary" data-manual hidden>按完整 UUID 邀请</button>
    </details><p role="alert"></p>`
  const details=panel.querySelector('details')
  if (standalone) {
    panel.replaceChildren(details,panel.querySelector('[role=alert]'))
    details.open=true
    details.querySelector('summary').hidden=true
    form.append(panel)
  } else form.querySelector('footer').before(panel)
  const list=panel.querySelector('.repo-list'), manual=panel.querySelector('[data-manual]')
  const search=panel.querySelector('input')
  const error=panel.querySelector('[role=alert]')
  const submit=standalone?null:form.querySelector('[type=submit]')
  let serial=0,busy=false,provider='',data
  async function commit(provider,sessionId,member) {
    if (busy || submit?.disabled || member && member.id===original?.threadId) return
    if (!standalone && ['path','name','environment'].some(k=>form.elements[k].value!==form.elements[k].defaultValue)) {
      error.textContent='请先保存项目设置，再管理成员。'
      return
    }
    if (!sessionId) {error.textContent='请输入原会话编号。';return}
    if (member && !confirm('解除与「'+member.sessionName+'」的绑定并撤回未发消息？原会话和已保存记录会保留。')) return
    busy=true
    if (submit) submit.disabled=true
    try {
      const id=member ? await change('bindThread',{threadId:member.id,sessionId:null,expectedSessionId:sessionId,expectedProvider:provider},project.id)
        : await change('inviteMember',{provider,sessionId},project.id)
      if (form.isConnected && modal.open) {
        modal.close()
        if (!member) select(project.id,id,true)
      }
      notify(member?'已解除绑定，记录已保留。':'已加入常驻成员')
    } catch (e) {error.textContent=e.message}
    finally {busy=false;if (submit) submit.disabled=false}
  }
  panel.querySelectorAll('[data-release]').forEach((button,i)=>{
    const m=members[i]
    button.onclick=()=>commit(m.provider,m.sessionId,m)
  })
  function render() {
    const q=search.value.trim().toLowerCase()
    const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(q)
    manual.hidden=provider!=='antigravity' || !uuid || !!data?.sessions.some(s=>s.id===q)
    if (!data) return
    if (uuid && provider==='codex-desktop' && q===project.coordinator?.id) {
      list.textContent='该会话已经是本项目的 Coordinator，不能同时担任子会话。'
      return
    }
    if (uuid && members.some(m=>m.sessionId===q)) {
      list.textContent='该会话已经加入本项目。'
      return
    }
    if (uuid && provider==='codex-desktop' && !data.sessions.some(s=>s.id===q)) {
      list.textContent='Codex Desktop 未在当前目录列出该编号。请核对目录，并确认是未归档的独立对话。'
      return
    }
    const matches=data.sessions.filter(s=>s.id!==project.coordinator?.id && !members.some(m=>m.sessionId===s.id)
      && (!q || s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)))
    list.innerHTML=matches.map(s=>`<button type="button" title="${esc(s.id)}"><span><b class="truncate">${esc(s.name)}</b><small>${esc(s.id)}</small></span>邀请</button>`).join('') ||
      (data.connected===false?'请先打开 Antigravity 并连接工作台。':q?'没找到可邀请的会话，请核对来源和编号。':'当前范围内没有可邀请的会话。')
    list.querySelectorAll('button').forEach((b,i)=>{b.onclick=()=>commit(provider,matches[i].id)})
  }
  manual.onclick=()=>commit(provider,search.value.trim())
  search.oninput=()=>{error.textContent='';render()}
  search.onkeydown=e=>{if (e.key==='Enter') e.preventDefault()}
  for (const button of panel.querySelectorAll('[data-service]')) button.onclick=async()=>{
    const current=++serial
    provider=button.dataset.service
    data=undefined
    for (const b of panel.querySelectorAll('[data-service]')) b.setAttribute('aria-pressed',String(b===button))
    const codex=provider==='codex-desktop'
    panel.querySelector('.scope').textContent=codex?'当前项目目录中的 Codex Desktop 对话，含未加入 Threads 的会话。':'当前 Antigravity 连接可见的对话。列表未显示时可粘贴完整 UUID。'
    error.textContent=''
    list.textContent='正在查找已有会话…'
    search.focus()
    render()
    try {
      const result=await loadList(codex?'coordinators':'antigravity/sessions',{projectId:project.id})
      if (current!==serial) return
      data=result
      render()
    } catch(e) {if(current===serial) list.textContent=e.message}
  }
  if (standalone) panel.querySelector('[data-service]').click()
  else details.ontoggle=()=>{if(details.open && !provider) panel.querySelector('[data-service]').click()}
}

// Resolve only the current member's receipt. A managed session must never
// fall back to the local setStatus route, even after an account switch.
export function memberOperation(project,thread,managed,busy=false) {
  const id=thread.id
  const restore=thread.status==='done'
  const label=restore?'恢复':'归档'
  const blocked=reason=>({label,reason})
  if(project.lead?.handoff?.threadId===id) return blocked('原主会话由项目切换功能管理')
  const orders=project.coordination?.orders || []
  const order=managed && orders.findLast(o=>o.threadId===id && o.messageId)
  if(managed && (!project.lead?.active || !order || order.conversation!==project.lead.conversation ||
      order.job.mode==='desktop' || order.job.agent!==thread.provider)) return blocked('当前主会话无管理权限')
  if(!restore) {
    if(busy || thread.sessionStatus==='active' || thread.lastDelivery==='running' || thread.lifecycle==='working') return blocked('执行中或有消息排队')
    if(thread.lifecycle && thread.lifecycle!=='idle') return blocked(thread.lifecycleReason || '请先处理待答问题或阻塞')
    if(thread.lastDelivery==='unknown') return blocked('请先核对中断回执')
    if(project.brief?.tasks?.some(t=>t.threadId===id && t.status!=='accepted') ||
        orders.some(o=>(o.threadId===id || o.job.member===id) && !['accepted','withdrawn','cancelled'].includes(o.status)))
      return blocked('请先处理未完成任务或验收交付')
    if(managed && (order.verdict!=='accepted' || order.stale || order.basisChanged || !thread.confirmed))
      return blocked('请先核对成员身份和最新验收')
    if(order && orders.some(o=>o.conversation===order.conversation && o.job.after?.includes(order.key) &&
        !['accepted','withdrawn','cancelled'].includes(o.status))) return blocked('依赖任务尚未结束')
  }
  return managed
    ? {label,type:restore?'restore':'archive',fields:{id:order.id,messageId:order.messageId,confirm:true}}
    : {label,type:'setStatus',fields:{threadId:id,status:restore?'open':'done',
        expectedSessionId:thread.sessionId??null,expectedProvider:thread.provider??undefined}}
}

export function memberButton(thread,operation,esc,compact=false) {
  const {label,reason}=operation
  return `<button type="button" class="secondary member-status-action" data-action="member-status"
    data-id="${esc(thread.id)}" aria-haspopup="dialog" aria-label="${label}「${esc(thread.title)}」"
    ${reason?`disabled title="${esc(reason)}" aria-description="${esc(reason)}"`:''}>${label}</button>${reason && !compact?`<small class="member-status-reason">${esc(reason)}</small>`:''}`
}

const changingMembers=new Set()
export async function submitMemberOperation(id,expected,current,send) {
  if(changingMembers.has(id)) throw Error('正在处理该会话，请稍候。')
  if(!current || current.reason || JSON.stringify(current)!==JSON.stringify(expected))
    throw Error(current?.reason || '会话或权限已变化，请关闭后重新核对。')
  changingMembers.add(id)
  try {
    await send(expected.type,expected.fields)
  } finally {
    changingMembers.delete(id)
  }
}
