import {translate} from './localization.js'

const phases = {
  ready:'可开始讨论', waiting:'等待参与者', working:'讨论进行中', paused:'讨论已暂停', stopped:'本轮已停止',
}
const participants = {codex:'Codex Desktop', antigravity:'Antigravity', both:'Codex Desktop + Antigravity', assistant:'临时助手'}
const reasons = {
  offline:'原会话未连接，补充已保留。', busy:'原会话忙碌，稍后可继续。',
  unknown:'投递结果待确认，请核对原会话。', failed:'本轮执行失败，请检查原会话。',
  mixed:'原生会话混入其他输入，这次回复未转发。', changed:'参与者或项目目录已变更，请重新核对。',
  limit:'公开原文过长，未截断或发送。', decision:'分工未明确或文件有冲突，执行已暂停。',
  interrupted:'讨论已中断，记录已保留。', assistant:'临时助手不可用。', skipped:'本轮已跳过未回复的参与者。',
}
const stages = {opinion:'意见', decision:'决定', work:'执行', assist:'助手核对', check:'交叉复核', summary:'最终结论'}
const memberKey = row => row.id + ':' + row.sessionId
const roomKey = room => JSON.stringify([room.ownerId,room.threadId,room.sessionId])
const closedPhase = phase => phase==='ready' || phase==='stopped'
const desktopHost = project => project?.coordinator && !project.coordinator.managed && !project.lead?.active

function members(project) {
  return project.threads.filter(t=>t.provider==='antigravity' && t.status==='open' && t.sessionId)
}

export function getDiscussionBlock(project) {
  if (!desktopHost(project) || !project.discussion?.enabled) {
    if (project.lead?.handoff?.role==='member') return {reason:'请先恢复原 Codex 主持，再开始讨论。',action:'coordinator-handoff',label:'恢复主持'}
    if (!desktopHost(project) && !project.lead?.active) return {reason:'请先将当前项目的 Codex Desktop 会话设为主会话。',action:'invite-member',label:'邀请已有会话'}
    return {reason:'一起讨论需要由当前项目目录中的 Codex Desktop 会话主持。'}
  }
  if (!members(project).length) return {reason:'请先邀请一条未归档的 Antigravity 会话。',action:'invite-member',label:'邀请已有会话'}
}

function writeText(element,value) {
  if (element.textContent!==value) element.textContent=value
}

