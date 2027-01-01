import {translate,translateApiError} from './localization.js'
// Only preview a project after the person at the workbench asks. The
// selection holds opaque keys, never paths or file contents submitted by JS.
let active

export function backgroundFields(panel,project,onChange) {
  const saved=project.lead?.background
  const initial=!project.lead
  const isCurrent=()=>panel.isConnected && !stop.signal.aborted
  const stop=new AbortController()
  const checked=new Set(saved?.sources??[])
  let rows=[],loading=false,previewed=false
  panel.classList.add('project-background')
  panel.innerHTML=`
    <div class="background-heading">
      <h3>${translate("项目背景")}</h3>
      <button class="secondary" type="button" data-preview-background>${translate("预览本机资料")}</button>
    </div>
    <p>${translate("主模型会在每轮协作时收到你确认的内容。复述和找术语只发当次草稿。")}</p>
    <label class="background-choice"><input type="checkbox" name="backgroundName"><span></span></label>
    <div class="background-list" hidden></div>
    <p data-background-status role="status"></p>
    <label>${translate("项目说明或 Notion 摘录")}
      <textarea name="backgroundNote" rows="3" maxlength="1200" placeholder="${translate("为谁解决什么问题，目前做到哪一步？")}"></textarea>
    </label>
    <label>${translate("说明出处（选填）")}
      <input type="text" name="backgroundReference" maxlength="240" autocomplete="off" placeholder="${translate("例如 Notion · 需求说明，第 3 版")}">
    </label>
    <p>${translate("只使用你填写的摘录，不会打开链接或访问 Notion。请先删去敏感信息。")}</p>
    <label class="background-choice" data-background-auto hidden><input type="checkbox" name="backgroundAuto">
      <span>${translate("我确认这些资料可以用于自动文本派单。成员可能收到背景信息。留空则每次派单先由我确认。")}</span></label>
    <label class="background-choice" data-background-cli hidden><input type="checkbox" name="backgroundCli">
      <span>${translate("也允许所选 CLI 成员使用这些背景信息自动调研和在独立副本开发。共享附件和未授权的项目测试仍单独确认。")}</span></label>`
  const find=selector=>panel.querySelector(selector)
  const preview=find('[data-preview-background]')
  const status=find('[data-background-status]')
  const list=find('.background-list')
  const name=find('[name=backgroundName]'), note=find('[name=backgroundNote]'), reference=find('[name=backgroundReference]')
  const auto=find('[data-background-auto]')
  const allowAuto=find('[name=backgroundAuto]')
  const cli=find('[data-background-cli]')
  const allowCli=find('[name=backgroundCli]')
  name.nextElementSibling.textContent=translate("使用项目名称「")+project.name+'」'
  const selected=()=>({
    name:name.checked?project.name:'',note:note.value.trim(),reference:reference.value.trim(),sources:[...checked],
    ...(!auto.hidden && allowAuto.checked?{allowAuto:true}:{}),
    ...(!cli.hidden && allowCli.checked?{allowCli:true}:{}),
  })
  function update() {
    const policy=panel.closest('form')?.elements.policy?.value??project.lead?.policy
    auto.hidden=!['auto','cli'].includes(policy) || (!checked.size && !note.value.trim())
    reference.setCustomValidity(reference.value.trim() && !note.value.trim()?translate("请先补充说明或摘录。"):'')
    if(auto.hidden) allowAuto.checked=false
    cli.hidden=auto.hidden || policy!=='cli' || !allowAuto.checked
    if(cli.hidden) allowCli.checked=false
    if(loading) return
    status.textContent=previewed?translate("已选 ")+checked.size+translate(" 份 · 只发送勾选的摘录，变更后需重新确认。")
      :checked.size?translate("已选 ")+checked.size+translate(" 份资料。可预览核对或全部撤回。")
      :translate("可从 README、项目规则和共享资料中选择摘录。预览只在本机进行。")
  }
  function reset() {
    name.checked=initial || Boolean(saved?.name && saved.name===project.name)
    allowAuto.checked=saved?.allowAuto===true
    allowCli.checked=saved?.allowCli===true
    note.value=saved?.note??''
    reference.value=saved?.reference??''
    checked.clear()
    for(const key of saved?.sources??[]) checked.add(key)
    for(const input of list.querySelectorAll('input')) input.checked=checked.has(input.value)
    update()
  }
  function display(result) {
    previewed=true
    rows=result.sources
    const before=checked.size
    for(const key of checked) if(!rows.some(s=>s.key===key)) checked.delete(key)
    list.replaceChildren()
    const dropped=before-checked.size
    if(dropped) {
      const missing=document.createElement('p')
      missing.className='background-warning'
      missing.textContent=dropped+translate(" 份原资料已变化或不可用，已从待保存清单移除。请核对后重新勾选。")
      list.append(missing)
      allowAuto.checked=false
      onChange()
    }
    if(!rows.length) {
      const empty=document.createElement('p')
      empty.textContent=translate("没有找到可选摘录。你可以直接填写项目说明。")
      list.append(empty)
    }
    for(const row of rows) {
      const label=document.createElement('label')
      label.className='background-source'
      const box=document.createElement('input')
      box.type='checkbox'
      box.value=row.key
      box.checked=checked.has(row.key)
      box.oninput=()=>box.checked?checked.add(row.key):checked.delete(row.key)
      const body=document.createElement('span')
      const title=document.createElement('strong')
      title.textContent=row.label
      const text=document.createElement('span')
      text.textContent=row.text
      body.append(title,text)
      label.append(box,body)
      list.append(label)
    }
    if(result.skipped?.length) {
      const details=document.createElement('details')
      const summary=document.createElement('summary')
      summary.textContent=translate("未完整展示的来源 · ")+result.skipped.length
      details.append(summary)
      for(const message of result.skipped) {
        const p=document.createElement('p')
        p.textContent=message
        details.append(p)
      }
      list.append(details)
    }
    list.hidden=false
    preview.textContent=translate("重新预览")
    update()
  }
  preview.onclick=async()=>{
    if(loading) return
    loading=preview.disabled=true
    status.textContent=translate("正在本机核对资料…")
    try {
      const response=await fetch('/api/lead',{method:'POST',cache:'no-store',credentials:'same-origin',redirect:'error',
        headers:{'Content-Type':'application/json'},signal:AbortSignal.any([stop.signal,AbortSignal.timeout(15000)]),
        body:JSON.stringify({type:'previewBackground',requestId:crypto.randomUUID(),projectId:project.id,
          expectedOwner:project.coordinator?.id??null,version:project.lead?.version??0})})
      const result=await response.json()
      if(!response.ok) throw Error(translateApiError(result.error, translate("资料预览失败。")))
      if(isCurrent()) {
        loading=false
        display(result)
      }
    } catch(error) {
      if(isCurrent()) status.textContent=error.message||translate("暂时无法预览资料。")
    } finally {
      loading=preview.disabled=false
    }
  }
  panel.oninput=event=>{
    if(event.target!==allowAuto && event.target!==allowCli) allowAuto.checked=allowCli.checked=false
    update()
    onChange()
  }
  reset()
  function clear() {
    checked.clear()
    for(const input of panel.querySelectorAll('input[type=checkbox]')) input.checked=false
    note.value=reference.value=''
    allowAuto.checked=false
    update()
    onChange()
  }
  return {selected,update,reset,clear,close:()=>stop.abort()}
}

