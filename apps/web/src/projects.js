import {translate,translateApiError} from './localization.js'
// A native browser file picker cannot give the WSL server an absolute path.
// Browse through the same-origin workbench instead. Only directory names cross the wire.
async function loadList(endpoint, query = {}) {
  const r = await fetch('/api/' + endpoint + '?' + new URLSearchParams(query), {cache: 'no-store'})
  const result = await r.json()
  if (!r.ok) throw Error(translateApiError(result.error, translate("列表暂时不可用，请手动输入。")))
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
    box.innerHTML = `<p role="status">${translate("正在读取目录…")}</p>`
    try {
      const listing = await loadList('directories', at ? {path:at} : {})
      if (serial !== sequence || !box.isConnected) return
      box.innerHTML = `<div class="line folder-current">
        <button type="button" aria-label="${translate("上一级")}" title="${translate("上一级")}" ${listing.parent ? '' : 'disabled'}>${icon('back')}</button>
        <span title="${esc(listing.path)}">${esc(listing.path)}</span></div>
        <div class="folder-list">${listing.entries.map(({name}) =>
          `<button type="button">${icon('folder')}<span class="truncate">${esc(name)}</span></button>`).join('') ||
          `<p>${translate("没有可选的子目录")}</p>`}</div>
        <div class="line folder-actions"><button type="button" class="secondary">${translate("选择此目录")}</button></div>`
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
      box.innerHTML = `<p role="alert">${esc(error.message)}</p><button class="secondary" type="button">${translate("返回主目录")}</button>`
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
  const title = edit ? translate("项目设置") : translate("新建项目")
  const sources = [['empty','plus',translate("空白项目")],['local','folder',translate("本机目录")],['github','branch','GitHub']]
  const body = `
    ${edit ? '' : `<div class="project-sources" role="group" aria-label="${translate("项目来源")}">
      ${sources.map(([value,symbol,label])=>`<button type="button" data-source="${value}">${icon(symbol)}${label}</button>`).join('')}
    </div>`}
    <div class="github-source" hidden>
      <label for="repo-input">${translate("GitHub 仓库")}</label>
      <input type="text" name="repository" id="repo-input" placeholder="${translate("所有者/仓库名 或 GitHub 仓库链接")}" maxlength="360" autocomplete="off" spellcheck="false">
      <div class="repo-list"></div>
    </div>
    <div class="project-location">
      <label for="project-path">${translate("本机目录")}</label>
      <div class="line">
        <input name="path" type="text" id="project-path" value="${esc(project?.path)}"
          maxlength="4096" placeholder="${translate("输入本机绝对路径")}" autocomplete="off" spellcheck="false">
        <button type="button" class="secondary" data-browse aria-expanded="false">${translate("{0}浏览", icon('folder'))}</button>
      </div>
      <div class="folder-picker" hidden></div>
    </div>
    <p class="source-note"></p>
    <label>${translate("项目名称")}<input name="name" maxlength="200" value="${esc(project?.name)}" required placeholder="${translate("给项目起个名字")}" autocomplete="off"></label>
    <details class="project-extra"${edit?' open':''}>
      <summary>${translate("环境设置")}</summary>
      <label>${translate("环境标签")}<input name="environment" maxlength="100" value="${esc(project?.environment)}" placeholder="${translate("默认使用本机环境")}"></label>
    </details>`
  dialog(title, body, edit ? translate("保存") : translate("创建项目"), async fields => {
    const fromGit = form.dataset.source === 'github'
    const previous = submit.textContent
    if (fromGit) submit.textContent = translate("正在克隆…")
    const controls = [...form.querySelectorAll('button:not([type=submit]),input')].filter(el=>!el.disabled)
    controls.forEach(el=>{el.disabled=true})
    try {
      const id = await change(edit ? 'editProject' : 'createProject',
        {name:fields.name,environment:fields.environment,path:fields.path || '',projectId:project?.id,
          ...(fromGit ? {repository:fields.repository} : {})})
      if (!edit && form.isConnected && modal.open) select(id)
      else if (!edit) notify(translate("已创建项目「")+fields.name+'」')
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
      : `<p>${translate("未读取到仓库列表。可直接粘贴链接，私有仓库需要本机已获访问权限。")}</p>`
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
    form.querySelector('label[for=project-path]').textContent=github?translate("克隆到（父目录，可留空）"):translate("本机目录")
    repository.disabled=!github
    repository.required=github
    path.disabled=empty
    path.required=!edit && value==='local'
    path.placeholder=github?translate("自动分配私有目录"):translate("输入本机绝对路径")
    path.value=locations[value]||''
    form.querySelector('.error').textContent=''
    form.querySelector('.source-note').textContent=edit?translate("更换目录会解除此项目的会话绑定。")
      :github?translate("创建时克隆到新的子目录，保留已有文件。")
      :empty?translate("创建 Coordinator 时自动分配本机目录。"):translate("使用已有的本机目录，开发任务会读取已提交的代码。")
    closePicker()
    if (github && !repos) {
      repoList.innerHTML=`<p role="status">${translate("正在读取本机 GitHub 账户的仓库…")}</p>`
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
    remove.textContent=translate("删除项目")
    form.querySelector('footer').prepend(remove)
    remove.onclick=()=>{
      dialog(translate("删除项目"),`<p class="delete-warning">${translate("将从 Threads 删除「")}<strong>${esc(project.name)}</strong>${translate("」的聊天记录、成员绑定、任务和共享资料。此操作无法撤销。")}</p>
        <p>${translate("本机项目文件、任务副本、原软件中的对话和 GitHub 仓库都会保留。")}</p>
        <label>${translate("输入项目名称")} <strong>${esc(project.name)}</strong> ${translate("确认删除")}<input name="name" required autocomplete="off"></label>`,
        translate("确认删除"),async fields=>{
          if (fields.name!==project.name) throw Error(translate("请完整输入项目名称。"))
          await change('deleteProject',{name:fields.name},project.id)
          notify(translate("项目记录已删除，原文件已保留。"))
        })
      modal.className='project-dialog confirm-delete'
    }
  }
}

export function inviteDialog(project,options) {
  const {dialog,modal,esc}=options
  dialog(translate("邀请已有会话"),`<div class="invite-picker"><p>${translate("加入「{0}」后沿用原对话。邀请不会发送消息。", esc(project.name))}</p></div>`)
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
  panel.innerHTML=`<strong>${translate("常驻成员")}</strong>
    <p>${translate("保留原会话上下文，重启后自动重连。邀请和解除立即生效。")}</p>
    ${original?`<p>${translate("原 Codex「{0}」{1}。请从主栏切换其角色。", esc(original.name), original.role==='coordinator'?translate("正临时担任主会话"):original.managed?translate("保留原托管会话"):translate("保留为常驻成员"))}</p>`:''}
    ${members.map(t=>`<div class="line"><span class="truncate" title="${esc(t.sessionId)}">${names[t.provider]} · ${esc(t.sessionName)} · ${esc(t.sessionId.slice(-8))}</span>
      <button type="button" class="secondary" data-release ${t.id===original?.threadId?`disabled title="${translate("此成员用于保留原 Codex 会话")}"`:''}>${translate("解除")}</button></div>`).join('')}
    <details><summary>${translate("邀请已有会话")}</summary>
      <div class="line">${Object.entries(names).map(([key,name])=>`<button type="button" class="secondary" data-service="${key}">${name}</button>`).join('')}</div>
      <input type="search" placeholder="${translate("搜索会话名称或 UUID")}" aria-label="${translate("搜索会话名称或 UUID")}" autocomplete="off" spellcheck="false">
      <p class="scope"></p>
      <div class="repo-list" role="status"></div>
      <button type="button" class="secondary" data-manual hidden>${translate("按完整 UUID 邀请")}</button>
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
      error.textContent=translate("请先保存项目设置，再管理成员。")
      return
    }
    if (!sessionId) {error.textContent=translate("请输入原会话编号。");return}
    if (member && !confirm(translate("解除与「")+member.sessionName+translate("」的绑定并撤回未发消息？原会话和已保存记录会保留。"))) return
    busy=true
    if (submit) submit.disabled=true
    try {
      const id=member ? await change('bindThread',{threadId:member.id,sessionId:null,expectedSessionId:sessionId,expectedProvider:provider},project.id)
        : await change('inviteMember',{provider,sessionId},project.id)
      if (form.isConnected && modal.open) {
        modal.close()
        if (!member) select(project.id,id,true)
      }
      notify(member?translate("已解除绑定，记录已保留。"):translate("已加入常驻成员"))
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
      list.textContent=translate("该会话已经是本项目的 Coordinator，不能同时担任子会话。")
      return
    }
    if (uuid && members.some(m=>m.sessionId===q)) {
      list.textContent=translate("该会话已经加入本项目。")
      return
    }
    if (uuid && provider==='codex-desktop' && !data.sessions.some(s=>s.id===q)) {
      list.textContent=translate("Codex Desktop 未在当前目录列出该编号。请核对目录，并确认是未归档的独立对话。")
      return
    }
    const matches=data.sessions.filter(s=>s.id!==project.coordinator?.id && !members.some(m=>m.sessionId===s.id)
      && (!q || s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)))
    list.innerHTML=matches.map(s=>`<button type="button" title="${esc(s.id)}"><span><b class="truncate">${esc(s.name)}</b><small>${esc(s.id)}</small></span>${translate("邀请")}</button>`).join('') ||
      (data.connected===false?translate("请先打开 Antigravity 并连接工作台。"):q?translate("没找到可邀请的会话，请核对来源和编号。"):translate("当前范围内没有可邀请的会话。"))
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
    panel.querySelector('.scope').textContent=codex?translate("当前项目目录中的 Codex Desktop 对话，含未加入 Threads 的会话。"):translate("当前 Antigravity 连接可见的对话。列表未显示时可粘贴完整 UUID。")
    error.textContent=''
    list.textContent=translate("正在查找已有会话…")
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
  const label=restore?translate("恢复"):translate("归档")
  const blocked=reason=>({label,reason})
  if(project.lead?.handoff?.threadId===id) return blocked(translate("原主会话由项目切换功能管理"))
  const orders=project.coordination?.orders || []
  const order=managed && orders.findLast(o=>o.threadId===id && o.messageId)
  if(managed && (!project.lead?.active || !order || order.conversation!==project.lead.conversation ||
      order.job.mode==='desktop' || order.job.agent!==thread.provider)) return blocked(translate("当前主会话无管理权限"))
  let allowReported=false
  if(!restore) {
    if(busy || thread.sessionStatus==='active' || thread.lastDelivery==='running' || thread.lifecycle==='working') return blocked(translate("执行中或有消息排队"))
    if(thread.lifecycle && thread.lifecycle!=='idle') return blocked(thread.lifecycleReason || translate("请先处理待答问题或阻塞"))
    if(thread.lastDelivery==='unknown') return blocked(translate("请先核对中断回执"))
    // A plain report only permits this explicit archive. Keep older attempts,
    // external assignments and dependencies under their existing protections.
    const related=orders.filter(o=>o.threadId===id || o.job.member===id)
    const reports=new Map(related.filter(o=>managed && o.reported===true && o.status==='review' &&
      o.delivery==='answered' && o.messageId && o.threadId===id && o.conversation===project.lead.conversation &&
      o.job.agent===thread.provider && !o.verdict && !o.stale && !o.basisChanged).map(o=>[o.messageId,o]))
    const unresolved=project.brief?.tasks?.some(t=>t.threadId===id && t.status!=='accepted' &&
      !(t.status==='review' && reports.get(t.messageId)?.taskId===t.id))
    if(unresolved || related.some(o=>!['accepted','withdrawn','cancelled'].includes(o.status) && !reports.has(o.messageId)))
      return blocked(translate("成员还有待处理的事项"))
    if(managed && (!thread.confirmed || order.stale || order.basisChanged ||
        (order.verdict!=='accepted' && !reports.has(order.messageId))))
      return blocked(translate("请先核对成员身份和最近的回报"))
    const keys=new Set(related.filter(o=>o.conversation===order?.conversation).map(o=>o.key))
    if(order && orders.some(o=>o.conversation===order.conversation && o.job.after?.some(key=>keys.has(key)) &&
        (!['accepted','withdrawn','cancelled'].includes(o.status) || o.basisChanged))) return blocked(translate("依赖任务尚未结束"))
    allowReported=reports.size>0
  }
  return managed
    ? {label,type:restore?'restore':'archive',fields:{id:order.id,messageId:order.messageId,confirm:true,...(allowReported?{allowReported:true}:{})}}
    : {label,type:'setStatus',fields:{threadId:id,status:restore?'open':'done',
        expectedSessionId:thread.sessionId??null,expectedProvider:thread.provider??undefined}}
}

export function memberButton(thread,operation,esc,compact=false,icon=null) {
  const {label,reason}=operation
  return `<button type="button" class="secondary member-status-action" data-action="member-status"
    data-id="${esc(thread.id)}" aria-haspopup="dialog" aria-label="${translate("{0}「{1}」",label,esc(thread.title))}"
    ${reason?`disabled title="${esc(reason)}" aria-description="${esc(reason)}"`:`title="${label}"`}>${icon?icon(thread.status==='done'?'restore':'archive'):label}</button>${reason && !compact?`<small class="member-status-reason">${esc(reason)}</small>`:''}`
}

const changingMembers=new Set()
export async function submitMemberOperation(id,expected,current,send) {
  if(changingMembers.has(id)) throw Error(translate("正在处理该会话，请稍候。"))
  if(!current || current.reason || JSON.stringify(current)!==JSON.stringify(expected))
    throw Error(current?.reason || translate("会话或权限已变化，请关闭后重新核对。"))
  changingMembers.add(id)
  try {
    await send(expected.type,expected.fields)
  } finally {
    changingMembers.delete(id)
  }
}
