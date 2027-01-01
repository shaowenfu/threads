import {assignmentLabel,language,translate,translateSelectionReason} from './localization.js'
import {openLeadSetup} from './lead-setup.js'
export * as draft from './lead-draft.js'

const desktopAgents={'codex-desktop':'Codex Desktop',antigravity:'Antigravity Desktop'}
const agents={'claude-cli':'Claude Code','codex-cli':'Codex','agy-cli':'Antigravity',...desktopAgents}
const states={suggested:translate("待确认"),queued:translate("排队中"),starting:translate("正在派发"),running:translate("执行中"),waiting_user:translate("等你回复"),review:translate("待验收"),withdrawn:translate("已撤回"),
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
const noRequirements=translate("暂无本次派单的要求，请在项目简报核对。")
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

function reviewRequirements(project,r) {
  const version=r.version??r.currentVersion
  const task=briefTask(project,r)
  const text=sentRequirements(project,r) || (task?.version===version && task?.requirement) || noRequirements
  return `<details open><summary>${translate("本次派单要求{0}", versionLabel(version))}</summary>
    ${requirementText(text,r.job)}</details>`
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
    const rows=orders.map(o=>({...o,current:currentOrder(o)}))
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
  // Management entries never enter the chat feed, including history replay.
  const pending=m=>m.detail.current && (m.detail.error || m.detail.orders.some(r=>r.current &&
    !['accepted','withdrawn','cancelled'].includes(r.status)) || m.detail.proposals.some(p=>p.current && p.status==='suggested'))
  project.dispatchRecords=records.reverse().sort((a,b)=>Number(!!pending(b))-Number(!!pending(a)))
  project.messages=[...original,...changes].sort((a,b)=>a.createdAt-b.createdAt)
}
export function centerRows(project,rows,showEarlier) {
  const active=project.lead?.active
  return rows.filter(m=>{
    if(m.kind==='coordination') return false
    if(!active) return true
    if(m.exchange || m.threadId) return false
    return showEarlier || (m.source==='lead' && m.conversation===project.lead.conversation)
  })
}
export function dispatchAttention(project) {
  const ids=new Set()
  for(const {detail:t} of project.dispatchRecords||[]) {
    if(!t.current) continue
    for(const r of t.orders) if(r.current && (['suggested','review','unknown','failed','returned','stale','held'].includes(r.status) ||
        r.basisChanged || r.status==='queued' && r.reason)) ids.add(r.taskId||r.id)
    for(const p of t.proposals) if(p.current && p.status==='suggested') ids.add(p.order.taskId||p.orderId)
    if(t.error && !t.retriedBy) ids.add(t)
  }
  return ids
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
    requirementText(body || (revised?translate("暂无当前版本的任务要求，请在项目简报核对。"):noRequirements),j)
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
    [translate("项目要求"),r.guideVersion?'v'+r.guideVersion:translate("未固定")],[translate("最近核对"),r.checkedGuide?'v'+r.checkedGuide:null],
    [translate("本次派发"),r.messageId],[translate("任务编号"),r.taskId],[translate("回执"),r.id]]
  return `<section class="lead-task-requirements"><p class="lead-detail-heading">${title}${versionLabel(version)}</p>${currentText}</section>
    ${originalText}${originalReply}${review}${detailPairs(items)}`
}
function orderBlock(r,project) {
  const j=r.job
  const desktop=desktopOrder(r)
  const member=desktop?desktopMember(r,project):project.threads.find(t=>t.id===(r.threadId||j.member))
  const state=r.status
  // A revised source can invalidate a task without resolving (or stopping) its delivery.
  const delivery=deliveryOf(r)
  const cliRunning=!desktop && delivery==='running'
  const historicalVerdict=desktop && delivery==='answered' && Object.hasOwn(historicalVerdicts,r.verdict) &&
    (r.stale || state==='stale' || !r.current || !member) ? r.verdict : null
  const desktopActive=desktop && r.messageId && ['sending','queued','native-queued','running'].includes(delivery)
  const ops=[]
  const currentGuide=project.coordination?.guide?.version||0
  const changed=r.current && currentGuide>(r.checkedGuide||0)
  if(r.current) {
    if((changed || r.basisChanged) && state==='accepted' && !r.stale && !r.basisReview?.blocked)
      ops.push(control('confirmBasis',r.basisChanged?translate("核对新版交付"):translate("核对新版要求"),r.id))
    if(state==='suggested' && approvable(r,project)) ops.push(control('approve',translate("启动"),r.id,true))
    if(pendingOrder(r)) ops.push(control('cancel',translate("撤回"),r.id),control('priority',translate("优先级 ")+r.priority,r.id))
    else if(desktop && withdrawableDesktop(r)) ops.push(control('cancel',translate("撤回"),r.id))
    if(cliRunning && !r.cancelling && state!=='cancelling') ops.push(control('cancel',translate("停止"),r.id))
    if(delivery==='unknown') ops.push(control('resolve',translate("核对中断"),r.id))
    const reusable=desktop?!!member:(!r.threadId || r.confirmed) && !r.archived
    const retry=retryLabel(r)
    if(retry && reusable && !r.backgroundRevoked) ops.push(control('retry',retry,r.id))
    if(!desktop && !r.backgroundRevoked && r.threadId && !r.confirmed && !j.member && ['failed','cancelled'].includes(state)) ops.push(control('replace',translate("改用新会话重试"),r.id))
    if(state==='review') {
      ops.push(control('review',translate("核验交付"),r.id,true))
      if(project.coordination?.work && !r.stale && !r.reviewRequested) ops.push(control('checkDelivery',translate("请主模型复核"),r.id))
    }
    if(['review','accepted','returned','failed','cancelled'].includes(state) && r.taskId) ops.push(control('revise',translate("修订要求"),r.id))
    if(!desktop && r.threadId && member && !cliRunning && state!=='cancelling' && delivery!=='unknown') {
      const newest=project.coordination.orders.findLast(o=>o.threadId===r.threadId)
      if(newest?.id===r.id) {
        if(r.archived) ops.push(control('restore',translate("恢复"),r.id))
        else {
          ops.push(control('state',translate("设置状态"),r.id))
          if(r.verdict==='accepted' && !r.stale) ops.push(control('archive',translate("归档"),r.id))
        }
      }
    }
  }
  const displayState=historicalVerdict?r.stale || state==='stale'?'stale':'historical':state
  const stateLabel=!desktop && r.archived?translate("已归档"):stateOf({status:displayState})
  return `<section class="lead-task" data-order="${html(r.id)}">
    <div class="lead-task-head">
      <strong>${html(j.title)}</strong><div class="lead-task-status">
        <span data-status="${html(displayState)}">${stateLabel}</span>
        ${displayState==='stale' && delivery==='unknown'?`<span data-status="unknown">${translate("回执待核对")}</span>`:''}
        ${historicalVerdict?`<span class="lead-task-verdict" data-verdict="${historicalVerdict}">
          ${historicalVerdicts[historicalVerdict]}${versionLabel(r.version)}</span>`:''}
      </div>
    </div>
    <div class="lead-task-meta">
      ${html(agents[j.agent])} · ${desktop?translate("原桌面会话"):j.mode==='workspace'?translate("独立工作副本"):j.mode==='research'?translate("只读调研"):translate("文本评审")}${r.attempt?translate(" · 第 ")+r.attempt+translate(" 次"):''}
      ${!desktop?(j.member?translate(" · 续接原成员"):r.threadId?translate(" · 已新建成员"):translate(" · 启动时新建成员")):''}${j.oneShot?translate(" · 一次性任务"):''}
      ${r.version?' · v'+r.version:''}${member?` · <button type="button" data-action="thread" data-id="${html(member.id)}">${translate("进入成员对话 ↗")}</button>`:''}
      ${r.taskId?`<button type="button" data-action="brief-task" data-id="${html(r.taskId)}">${translate("任务与交付")}</button>`:''}
    </div>
    ${desktop?`<p class="lead-task-meta">${html(desktopTarget(r,member))} · ${desktopPermissions}</p>`:''}
    ${desktopActive?`<p class="lead-task-meta">${translate("请到原软件核对投递或执行状态。")}</p>`:''}
    ${desktop && member && state==='suggested' && !r.dispatchText?.trim()?`<p class="lead-reason">${translate("派单文字待核对，请刷新。")}</p>`:''}
    ${r.current && (r.basisChanged || r.basisReview?.blocked)?`<p class="lead-reason">${translate("前置交付需重新核对。")}`+(r.basisReview?.blocked?translate("请先核对 ")+html(r.basisReview.blocked)+'。':translate("请对照新版重新核对。"))+'</p>':''}
    ${changed?`<p class="lead-reason">${translate("项目要求已更新到 v")}`+currentGuide+'。'+(state==='accepted'?translate("重新核对后，这次交付才能用于后续任务。"):translate("请对照原任务检查是否仍然适用。"))+'</p>':''}
    ${r.reason||r.error?`<p class="lead-reason">${html(r.error||r.reason)}</p>`:''}
    <div class="lead-task-actions">
      ${r.assessment?`<details data-record="assessment-${html(r.id)}"><summary>${translate("Coordinator 自动核验 · {0}", r.assessment.verdict==='accept'?translate("已通过"):translate("留待人工核对"))}</summary><div class="lead-original">${html(r.assessment.evidence)}</div></details>`:''}
      <details data-record="${html(r.id)}"><summary>${translate("派单详情")}</summary>${details(project,r,historicalVerdict)}</details>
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
    <p>${translate("{0} · 项目要求 {1} · 输入 {2} · 输出 {3} · 报告费用 {4}", providerName(t.provider), t.guideVersion?'v'+html(t.guideVersion):translate("未固定"), format('inputTokens'), format('outputTokens'), format('cost'))}</p>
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
  const label=t.discussion?(t.discussion==='reframe'?translate("找术语"):translate("复述确认")):t.events.some(e=>e.kind==='recovery')?translate("核对中断记录"):t.events.some(e=>e.kind==='check')?translate("复核交付"):
    t.origin==='reports'?(t.retryOf?translate("重新汇总"):translate("汇总成员回报")):t.retryOf?translate("重新提问"):'Coordinator'
  const command=recap?'reconcileTurn':'retryTurn'
  const retryLabel=recap?translate("只读核对"):t.origin==='reports'?translate("重新汇总"):translate("重新提问")
  const state=t.status==='completed'?'':t.stopping?translate("停止中"):active?translate("正在处理"):stateOf(t)
  const op=waiting?translate("撤回"):translate("停止")
  article.innerHTML=`<div class="lead-info">
    ${state?`<span role="status" data-status="${html(t.status)}">${label} · ${state}</span>`:''}
    ${t.current && !t.stopping && (waiting||active)?control('stop',op,m.turnId):''}
    ${t.current && !waiting && project.coordination?.guide?.version>(t.guideVersion||0)?`<span class="lead-indicator">${translate("按旧版要求处理")}</span>`:''}
    ${t.error?`<span class="lead-warning">${html(t.error.message)}</span>`:''}
    ${t.retriedBy?`<span>${translate("已安排")}`+retryLabel+'</span>':''}
    ${t.current && t.canRetry && !t.retriedBy && ['failed','cancelled','unknown'].includes(t.status)?control(command,retryLabel,m.turnId):''}
    ${t.events.length?`<span>${translate("依据")}</span> ${(t.events??[]).map(e=>evidence(project,e)).join('')}`:''}
    ${trace(t)}
    </div>
    ${suggestions.length>1 && suggestions.every(r=>approvable(r,project))?`<div class="lead-start"><strong>${translate("建议 {0} 项工作", suggestions.length)}</strong>${control('all',translate("全部启动"),m.turnId,true)}</div>`:''}
    ${t.orders.map(r=>orderBlock(r,project)).join('')}
    ${t.proposals.map(proposal).join('')}`
  for(const section of article.querySelectorAll('details')) {
    const key='draft:'+project.id+':details:'+m.id+':'+section.dataset.record
    section.open=!!sessionStorage.getItem(key)
    section.ontoggle=()=>{if(section.open) sessionStorage.setItem(key,'1');else sessionStorage.removeItem(key)}
  }
  return article
}

export function leadBar(root,project,earlier) {
  const l=project.lead
  const bar=document.createElement('div')
  bar.className='lead-bar'
  if(!l?.active) bar.innerHTML=control('setup',l?translate("模型设置"):translate("自建 Coordinator"))
  else {
    const queued=project.coordination.turns.filter(t=>t.conversation===l.conversation && t.status==='queued')
    const users=queued.filter(t=>t.origin==='user').length
    const reports=queued.reduce((n,t)=>n+(t.events?.length||0),project.coordination.unbatched||0)
    const pending=[users && users+translate(" 条消息"),reports && reports+translate(" 条回报")].filter(Boolean).join(' · ')
    const count=dispatchAttention(project).size
    const held=l.hold || !l.connected
    const note=l.modelMissing?translate("请重新选择模型或等级"):held?(l.connected?translate("队列已暂停"):translate("请重新连接原账号")):pending?translate("{0}排队",pending):''
    bar.innerHTML=`${count?`<button type="button" class="lead-command" data-action="dispatches">${translate("{0} 项待处理", count)}</button>`:''}${note?`<span class="lead-indicator" title="${html(l.hold||note)}">${html(note)}</span>`:''}
      ${held && l.connected?control('resume',translate("继续队列")):''}${control('history',earlier?translate("本次对话"):translate("全部历史"))}${control('setup',translate("模型设置"))}`
  }
  if(root.innerHTML!==bar.innerHTML) root.replaceChildren(...bar.childNodes)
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
      const sourceNote=rows.some(o=>o.job.context)?`<p>${translate("所列资料的完整正文会交给相应 CLI 成员。可在项目简报中核对当前版本。")}`+
        (project.lead?.shareSources?translate("主模型可按需查询本次派单绑定的正文。"):translate("成员的回报也可能提到资料内容。"))+'</p>':''
      const researchNote=research.length?`<p>${translate("只读查看已提交的 Git 快照，不含未提交改动和本地依赖，不运行项目测试。续问沿用原提交。成员的回报摘录与引用位置会交给主模型。引用命中不能代替验收。")}</p>`:''
      const workspaceNote=rows.some(o=>o.job.mode==='workspace')?`<p>${translate("开发任务可读取提交快照，在隔离副本写文件并执行测试。合并仍需人工核对。")}</p>`:''
      const basis=changed?`<p>${translate("项目要求已改为 v")}`+c.guide.version+`${translate("，请核对原任务能否继续，不会自动把新版全文发给成员。")}</p>`+guideDetails(c.guide)+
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
  if(action==='checkDelivery') {
    return dialog(translate("请主模型复核"),`<p>${translate("主模型将按当前共享权限核对「")}`+html(r.job.title)+
      `${translate("」的证据，可能消耗模型额度。复核只提供建议，验收仍由你决定。不会再次派发任务。")}</p>`+reviewRequirements(project,r),
      translate("只读复核"),()=>send('checkDelivery',{id,messageId:r.messageId,taskVersion:r.version,confirm:true}))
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
  if(action==='review') {
    const original=desktop && desktopReply(project,r)
    const reply=original || project.messages.find(m=>m.id==='report-'+r.messageId)
    return dialog(translate("核验交付"),body+reviewRequirements(project,r)+`
      <details><summary>${desktop?translate("成员原始回报"):translate("成员回报摘要 · 完整内容见子会话")}</summary><div class="lead-original">${html(reply?.text||translate("暂无正文"))}</div></details>
      ${r.job.mode==='research'?`<p>${translate("请打开成员会话核对提交和引用。命中仅说明原文位置相符，仍需判断结论和遗漏。")}</p>`:''}
      ${r.job.mode==='workspace'?`<p>${translate("请在成员会话检查文件差异和测试。验收不会合并文件。")}</p>`:''}
      <label>${translate("结论")}<select name="verdict" required><option value="">${translate("选择核验结果")}</option><option value="accept">${translate("通过")}</option><option value="return">${translate("退回")}</option></select></label>
      <label>${translate("核对依据")}<textarea name="text" required maxlength="4000" placeholder="${translate("已核对的结果、缺口或复验步骤")}"></textarea></label>`,translate("记录结论"),data=>op('review',data))
  }
  if(action==='state') return dialog(translate("成员状态"),body+`<label>${translate("状态")}<select name="state">
      <option value="idle">${translate("空闲")}</option><option value="waiting_user">${translate("等待用户")}</option><option value="waiting_peer">${translate("等待协作")}</option>
      <option value="blocked">${translate("阻塞")}</option></select></label><label>${translate("等待或阻塞原因")}<input name="reason" maxlength="240"></label>`,translate("保存"),data=>op('state',data))
  if(action==='priority') return dialog(translate("排队优先级"),body+`<label>${translate("优先级")}<select name="priority">
    ${[0,1,2,3].map(n=>`<option value="${n}" ${n===r.priority?'selected':''}>${[translate("低"),translate("普通"),translate("高"),translate("紧急")][n]}</option>`).join('')}
    </select></label>`,translate("保存"),data=>op('priority',data))
  if(action==='revise') return dialog(translate("修订任务要求"),body+`<p>${translate("原交付会标记为过期。修订只记录新版本，核对后再派发。")}</p><label>${translate("完整新要求")}<textarea name="text" required maxlength="30000"></textarea></label>`,translate("保存版本"),data=>op('revise',data))
  if(action==='retry'||action==='replace') {
    const replace=action==='replace'
    const info=desktop?translate("补充说明会生成一项待确认的桌面派单。核对完整派单正文后再启动。"):
      replace?translate("原会话未确认身份。请先确认没有重复执行风险。保留原记录，用同一类 Agent 新建会话，重新发送任务，可能使用额度。"):
      r.threadId||r.job.member?translate("沿用原成员，保留上次交付。"):translate("原任务未启动，将按已核对的派单详情执行。")
    return dialog(translate("重新派发"),body+`<p>${info}</p><label>${translate("补充说明")}<textarea name="text" required maxlength="4000">${html(r.supplement||translate("按当前要求重新检查并交付。"))}</textarea></label>`,
      translate("确认重试"),data=>op('retry',{...data,confirm:true,newMember:replace}))
  }
  const options={
    cancel:[translate("停止任务"),translate("将请求成员停止本次执行。若未收到确认，状态会保留为待核对。")],
    resolve:[translate("核对中断"),translate("请先在原会话核对是否已执行。确认后结束等待，不会自动重发。")],
    archive:[translate("归档成员"),translate("只归档 Threads 中的记录，保留原生会话和证据。")],
    restore:[translate("恢复成员"),translate("恢复原成员记录，本次操作不会发送消息。")]
  }
  const [title,info]=options[action]
  return dialog(title,body+'<p>'+info+'</p>',translate("确认"),()=>op(action,{confirm:true}))
}
