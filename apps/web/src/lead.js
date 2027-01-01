import {assignmentLabel,language,translate,translateSelectionReason} from './localization.js'
import {openLeadSetup} from './lead-setup.js'
export * as draft from './lead-draft.js'

const desktopAgents={'codex-desktop':'Codex Desktop',antigravity:'Antigravity Desktop'}
const agents={'claude-cli':'Claude Code','codex-cli':'Codex','agy-cli':'Antigravity',...desktopAgents}
const states={suggested:translate("待确认"),queued:translate("排队中"),starting:translate("正在派发"),running:translate("执行中"),waiting_user:translate("等你回复"),review:translate("已回复"),withdrawn:translate("已撤回"),
  scheduled:translate("等待投递"),sending:translate("正在投递"),'native-queued':translate("原会话已排队"),
  cancelled:translate("已取消"),cancelling:translate("停止中"),unknown:translate("待核对"),failed:translate("失败"),accepted:translate("已验收"),returned:translate("已退回"),stale:translate("已过期"),
  historical:translate("历史记录"),completed:translate("已完成")}
const historicalVerdicts={accepted:translate("历史验收通过"),returned:translate("历史验收退回")}
const stateOf=r=>states[r.status]||translate("待核对")
const html=value=>String(value??'').replace(/[&<>"']/gu,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])
const control=(cmd,title,id='',primary=false)=>`<button type="button" class="lead-command${primary?' focus':''}" data-action="lead-${cmd}" data-id="${html(id)}">${html(title)}</button>`
const providerName=id=>id==='openrouter'?'OpenRouter':translate("ChatGPT 订阅")
const projectCheck=job=>job.projectTest==='node'?'node --test':job.projectTest==='npm'?'npm test':
  job.mode==='workspace' && job.member?translate("沿用原工作副本的测试设置"):''
const desktopOrder=r=>r?.job.mode==='desktop'
const desktopPermissions=translate("沿用原客户端的工作目录与工具权限。")
const pendingOrder=r=>desktopOrder(r)?!r.messageId && ['suggested','queued'].includes(r.state):['suggested','queued'].includes(r.status)
const deliveryOf=r=>r.delivery??r.status
const withdrawableDesktop=r=>pendingOrder(r) || !!r.messageId && deliveryOf(r)==='scheduled'

function desktopMember(r,project) {
  const {agent,member}=r.job
  if(!Object.hasOwn(desktopAgents,agent) || !member || !r.targetName || !r.targetSession ||
      (r.threadId && r.threadId!==member)) return
  return project.threads.find(t=>t.id===member && t.status==='open' && t.provider===agent && t.sessionId===r.targetSession)
}
const desktopTarget=(r,member)=>member?r.targetName+translate(" · 会话尾号 ")+r.targetSession.slice(-8):translate("成员绑定已变更")
const approvable=(r,project)=>!desktopOrder(r) || !!(desktopMember(r,project) && r.dispatchText?.trim())
const dispatchTitle=translate("完整派单正文")
const noRequirements=translate("本次派发未记录要求。")
const versionLabel=version=>version?translate(" · 第 ")+html(version)+translate(" 版"):''
const dispatchPreview=text=>`<div class="lead-original">${html(text)}</div>
  <p class="lead-dispatch-note">${translate("Threads 另附系统来源和关联标识，用于识别派单与回报。")}</p>`

function desktopReply(project,r) {
  if(r.replyId) return project.messages.find(m=>m.id===r.replyId && m.threadId===r.job.member && m.kind==='reply')
}

function sentRequirements(project,r) {
  return r.dispatchText || (r.messageId && r.threadId && project.messages.find(m=>
    m.id===r.messageId && m.threadId===r.threadId && m.kind==='prompt')?.text)
}

const briefTask=(project,r)=>r.taskId && project.brief?.tasks?.find(task=>task.id===r.taskId)

function requirementText(text,job) {
  const label=assignmentLabel(text,job)
  return `<div class="lead-original">${html(label)}</div>`+(label===text?'':`<details><summary>${translate("查看原文")}</summary><div class="lead-original">${html(text)}</div></details>`)
}

function retryLabel(r) {
  if(r.status==='stale' && r.currentVersion!==r.version && r.currentAttempt===r.attempt &&
      ['answered','failed','cancelled','withdrawn'].includes(r.delivery)) return translate("按 v")+r.currentVersion+translate(" 重派")
  return ['failed','cancelled','returned','withdrawn'].includes(r.status)?translate("重试"):''
}

export function setupProject(project,onSaved,backgroundUI) {openLeadSetup({project,onSaved,backgroundUI})}
export const leadName=lead=>providerName(lead.provider)+' · '+lead.model+(lead.effort==='default'?'':' · '+lead.effort)

// Turn input, status and output are separate rows. Agent bodies retain their
// delivery IDs in the original timeline and never become a user bubble.
export function projectRows(project) {
  const c=project.coordination
  const original=project.messages.filter(m=>m.source!=='lead' || !m.turnId)
  if(!c) {project.messages=original;project.dispatchRecords=[];return}
  const changes=[]
  const records=[]
  const active=project.lead?.active && project.lead.conversation
  const byTurn=Map.groupBy(c.orders,o=>o.turnId)
  const proposalsByTurn=Map.groupBy(c.proposals,p=>p.turnId)
  const ordersById=new Map(c.orders.map(o=>[o.id,o]))
  const ordersByMessage=new Map(c.orders.filter(o=>o.messageId).map(o=>[o.messageId,o]))
  const memberNames=new Map(project.threads.map(v=>[v.id,v.title]))
  const latest=new Map()
  for(const o of c.orders) if(o.conversation===active) latest.set(o.key,Math.max(latest.get(o.key)||0,o.revision))
  for(const t of c.turns) {
    const base={source:'lead',threadId:null,conversation:t.conversation,turnId:t.id,sessionName:t.model}
    if(t.input || t.attachments?.length) changes.push({...base,id:'user-'+t.id,kind:'prompt',text:t.input||'',createdAt:t.created,attachments:t.attachments})
    const orders=byTurn.get(t.id)||[]
    const current=active===t.conversation
    const currentOrder=o=>current && o.conversation===active && latest.get(o.key)===o.revision
    const rows=orders.map(o=>({...o,current:currentOrder(o),continueWith:currentOrder(o)?waitingFor(project,o).map(v=>v.job.title):[]}))
    const proposals=(proposalsByTurn.get(t.id)||[]).map(p=>{
      const order=ordersById.get(p.orderId)
      return {...p,order,current:order && currentOrder(order)}
    })
    const events=(t.events??[]).map(e=>{
      const linked=ordersById.get(e.orderId)
      const order=linked?.messageId===e.messageId ? linked : ordersByMessage.get(e.messageId)
      const taskTitle=order?.job.title
      if(!desktopOrder(order)) return {...e,taskTitle,memberName:memberNames.get(e.threadId)}
      const member=desktopMember(order,project)
      const targetChanged=!member || !!e.threadId && e.threadId!==member.id
      const reply=!targetChanged && desktopReply(project,order)
      return {...e,desktop:true,taskTitle,memberName:desktopTarget(order,member),targetChanged,
        ...(reply?{replyId:reply.id,threadId:member.id}:{})}
    })
    const showText=t.status==='completed' || t.status==='running' && t.partial
    const discussion=t.clarification
    const visible=discussion && current && c.clarification?.id===t.id
    const detail=discussion?{clarification:discussion,visible,revision:visible?project.lead.version:null,
      requestedVersion:visible?c.clarification.version:null}:undefined
    if(showText && ((t.output||t.partial)?.trim() || detail)) changes.push({...base,id:'answer-'+t.id,kind:'reply',text:t.output||t.partial,createdAt:t.updated,detail})
    const data={discussion:discussion?.kind,canRetry:discussion?visible:!c.clarification || t.origin==='reports'||!!t.hasEffects,
      hasEffects:t.hasEffects,status:t.status,stopping:t.stopping,origin:t.origin,error:t.error,current,orders:rows,events,proposals,
      model:t.model,provider:t.provider,guideVersion:t.guideVersion,backgroundCheck:t.backgroundCheck,traces:t.traces??[],retryOf:t.retryOf,retriedBy:t.retriedBy}
    records.push({...base,id:'turn-'+t.id,kind:'coordination',text:translate("协调记录"),createdAt:t.updated,detail:data})
  }
  // Keep coordination separate from user messages. Only the conversation
  // renderer adds controls, next to the turn that caused them.
  project.dispatchRecords=records
  project.messages=[...original,...changes].sort((a,b)=>a.createdAt-b.createdAt)
}

export function centerRows(project,rows,showEarlier) {
  const lead=project.lead
  const chat=rows.filter(m=>{
    if(m.kind==='coordination') return false
    if(!lead?.active) return true
    if(m.threadId) return false
    return showEarlier || (!m.exchange && m.source==='lead' && m.conversation===lead.conversation)
  })
  const activity=(project.dispatchRecords||[]).filter(({detail:t})=>
    (t.current || showEarlier) && (t.status!=='completed' || t.orders.length || t.proposals.length ||
      t.events.length || showEarlier && t.traces.length || t.error))
  return [...chat,...activity].sort((a,b)=>a.createdAt-b.createdAt)
}

function evidence(project,e) {
  if(e.kind==='recovery') return `<button type="button" class="lead-trace" data-action="result"
    data-id="${html(project.id)}" data-entry="turn-${html(e.messageId)}">${translate("原派单与建议 ↗")}</button>`
  const name=e.taskTitle || e.taskKey || e.memberName || translate("成员")
  const member=e.memberName && e.memberName!==name?`<span class="lead-evidence-member">${html(e.memberName)}</span>`:''
  if(e.kind==='unknown') return `<span class="lead-evidence">${translate("{0} · 结果待核对", html(name))}</span>`
  if(e.targetChanged) return `<span class="lead-evidence">${html(name)}${member}</span>`
  const note=!e.desktop && project.messages.find(m=>m.id===(e.kind==='notice'?e.messageId:'report-'+e.messageId))
  if (!note && !e.threadId) return ''
  const action=`data-action="result" data-id="${html(project.id)}" data-child="${html(e.threadId)}" data-entry="${html(e.replyId??note?.exchange?.messageId??e.messageId)}"`
  return `<span class="lead-evidence"><button type="button" class="lead-trace" ${action}>${html(name)} ↗</button>${member}</span>`
}

const detailPairs=items=>`<dl>${items.filter(([,v])=>v).map(([k,v])=>`<dt>${k}</dt><dd>${html(v)}</dd>`).join('')}</dl>`

function details(project,r,historicalVerdict) {
  const j=r.job
  const desktop=desktopOrder(r)
  const task=briefTask(project,r)
  const sent=sentRequirements(project,r)
  const revised=r.current && !!r.version && r.currentVersion>r.version
  const version=revised?r.currentVersion:r.version??r.currentVersion
  const body=(!revised && sent) || (task?.version===version && task?.requirement)
  const initial=!r.messageId && r.revision===1 && !version && !body
  const title=revised?translate("当前任务要求"):desktop && sent?dispatchTitle:translate("本次派单要求")
  const currentText=initial?detailPairs([[translate("目标"),j.goal],[translate("边界"),j.scope],[translate("交付"),j.deliverable],[translate("验收"),j.acceptance]]):
    desktop && sent && !revised?dispatchPreview(sent):
    requirementText(body || (revised?translate("暂无当前版本的任务要求。"):noRequirements),j)
  const originalText=revised && sent?`<details class="lead-task-reference" data-record="sent-${html(r.id)}">
    <summary>${translate("原派单正文{0}", versionLabel(r.version))}</summary>
    ${desktop?dispatchPreview(sent):`<div class="lead-original">${html(sent)}</div>`}</details>`:''
  const originalReply=historicalVerdict?`<details class="lead-task-reference" data-record="reply-${html(r.id)}">
    <summary>${translate("原始回报{0}", versionLabel(r.version))}</summary>
    <div class="lead-original">${html(desktopReply(project,r)?.text || translate("当前记录未提供这次派单的原始回报。"))}</div></details>`:''
  // The brief's current requirement can move ahead while its attempt still
  // points to the original receipt and its historical review note.
  const matchingVersion=task?.version===r.version || (historicalVerdict && task?.version===r.currentVersion &&
    r.currentVersion>r.version)
  const matchesReview=task?.evidence && r.messageId && r.version && r.attempt &&
    matchingVersion && task.runVersion===r.version && task.messageId===r.messageId && task.attempt===r.attempt
  const review=matchesReview?`<details class="lead-task-reference" data-record="review-${html(r.id)}">
    <summary>${historicalVerdict?translate("历史验收依据")+versionLabel(r.version):translate("验收依据")}</summary>
    <div class="lead-original">${html(task.evidence)}</div></details>`:''
  const items=[[translate("依赖"),j.after.join(' · ')],[translate("资料"),j.context && j.context.name+' v'+j.context.version],
    [revised?translate("原派单补充说明"):translate("补充说明"),r.supplement],
    [translate("成员设置"),desktop?desktopPermissions:j.member?translate("沿用原会话设置"):(!j.model || j.model==='default'?translate("本机默认模型"):j.model)+' · '+(!j.effort || j.effort==='default'?translate("默认等级"):j.effort)],
    [translate("选型依据"),j.selection && (j.selection.automatic?translate("自动选择。"):translate("已指定执行器。"))+(language==='en'?' ':'')+translateSelectionReason(j.selection.reason)],
    [translate("启动设置"),!desktop && r.launchedModel && r.launchedModel+' · '+r.launchedEffort],[translate("项目回放"),projectCheck(j)],
    [translate("以往说明"),r.guideVersion?'v'+r.guideVersion:null],[translate("最近核对"),r.checkedGuide?'v'+r.checkedGuide:null],
    [translate("本次派发"),r.messageId],[translate("任务编号"),r.taskId],[translate("回执"),r.id]]
  return `<section class="lead-task-requirements"><p class="lead-detail-heading">${title}${versionLabel(version)}</p>${currentText}</section>
    ${originalText}${originalReply}${review}${detailPairs(items)}`
}
// Only surface a decision when a real follow-up needs that exact answer.
// This is not an acceptance of every reply, and it never authorizes a new job.
function waitingFor(project,r) {
  if(r.status!=='review' || r.stale || !r.taskId || !r.messageId || r.delivery!=='answered' ||
      !project.lead?.active || r.conversation!==project.lead.conversation) return []
  return project.coordination.orders.filter(next=>next.conversation===r.conversation &&
    next.job.after?.includes(r.key) && next.status==='queued')
}
// Routine replies stay as conversation. Keep an explicit decision only for a
// waiting dependency or a protected result that cannot be set aside on switch.
function replyDecision(project,r,waiting) {
  if(!project.lead?.active || r.conversation!==project.lead.conversation || r.status!=='review' ||
      r.delivery!=='answered' || !r.taskId || !r.messageId || r.stale || r.verdict ||
      (!waiting && r.reported!==false)) return
  const desktop=desktopOrder(r)
  const member=desktop?desktopMember(r,project):project.threads.find(t=>t.id===r.threadId && t.provider===r.job.agent)
  if(!member) return
  const answer=desktop?desktopReply(project,r):project.messages.find(m=>m.id===r.replyId &&
    m.threadId===member.id && m.kind==='reply') || project.messages.find(m=>m.id==='report-'+r.messageId && m.kind==='report')
  const code=r.job.mode==='workspace'
  const record=code && member.workspace?.messageId===r.messageId ? member.workspace : null
  const usable=!!answer?.text?.trim() && !r.basisChanged && !r.backgroundRevoked &&
    r.checkedGuide===(project.coordination.guide?.version??0) &&
    (!code || ['unverified','passed'].includes(record?.status))
  return {answer,code,record,usable}
}
function replyChoices(project,r) {
  if(!r.current) return ''
  const waiting=r.continueWith?.length
  const option=replyDecision(project,r,waiting)
  if(!option) return ''
  const use=option.usable?control(waiting?'continue':'finishReply',waiting?translate("使用这条回复继续"):translate("采用这条回复"),r.id):''
  return `${use}${control('setAside',translate("暂不采用"),r.id)}`
}
function needsInput(r) {
  return r.current && (['suggested','unknown','failed','waiting_user'].includes(r.status) ||
    deliveryOf(r)==='unknown' || r.basisChanged || r.continueWith?.length)
}

function orderBlock(r,project) {
  const j=r.job
  const desktop=desktopOrder(r)
  const member=desktop?desktopMember(r,project):project.threads.find(t=>t.id===(r.threadId||j.member))
  const state=r.status
  const delivery=deliveryOf(r)
  const historicalVerdict=desktop && delivery==='answered' && Object.hasOwn(historicalVerdicts,r.verdict) &&
    (r.stale || state==='stale' || !r.current || !member) ? r.verdict : null
  const ops=[]
  const guide=project.coordination?.guide?.version||0
  const changed=r.current && guide>(r.checkedGuide||0)
  if(r.current) {
    if((changed || r.basisChanged) && state==='accepted' && !r.stale && !r.basisReview?.blocked)
      ops.push(control('confirmBasis',translate("查看更新"),r.id))
    if(state==='suggested' && approvable(r,project)) ops.push(control('approve',translate("启动"),r.id,true))
    if(pendingOrder(r) || desktop && withdrawableDesktop(r)) ops.push(control('cancel',translate("撤回"),r.id))
    if(!desktop && delivery==='running' && !r.cancelling && state!=='cancelling') ops.push(control('cancel',translate("停止"),r.id))
    if(delivery==='unknown') ops.push(control('resolve',translate("核对中断"),r.id))
    const reusable=desktop?!!member:(!r.threadId || r.confirmed) && !r.archived
    const retry=retryLabel(r)
    if(retry && reusable && !r.backgroundRevoked) ops.push(control('retry',retry,r.id))
    if(!desktop && !r.backgroundRevoked && r.threadId && !r.confirmed && !j.member && ['failed','cancelled'].includes(state))
      ops.push(control('replace',translate("改用新会话重试"),r.id))
    if(r.continueWith?.length) ops.push(replyChoices(project,r))
  }
  const displayState=historicalVerdict?r.stale || state==='stale'?'stale':'historical':state
  const identity=desktop?desktopTarget(r,member):agents[j.agent]
  const link=member?`<button type="button" data-action="thread" data-id="${html(member.id)}">${html(identity)} ↗</button>`:html(identity)
  const reason=r.error||r.reason
  return `<section class="lead-task" data-order="${html(r.id)}">
    <div class="lead-task-head"><strong>${html(j.title)}</strong>
      <span data-status="${html(displayState)}">${!desktop && r.archived?translate("已归档"):stateOf({status:displayState})}</span>
      ${displayState==='stale' && delivery==='unknown'?`<span data-status="unknown">${translate("回执待核对")}</span>`:''}
      ${historicalVerdict?`<span class="lead-task-verdict" data-verdict="${historicalVerdict}">${historicalVerdicts[historicalVerdict]}${versionLabel(r.version)}</span>`:''}
    </div>
    <div class="lead-task-meta">${link}${desktop?' · '+desktopPermissions:
      j.mode==='workspace'?' · '+translate("独立工作副本"):j.mode==='research'?' · '+translate("只读调研"):''}</div>
    ${desktop && member && state==='suggested' && !r.dispatchText?.trim()?`<p class="lead-reason">${translate("派单文字待核对，请刷新。")}</p>`:''}
    ${r.current && (r.basisChanged || r.basisReview?.blocked || changed)?`<p class="lead-reason">${translate("依据已更新，请先查看变化。")}</p>`:''}
    ${reason?`<p class="lead-reason">${html(reason)}</p>`:''}
    ${r.continueWith?.length?`<p class="lead-reason">${translate("正在等待这条回复的任务") } · ${html(r.continueWith.join(' · '))}</p>`:''}
    <div class="lead-task-actions">
      <details data-record="${html(r.id)}"><summary>${translate("派单详情")}</summary>${details(project,r,historicalVerdict)}
        ${r.continueWith?.length?'':replyChoices(project,r)}
        ${r.assessment?`<details data-record="assessment-${html(r.id)}"><summary>${translate("检查记录")}</summary><div class="lead-original">${html(r.assessment.evidence)}</div></details>`:''}
      </details>
      ${ops.join('')}
    </div>
  </section>`
}
function proposal(p) {
  const row=p.order
  const archive=p.action==='archive'
  const desktop=desktopOrder(row)
  const label=(p.status==='executed'?translate("已"):translate("建议"))+(archive?translate("归档"):desktop?translate("撤回"):translate("停止"))+'「'+html(row?.job.title||translate("原任务"))+'」'
  const reason=html(p.reason)
  const canAct=desktop?!archive && withdrawableDesktop(row):archive?row?.verdict==='accepted' && !row.archived && !row.stale:
    ['suggested','queued','running'].includes(row?.status)
  if(p.status!=='suggested'||!p.current) {
    const state=p.status==='executed'?translate("已执行"):p.status==='approved'?translate("已同意"):p.status==='dismissed'?translate("已忽略"):translate("已过期")
    return `<details data-record="${html(p.id)}"><summary>${label} · ${state}</summary>${reason}</details>`
  }
  return `<p class="lead-suggestion">${label} · ${reason}
    ${canAct?control(p.action,archive?translate("归档"):desktop || !row.messageId?translate("撤回"):translate("停止"),p.orderId):desktop?translate("请到原软件核对"):translate("请先核对任务状态")}
    ${control('dismiss',translate("忽略"),p.id)}</p>`
}
function trace(t) {
  if(!t.traces.length) return ''
  const format=key=>{
    if(!t.traces.every(x=>Number.isFinite(x.usage?.[key]))) return translate("未提供")
    return t.traces.reduce((s,x)=>s+x.usage[key],0).toLocaleString(language,{maximumFractionDigits:8})
  }
  const check=t.backgroundCheck
  const sources=check?[check.name?translate("项目名"):'',check.note?translate("用户说明"):'',...check.sources.map(s=>s.label+' · '+s.digest),
    check.stale?check.stale+translate(" 份已变更，未发送"):''].filter(Boolean).join('，'):''
  return `<details class="lead-runs" data-record="calls"><summary>${translate("{0} · {1} 次请求", html(t.model), t.traces.length)}</summary>
    <p>${translate("{0} · 输入 {1} · 输出 {2} · 报告费用 {3}", providerName(t.provider), format('inputTokens'), format('outputTokens'), format('cost'))}</p>
    ${sources?`<p>${translate("本轮项目背景 ·")} `+html(sources)+'</p>':''}
    ${t.traces.map(x=>`<p>${html(x.model)} ${html(x.tools?.map(tool=>tool.name).join(' · '))} <code>${html(x.responseId||x.requestId)}</code></p>`).join('')}
  </details>`
}
export function coordinationEntry(m,project) {
  const article=document.createElement('article')
  article.dataset.entry=m.id
  article.className='lead-record'
  const t=m.detail
  const suggestions=t.orders.filter(r=>r.current && r.status==='suggested')
  const waiting=t.status==='queued',active=t.status==='running'
  const recap=t.origin==='user' && t.hasEffects
  const label=t.discussion?(t.discussion==='reframe'?translate("找术语"):translate("复述确认")):t.events.some(e=>e.kind==='recovery')?translate("核对中断记录"):t.events.some(e=>e.kind==='check')?translate("查看回复"):
    t.origin==='reports'?(t.retryOf?translate("重新汇总"):translate("汇总成员回报")):t.retryOf?translate("重新提问"):'Coordinator'
  const command=recap?'reconcileTurn':'retryTurn'
  const retryLabel=recap?translate("只读核对"):t.origin==='reports'?translate("重新汇总"):translate("重新提问")
  const status=t.status==='completed'?'':t.stopping?translate("停止中"):active?translate("正在处理"):stateOf(t)
  const op=waiting?translate("撤回"):translate("停止")
  const decisions=t.orders.filter(needsInput)
  const quieter=t.orders.filter(r=>!needsInput(r))
  const pending=t.proposals.filter(p=>p.current && p.status==='suggested')
  const past=t.proposals.filter(p=>!pending.includes(p))
  const facts=t.events.map(e=>evidence(project,e)).join('')
  const details=quieter.map(r=>orderBlock(r,project)).join('')+past.map(proposal).join('')
  const caption=quieter.length?translate("成员对话 · {0}",quieter.length):translate("查看来源")
  article.innerHTML=`<div class="lead-info">${status?`<span role="status" data-status="${html(t.status)}">${label} · ${status}</span>`:''}
    ${t.current && !t.stopping && (waiting||active)?control('stop',op,m.turnId):''}
    ${t.error?`<span class="lead-warning">${html(t.error.message)}</span>`:''}
    ${t.retriedBy?`<span>${translate("已安排")}${retryLabel}</span>`:''}
    ${t.current && t.canRetry && !t.retriedBy && ['failed','cancelled','unknown'].includes(t.status)?control(command,retryLabel,m.turnId):''}
    </div>
    ${suggestions.length>1 && suggestions.every(r=>approvable(r,project))?`<div class="lead-start"><strong>${translate("建议 {0} 项工作", suggestions.length)}</strong>${control('all',translate("全部启动"),m.turnId,true)}</div>`:''}
    ${decisions.map(r=>orderBlock(r,project)).join('')}
    ${pending.map(proposal).join('')}
    ${facts || details?`<details class="lead-turn-details" data-record="members"><summary>${caption}</summary>
      <div class="lead-info">${facts}</div>${details}${trace(t)}</details>`:trace(t)}`
  for(const section of article.querySelectorAll('details')) {
    const key='draft:'+project.id+':details:'+m.id+':'+section.dataset.record
    section.open=!!sessionStorage.getItem(key)
    section.ontoggle=()=>{if(section.open) sessionStorage.setItem(key,'1');else sessionStorage.removeItem(key)}
  }
  return article
}

export function leadBar(root,project,earlier) {
  const active=project.lead?.active
  const content=(active?control('history',earlier?translate("本次对话"):translate("全部历史")):'')+
    control('setup',project.lead?translate("模型设置"):translate("自建 Coordinator"))
  if(root.innerHTML!==content) root.innerHTML=content
}
const guideDetails=g=>detailPairs([[translate("目标"),g.goal],[translate("约束"),g.constraints],[translate("验收条件"),g.acceptance]])
const requirementsPreview=r=>detailPairs([[translate("目标"),r.job.goal],[translate("范围"),r.job.scope],[translate("交付物"),r.job.deliverable],
  [translate("验收"),r.job.acceptance],[translate("补充说明"),r.supplement]])
export async function handleLead(action,id,project,{dialog,send,setup,history,isCurrent}) {
  if(action==='setup') return setup()
  if(action==='history') return history()
  if(action==='resume') return send('resume',{})
  if(action==='stop') return send('stop',{id})
  const c=project.coordination
  if(action==='reconcileTurn') {
    return dialog(translate("核对中断记录"),`<p>${translate("中断前已保存派单或建议。主模型只读核对这些操作及当前结果，可能消耗额度。不会重发原问题或执行新任务。")}</p>`,
      translate("只读核对"),()=>send('reconcileTurn',{id,confirm:true}))
  }
  if(action==='retryTurn') {
    const report=c.turns.find(t=>t.id===id)?.origin==='reports'
    const title=report?translate("重新汇总"):translate("重新提问")
    const note=report?translate("会将这批回报按当前权限重新交给主模型汇总，可能消耗额度。成员不会重做任务。"):
      translate("此轮未保存派单或建议。按当前设置重新提交原问题，可能使用模型额度并发起新派单。")
    return dialog(title,'<p>'+note+'</p>',title,()=>send('retryTurn',{id,confirm:true}))
  }
  if(action==='dismiss') return send('dismiss',{id,orderId:c.proposals.find(p=>p.id===id)?.orderId})
  const r=c.orders.find(v=>v.id===id)
  if(action==='approve' || action==='all') {
    const rows=(action==='approve'?[r]:c.orders.filter(o=>o.turnId===id)).filter(o=>o?.status==='suggested')
    if(!rows.length || rows.some(o=>!approvable(o,project))) throw Error(translate("建议或成员绑定已更新，请刷新后核对。"))
    const hasBackground=rows.some(o=>o.privateBasis)
    const research=rows.filter(o=>o.job.mode==='research')
    const fresh=research.find(o=>!o.job.member)
    const researchBase=fresh?await send('previewResearch',{id:fresh.id}):undefined
    if(fresh && (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(researchBase) || !isCurrent())) throw Error(translate("请回到原项目重试。"))
    const launch=()=>send('approve',{ids:rows.map(v=>v.id),...(hasBackground||research.length?{confirm:true}:{}),researchBase})
    const changed=rows.some(o=>c.guide?.version>(o.checkedGuide||0))
    if(changed || hasBackground || research.length || rows.some(o=>desktopOrder(o)||o.job.mode==='workspace'||o.job.context)) {
      const items=rows.map(order=>{
        const {job}=order
        if(desktopOrder(order)) return `<section class="lead-dispatch-preview">
          <p><strong>${html(job.title)}</strong> · ${html(desktopAgents[job.agent])}</p>
          <p>${html(desktopTarget(order,desktopMember(order,project)))} · ${desktopPermissions}</p>
          <details open><summary>${dispatchTitle}</summary>${dispatchPreview(order.dispatchText)}</details>
        </section>`
        const check=projectCheck(job)
        return `<p><strong>${html(job.title)}</strong> · ${html(agents[job.agent])} · ${job.mode==='workspace'?translate("开发"):job.mode==='research'?translate("只读调研 · ")+html(job.member?(project.threads.find(t=>t.id===job.member)?.workspace?.base?.slice(0,12)||translate("原提交")):researchBase.slice(0,12)):translate("文本评审")}
          ${job.context?' · '+html(job.context.name)+' v'+job.context.version:''}
          ${check?`<br>${translate("项目回放 ·")} `+html(check):''}</p>
          ${order.privateBasis || job.mode==='research'?`<details open><summary>${translate("给成员的任务正文")}</summary><div class="lead-original">`+html(order.dispatchText)+'</div></details>':''}`
      })
      const disclosure=hasBackground?`<p>${translate("请核对正文是否引用了仅供主模型使用的项目背景。")}</p>`:''
      const desktopNote=rows.some(desktopOrder)?`<p>${translate("桌面派单会唤起指定的原会话，使用原账号额度。回复摘录将交给主模型。任务在原客户端权限下执行，无独立工作副本。")}</p>`:''
      const sourceNote=rows.some(o=>o.job.context)?`<p>${translate("所列资料的完整正文会交给相应 CLI 成员。可在共享资料中核对当前版本。")}`+
        (project.lead?.shareSources?translate("主模型可按需查询本次派单绑定的正文。"):translate("成员的回报也可能提到资料内容。"))+'</p>':''
      const researchNote=research.length?`<p>${translate("只读查看已提交的 Git 快照，不含未提交改动和本地依赖，不运行项目测试。续问沿用原提交。成员的回报摘录与引用位置会交给主模型。引用命中不能代替验收。")}</p>`:''
      const workspaceNote=rows.some(o=>o.job.mode==='workspace')?`<p>${translate("开发任务可读取提交快照，在隔离副本写文件并执行测试。合并仍需人工核对。")}</p>`:''
      const basis=changed?`<p>${translate("以往说明已改为 v")}`+c.guide.version+`${translate("，请核对原任务能否继续，不会自动把新版全文发给成员。")}</p>`+guideDetails(c.guide)+
        rows.filter(o=>!desktopOrder(o)).map(o=>'<details open><summary>'+html(o.job.title)+'</summary>'+requirementsPreview(o)+'</details>').join(''):''
      return dialog(translate("确认派发"),`<p>${translate("以下成员将按各自的权限接收任务，可能使用模型额度。")}</p>${basis}${disclosure}${desktopNote}${sourceNote}${researchNote}${workspaceNote}${items.join('')}`,translate("确认派发"),launch)
    }
    return launch()
  }
  if(!r) throw Error(translate("找不到这次派发。"))
  if(action==='confirmBasis') {
    if(!c.guide || r.status!=='accepted' || r.stale || (r.basisChanged?!r.basisReview?.stamp:r.checkedGuide>=c.guide.version))
      throw Error(translate("请刷新后核对本次交付。"))
    const basis=r.basisReview
    const versions=basis?detailPairs(basis.records.map(item=>[translate("前置 · ")+item.key,'v'+item.version+' · '+item.messageId])):''
    return dialog(r.basisChanged?translate("核对新版交付"):translate("核对新版要求"),`<p>${translate("核对「")}`+html(r.job.title)+translate("」是否仍适用于当前要求和前置交付。")+
      `${translate("确认后，已批准的依赖任务可继续。操作不会重做这次交付。")}</p>`+guideDetails(c.guide)+versions+requirementsPreview(r),
      translate("确认仍适用"),()=>send('confirmBasis',{id,messageId:r.messageId,taskVersion:r.version,guideVersion:c.guide.version,basisStamp:basis?.stamp,confirm:true}))
  }
  if(action==='retry' && !retryLabel(r)) throw Error(translate("请先核对本次派发。"))
  const desktop=desktopOrder(r)
  const ids={id,messageId:r.messageId,taskVersion:r.currentVersion??r.version}
  const op=(type,fields={})=>send(type,{...ids,...fields})
  const body=`<p><strong>${html(r.job.title)}</strong> · ${html(stateOf(r))}</p>`
  if(action==='resolve' && deliveryOf(r)!=='unknown') throw Error(translate("当前派单已离开待核对状态，请刷新。"))
  if(desktop) {
    if(action==='cancel') {
      if(!withdrawableDesktop(r)) throw Error(translate("请到原软件核对投递或执行状态。"))
      if(r.messageId) return dialog(translate("撤回桌面派单"),body+`<p>${translate("将撤回仍在 Threads 等待投递的文字。")}</p>`,
        translate("确认撤回"),()=>op('cancel',{confirm:true}))
    }
    if(action==='resolve') {
      return dialog(translate("核对中断"),body+`<p>${translate("请先到原软件核对这次派单。确认后只记录已人工核对，不会停止原会话或重新发送。")}</p>`,
        translate("确认核对"),()=>op('resolve',{confirm:true}))
    }
    if(['archive','restore','state','replace'].includes(action)) throw Error(translate("请在原软件管理这个桌面会话。"))
    if(action==='retry' && !desktopMember(r,project)) throw Error(translate("成员绑定已变更，请先核对原会话。"))
  }
  if(action==='cancel' && !r.messageId) return op('cancel')
  if(['continue','finishReply','setAside'].includes(action)) {
    const after=waitingFor(project,r)
    const option=replyDecision(project,r,after.length)
    const setAside=action==='setAside'
    if(!option || !setAside && (!option.usable || (action==='continue')!==!!after.length))
      throw Error(translate("后续任务已变化，请刷新。"))
    const {answer,code,record}=option
    const reply=body+`<div class="lead-original">${html(answer?.text||translate("完整内容见子会话"))}</div>`
    if(setAside) return dialog(translate("暂不采用"),reply+`<p>${translate("保留原回复，标记为需修改。后续任务将继续等待，不会自动重试。")}</p>`,
      translate("暂不采用"),()=>op('review',{verdict:'return',text:translate("用户暂不采用这条回复。")}))
    const next=after.map(o=>o.job.title).join(' · ')
    const copy=after.length?translate("确认采用这条回复后，已经授权的后续任务可以继续。此操作不会合并文件。"):
      translate("将这条回复记为已采用，保留原会话。不会执行新操作或合并文件。")
    const evidence=record?`<p>${record.status==='passed'?translate("检查通过"):translate("改动尚未通过独立验证。请先检查对应的补丁。")}</p>
      <div class="lead-original">${html([record.base,...record.paths].join('\n'))}</div>
      ${record.paths.length?`<a href="/api/workspace.patch?message=${encodeURIComponent(r.messageId)}" download="threads.patch">${translate("下载变更补丁")}</a>`:''}`:''
    return dialog(after.length?translate("使用这条回复继续"):translate("采用这条回复"),
      reply+evidence+(next?'<p>'+html(next)+'</p>':'')+'<p>'+copy+'</p>',
      code?translate("我已检查，采用改动"):after.length?translate("确认继续"):translate("确认采用"),
      ()=>op('review',{verdict:'accept',continueWith:after.map(o=>o.id).sort(),
        ...(!after.length?{finishReply:true}:{}),...(code?{workspaceChecked:true}:{}),
        text:after.length?translate("用户确认采用成员回复，允许已授权的后续任务继续。"):translate("用户确认采用这条回复。")}))
  }
  if(action==='retry'||action==='replace') {
    const replace=action==='replace'
    const info=desktop?translate("补充说明会生成一项待确认的桌面派单。核对完整派单正文后再启动。"):
      replace?translate("原会话未确认身份。请先确认没有重复执行风险。保留原记录，用同一类 Agent 新建会话，重新发送任务，可能使用额度。"):
      r.threadId||r.job.member?translate("沿用原成员，保留上次交付。"):translate("原任务未启动，将按已核对的派单详情执行。")
    const fallback=translate("按当前要求重新检查并交付。")
    return dialog(translate("重新派发"),body+`<p>${info}</p><label>${translate("补充说明（可选）")}<textarea name="text" maxlength="4000" placeholder="${html(fallback)}">${html(r.supplement)}</textarea></label>`,
      translate("确认重试"),data=>op('retry',{text:data.text.trim()||fallback,confirm:true,newMember:replace}))
  }
  const options={
    cancel:[translate("停止任务"),translate("将请求成员停止本次执行。若未收到确认，状态会保留为待核对。")],
    resolve:[translate("核对中断"),translate("请先在原会话核对是否已执行。确认后结束等待，不会自动重发。")],
    archive:[translate("归档成员"),translate("只归档 Threads 中的记录，保留原生会话和证据。")],
    restore:[translate("恢复成员"),translate("恢复原成员记录，本次操作不会发送消息。")]
  }
  const [title,info]=options[action]
  return dialog(title,body+'<p>'+info+'</p>',translate("确认"),()=>op(action,{confirm:true,...(action==='archive'?{allowReported:true}:{})}))
}