export function renderBackground(container,project,action) {
  const lead=project?.lead
  const enabled=project?.projectBackground && lead?.active
  if(active && (!enabled || active.conversation!==lead.conversation || active.project!==project.id)) active.dialog.close()
  let hint=document.querySelector('[data-first-background]')
  if(!enabled) hint?.remove()
  const group=container?.querySelector('.lead-goals')
  if(!group || !enabled) return
  let button=group.querySelector('[data-edit-background]')
  if(!button) {
    button=document.createElement('button')
    button.type='button'
    button.className='secondary'
    button.setAttribute('aria-haspopup','dialog')
    button.dataset.editBackground=''
    group.append(button)
  }
  const b=lead.background
  const last=project.coordination.turns.findLast(t=>t.conversation===lead.conversation && t.backgroundCheck && t.revision===lead.version)
  const outOfDate=Boolean(last?.backgroundCheck.stale || (b?.name && b.name!==project.name))
  button.classList.toggle('background-warning',outOfDate)
  button.textContent=outOfDate?translate("背景待核对"):b?.sources.length?translate("项目背景 · ")+b.sources.length:translate("项目背景")
  button.title=outOfDate?translate("有来源发生变化，请重新预览。"):b?.note || b?.sources.length?translate("查看本次主对话的背景"):translate("添加项目说明和资料")
  button.onclick=()=>edit(project,action)
  // The toolbar is compact. Give a new project a visible way to select
  // evidence before the first message, without opening or sending any file.
  if(!hint) {
    hint=document.createElement('button')
    hint.type='button'
    hint.dataset.firstBackground=''
    hint.setAttribute('aria-haspopup','dialog')
    document.querySelector('.welcome #context')?.before(hint)
  }
  const selected=[b?.note && translate("项目说明"),b?.sources.length && b.sources.length+translate(" 份资料")].filter(Boolean)
  hint.textContent=outOfDate?translate("项目背景已变化，重新核对"):selected.length?translate("已选 ")+selected.join(translate("和 "))+translate(" · 查看背景"):translate("选取 README 或补充项目说明")
  hint.onclick=button.onclick
  if(active && active.version!==lead.version) active.conflict()
}