export function initDiscussion(root,{change,repaint,renderMessage,esc,stamp,notify}) {
  const picker=root.querySelector('#discussion-member')
  const timeline=root.querySelector('#discussion-timeline')
  const status=root.querySelector('#discussion-status')
  const empty=root.querySelector('.discussion-empty')
  const recovery=root.querySelector('.discussion-recovery')
  const error=root.querySelector('#discussion-error')
  const composer=root.querySelector('[data-discussion-composer]')
  const area=composer.querySelector('textarea')
  const send=composer.querySelector('[type=submit]')
  const shortcuts=root.querySelector('.discussion-shortcuts')
  const helpers=shortcuts.querySelector('[data-discussion-shortcut=helpers]')
  const execute=shortcuts.querySelector('[data-discussion-shortcut=execute]')
  const auto=shortcuts.querySelector('[data-discussion-shortcut=discuss]')
  const selections=new Map()
  const pending=new Set()
  let project, recipient, key, selectedList, blocked
  const errors=new Map()
  const commands=[...composer.querySelectorAll('button[data-discussion-action]')]
  const operations=new Map(commands.map(button=>[button.dataset.discussionAction,button]))
  const boundTo=(discussion,member)=>!!member && discussion.threadId===member.id && discussion.sessionId===member.sessionId

  function updateInput() {
    send.disabled=area.readOnly || !area.value.trim()
    const draft=area.value.trim()
    helpers.hidden=(execute.hidden || draft!==execute.textContent) && draft.split(/\r?\n/u).at(-1)!==auto.textContent
  }

  function render(current,feed) {
    project=current
    const discussion=project.discussion
    blocked=getDiscussionBlock(project)
    const rows=members(project)
    const activeRound=!closedPhase(discussion.phase) && !!discussion.threadId
    const bound=rows.find(row=>boundTo(discussion,row))
    const choice=selections.get(project.id)
    const targetRemoved=!!discussion.threadId && !bound
    const ownerChanged=!!discussion.ownerId && discussion.ownerId!==project.coordinator?.id
    const pairingChanged=targetRemoved || ownerChanged
    const saved=(!pairingChanged || choice?.identity===roomKey(discussion)+'@'+project.coordinator?.id)
      && rows.find(row=>memberKey(row)===choice?.key)
    recipient=activeRound ? (ownerChanged?undefined:bound)
      : saved || (!pairingChanged ? bound || (rows.length===1?rows[0]:undefined) : undefined)
    const list=JSON.stringify(rows.map(row=>[memberKey(row),row.sessionName||row.title]))
    if (list!==selectedList) {
      selectedList=list
      const placeholder=new Option(translate("选择 Antigravity 会话"),'')
      placeholder.disabled=true
      picker.replaceChildren(placeholder,...rows.map(row=>new Option((row.sessionName||row.title) + ' · ' + row.sessionId.slice(-8),memberKey(row))))
    }
    const busy=pending.has(project.id)
    picker.value=recipient?memberKey(recipient):''
    picker.disabled=!!blocked || activeRound || (!pairingChanged && rows.length===1) || busy

    const draft=recipient ? 'draft:'+project.id+':discussion:'+ (project.coordinator?.id||'') + ':' + memberKey(recipient) : ''
    if (key!==draft) {
      key=draft
      area.value=key?sessionStorage.getItem(key)||'':''
    }
    composer.dataset.draft=key
    area.readOnly=busy || !!blocked || !recipient
    area.placeholder=translate(!recipient?"选择会话后输入公开讨论内容…":"输入要公开讨论的新文字…")
    writeText(send,translate(closedPhase(discussion.phase)?"发送讨论":"排到下一轮"))
    const sameBinding=boundTo(discussion,recipient) && (!discussion.ownerId || discussion.ownerId===project.coordinator?.id)
    operations.get('continue').hidden=!(discussion.canContinue && sameBinding)
    operations.get('skip').hidden=!(discussion.canSkip && sameBinding)
    operations.get('stop').hidden=!(activeRound && sameBinding)
    operations.get('resume').hidden=!(discussion.phase==='stopped' && discussion.queued && sameBinding)
    for (const button of commands) button.disabled=busy || !!blocked
    root.dataset.phase=discussion.phase
    const statusText=[
      translate(discussion.phase==='ready' && discussion.round ? '轮到你了' : phases[discussion.phase]||phases.ready),
      discussion.round?translate("第 {0} 轮",discussion.round):'',
      !closedPhase(discussion.phase) && stages[discussion.stage]?translate(stages[discussion.stage]):'',
      discussion.next && !closedPhase(discussion.phase) && participants[discussion.next]
        ? translate("下一位 {0}",translate(participants[discussion.next])):'',
      discussion.checks?translate("助手已核对 {0}/{1}",discussion.checks.answered,discussion.checks.total):'',
      discussion.checks?.failed?translate("助手不可用，原成员自行核对。"):'',
      discussion.queued?translate("{0} 条补充排队",discussion.queued):'',
      discussion.reason?translate(reasons[discussion.reason]||'请核对原会话或查看讨论记录。'):'',
      blocked?translate(blocked.reason):'',
      !blocked && pairingChanged && !recipient?translate(ownerChanged
        ?"主持者已变更。记录可查看，开始新问题前请明确选择会话。"
        :"原参与者已解除绑定。记录可查看，开始新问题前请明确选择会话。"):'',
    ].filter(Boolean).join(' · ')
    writeText(status,statusText)
    recovery.hidden=!blocked?.action
    if (blocked?.action) {
      recovery.dataset.action=blocked.action
      writeText(recovery,translate(blocked.label))
    }
    writeText(error,errors.get(project.id)||'')
    execute.hidden=!sameBinding || !discussion.canContinue
    auto.hidden=project.mode!=='work'
    shortcuts.hidden=!discussion.executionEnabled || activeRound || !!blocked || !recipient || (auto.hidden && execute.hidden)
    updateInput()
    shortcuts.querySelectorAll('button').forEach(button=>{button.disabled=area.readOnly})
    empty.hidden=discussion.entries.length!==0
    feed(timeline,discussion.entries.map(entry=>({...entry,detail:[entry.round,entry.late,entry.queued,entry.unsent,entry.stage]})),false,'',
      {scope:'discussion',render:entry})
  }

  function entry(message) {
    const author={user:'我',codex:'Codex Desktop',antigravity:'Antigravity',system:'工作台'}[message.kind]||'工作台'
    const article=document.createElement('article')
    article.dataset.entry=message.id
    article.dataset.entryKind=message.kind
    article.className='note discussion-entry'+(message.kind==='user'?'':' reply')
    article.innerHTML=`<div class="line entry-meta">
      <strong>${translate(author)}</strong>
      ${message.round?`<span>${translate("第 {0} 轮",esc(message.round))}</span>`:''}
      ${message.stage && message.stage!=='opinion' && stages[message.stage]?`<span>${translate(stages[message.stage])}</span>`:''}
      ${message.unsent?`<span class="discussion-tag">${translate("未发送 · 已保留")}</span>`:
        message.queued?`<span class="discussion-tag">${translate("排队中")}</span>`:''}
      ${message.late?`<span class="discussion-tag late">${translate("迟到回执 · 仅供参考")}</span>`:''}
      ${stamp(message.createdAt)}
      <button type="button" class="discussion-copy" title="${translate("复制原文")}" aria-label="${translate("复制原文")}">
        <svg aria-hidden="true"><use href="/icons.svg#copy"/></svg>
      </button>
    </div><div class="bubble rich-message"></div>`
    article.querySelector('.bubble').append(renderMessage({text:message.text,kind:message.kind==='user'?'message':message.kind}))
    article.querySelector('.discussion-copy').onclick=async()=>{
      try {
        await navigator.clipboard.writeText(message.text)
        notify(translate("已复制"))
      } catch {
        notify(translate("无法访问剪贴板，请手动复制。"))
      }
    }
    return article
  }

  async function sendOperation(op) {
    const current=project
    if (root.hidden || !current || blocked || !recipient || pending.has(current.id)) return
    const discussion=current.discussion
    const ownerId=current.coordinator?.id
    if (!ownerId || op!=='say' && discussion.ownerId!==ownerId) return
    const value=area.value
    if (op==='say' ? !value.trim() : operations.get(op)?.hidden || !boundTo(discussion,recipient)) return
    const {id:threadId,sessionId}=recipient
    const draft=key
    errors.delete(current.id)
    pending.add(current.id)
    repaint()
    try {
      await change('discussion',{op,ownerId,threadId,sessionId,version:discussion.version,...(op==='say'?{text:value}:{})},current.id)
      if (op==='say' && sessionStorage.getItem(draft)===value) {
        sessionStorage.removeItem(draft)
        if (key===draft && area.value===value) area.value=''
      }
    } catch (e) {
      errors.set(current.id,op==='say'?translate("{0}。草稿已保留。",e.message):e.message)
    } finally {
      pending.delete(current.id)
      repaint()
    }
  }

  picker.onchange=()=>{
    if (!project || picker.disabled) return
    if (!members(project).some(row=>memberKey(row)===picker.value)) return
    selections.set(project.id,{key:picker.value,identity:roomKey(project.discussion)+'@'+project.coordinator?.id})
    errors.delete(project.id)
    repaint()
    if (!area.readOnly) area.focus()
  }
  composer.onsubmit=e=>{
    e.preventDefault()
    e.stopPropagation()
    void sendOperation('say')
  }
  area.oninput=e=>{
    e.stopPropagation()
    if (area.readOnly || !key) return
    errors.delete(project.id)
    writeText(error,'')
    if (area.value) sessionStorage.setItem(key,area.value)
    else sessionStorage.removeItem(key)
    updateInput()
  }
  area.onkeydown=e=>{
    if (e.isComposing || e.keyCode===229 || e.key!=='Enter' || e.shiftKey) return
    e.preventDefault()
    e.stopPropagation()
    if (!send.disabled) composer.requestSubmit(send)
  }
  area.onpaste=e=>{
    e.stopPropagation()
    if (![...(e.clipboardData?.items||[])].some(item=>item.kind==='file')) return
    e.preventDefault()
    notify(translate("一起讨论只发送文字。附件未添加。"))
  }
  for (const button of commands) button.onclick=()=>void sendOperation(button.dataset.discussionAction)
  shortcuts.querySelectorAll('button').forEach(button=>{
    button.onclick=()=>{
      if (area.readOnly) return
      const phrase=button.textContent
      if (button===helpers) {
        if (!helpers.hidden) {
          area.value=area.value.trimEnd()+(document.documentElement.lang.startsWith('en')?', ':'，')+phrase
          area.dispatchEvent(new Event('input'))
        }
        area.focus()
        return
      }
      if (button===execute && area.value.trim() && area.value.trim()!==phrase) {
        writeText(error,translate("请单独发送「{0}」。当前草稿已保留。",phrase))
        return
      }
      if (!area.value.trim().split(/\r?\n/u).includes(phrase)) {
        area.value=area.value.trimEnd()+(area.value.trim()?'\n':'')+phrase
        area.dispatchEvent(new Event('input'))
      }
      area.focus()
    }
  })
  return {render,focus:()=>{if (!area.readOnly) area.focus();else if (!picker.disabled) picker.focus()}}
}
