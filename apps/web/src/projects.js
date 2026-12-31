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