function edit(project,action) {
  if(document.querySelector('dialog[open]')) return
  const dialog=document.createElement('dialog')
  dialog.className='background-dialog lead-goals-dialog'
  dialog.setAttribute('aria-labelledby','background-title')
  dialog.innerHTML=`<form>
    <header><h2 id="background-title">${translate("项目背景")}</h2>
      <button class="lead-goals-close" type="button" aria-label="${translate("关闭")}">×</button></header>
    <div class="lead-goals-body">
      <fieldset class="project-background"></fieldset>
      <p>${translate("仅当前项目的当前主模型对话使用。更换背景会停止使用原背景的主模型请求，已发送的内容无法收回。排队消息使用新背景。撤回资料时，基于原背景的未发任务会撤回，历史记录保留。")}</p>
      <p class="lead-goals-error" role="alert" hidden></p>
    </div>
    <footer>
      <button type="button" class="secondary" data-clear-background>${translate("清空选择")}</button>
      <button type="submit" class="primary">${translate("保存背景")}</button>
    </footer></form>`
  const form=dialog.querySelector('form')
  const panel=form.querySelector('fieldset')
  const save=form.querySelector('[type=submit]')
  const clear=form.querySelector('[data-clear-background]')
  const error=form.querySelector('[role=alert]')
  const owner=project.lead
  const fields=backgroundFields(panel,project,()=>{})
  panel.querySelector('h3').textContent=project.name+' · '+owner.model
  let saving=false,changed=false
  const show=message=>{error.textContent=message;error.hidden=false}
  active={project:project.id,conversation:owner.conversation,version:owner.version,dialog,conflict(){
    changed=true
    if(!saving) {
      save.disabled=true
      show(translate("主会话的设置或资料已经更新。请关闭后重新打开。"))
    }
  }}
  form.querySelector('.lead-goals-close').onclick=()=>dialog.close()
  dialog.onclose=()=>{
    fields.close()
    if(active?.dialog===dialog) active=undefined
    dialog.remove()
  }
  clear.onclick=fields.clear
  form.onsubmit=async event=>{
    event.preventDefault()
    if(saving || changed) return
    const background=fields.selected()
    saving=save.disabled=clear.disabled=panel.disabled=true
    try {
      await action(project,'saveBackground',{confirm:true,background})
      dialog.close()
    } catch(e) {
      saving=clear.disabled=panel.disabled=false
      save.disabled=changed
      show(e.message||translate("保存失败，请核对最新背景。"))
    }
  }
  document.body.append(dialog)
  dialog.showModal()
  if(owner.background?.sources.length) panel.querySelector('[data-preview-background]').click()
}
