import {language,translate} from './localization.js'
const agentNames={
  'codex-cli':'Codex',
  'claude-cli':'Claude Code',
  'agy-cli':'Antigravity',
}
const availability={
  available:translate("可用"),
  unavailable:translate("暂不可用"),
  rate_limited:translate("额度受限"),
  unknown:translate("状态未知"),
}
const effortNames={none:translate("无"),minimal:translate("极低"),low:translate("低"),medium:translate("中"),high:translate("高"),xhigh:translate("极高"),max:translate("最高"),ultra:translate("超高"),persistent:translate("持续")}
const resetFormat=new Intl.DateTimeFormat(language,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
const numberFormat=new Intl.NumberFormat(language,{maximumFractionDigits:1})
const rendered=new WeakMap()
const effortsFor=values=>Array.isArray(values)
  ? [...new Set(values.slice(0,12).filter(value=>typeof value==='string' && /^[a-z][a-z0-9_-]{0,19}$/u.test(value) &&
      value!=='default').map(value=>Object.hasOwn(effortNames,value)?effortNames[value]:value))] : []

function historyCounts(observed) {
  if (!Array.isArray(observed) || !observed.length) return
  const totals={answered:0,failed:0,verified:0}
  for(const record of observed.slice(0,8)) {
    for(const field of Object.keys(totals)) {
      const count=record?.[field]
      if (!Number.isSafeInteger(count) || count<0 || count>10000) return
      totals[field]+=count
    }
  }
  return totals
}

function quotaWindows(quota) {
  if (quota?.status!=='known' || quota.scope!=='account' || !Array.isArray(quota.windows)) return []
  return ['primary','secondary'].flatMap(scope=>{
    const window=quota.windows.slice(0,6).find(entry=>entry?.scope===scope)
    const used=window?.usedPercent
    if (typeof used!=='number' || !Number.isFinite(used) || used<0 || used>100) return []
    const reset=window.resetsAt
    const minutes=window.windowDurationMins
    return [{
      scope,used,reset:Number.isSafeInteger(reset) && reset>=1_000_000_000 && reset<=4_000_000_000?reset:undefined,
      minutes:Number.isSafeInteger(minutes) && minutes>0 && minutes<=525_600?minutes:undefined,
    }]
  })
}

function resourceView(snapshot) {
  const agents=snapshot?.agents
  if (!agents || typeof agents!=='object' || Array.isArray(agents)) return []
  return Object.entries(agentNames).flatMap(([id,name])=>{
    if (!Object.hasOwn(agents,id)) return []
    const data=agents[id]
    if (!data || typeof data!=='object' || Array.isArray(data) || data.agent!==id) return []
    const source=data.modelSource==='app-server' && id==='codex-cli'?'catalog'
      :data.modelSource==='adapter'?'preset':'unknown'
    const kinds=source==='catalog'?['listed']:source==='preset'?['alias','preset']:[]
    const models=kinds.length && Array.isArray(data.models)?data.models.slice(0,16)
      .filter(model=>kinds.includes(model?.kind) && typeof model.id==='string' && model.id!=='default' &&
        /^[a-z0-9][a-z0-9._:/+-]{0,127}$/iu.test(model.id) && !/:\/\/|\.\.|^(?:sk-|ghp_|github_pat_)/iu.test(model.id))
      .map(model=>({id:model.id,efforts:effortsFor(model.efforts),isDefault:model.kind==='listed' && model.isDefault===true})): []
    return [{id,name,source,models,partial:source==='catalog' && data.catalogComplete===false,
      efforts:source==='catalog'?[]:effortsFor(data.efforts),windows:id==='codex-cli'?quotaWindows(data.quota):[],
      status:typeof data.availability==='string' && Object.hasOwn(availability,data.availability)?data.availability:'unknown',
      counts:historyCounts(data.observed)}]
  })
}

function node(doc,tag,className,text) {
  const element=doc.createElement(tag)
  if (className) element.className=className
  if (text!==undefined) element.textContent=text
  return element
}

function renderModels(doc,agent) {
  if (!agent.models.length) return node(doc,'p','worker-resource-note',
    agent.source==='preset'?translate("暂无可显示的适配器预设。"):agent.source==='catalog'?translate("本机模型目录当前没有可显示条目。"):translate("模型目录未知。"))
  const details=node(doc,'details','worker-resource-models')
  const name=agent.source==='catalog'?translate("本机模型目录"):translate("适配器预设")
  details.append(node(doc,'summary','',name+' · '+agent.models.length+translate(" 项")+(agent.partial?translate("（部分）"):'')))
  const list=node(doc,'ul')
  for(const model of agent.models) {
    const row=node(doc,'li')
    row.append(node(doc,'code','',model.id))
    const properties=[model.isDefault?translate("目录默认"):'',...model.efforts].filter(Boolean)
    if (properties.length) row.append(node(doc,'small','',properties.join(' · ')))
    list.append(row)
  }
  details.append(list)
  if (agent.source==='catalog') details.append(node(doc,'p','worker-resource-note',translate("型号调用权限以客户端回执为准。")))
  return details
}

function durationLabel(minutes) {
  if (!minutes) return ''
  if (minutes%1440===0) return numberFormat.format(minutes/1440)+translate(" 天")
  if (minutes%60===0) return numberFormat.format(minutes/60)+translate(" 小时")
  return numberFormat.format(minutes)+translate(" 分钟")
}

function renderQuota(doc,agent) {
  if (!agent.windows.length) return node(doc,'p','worker-resource-note',translate("额度未知。"))
  const section=node(doc,'div','worker-resource-quota')
  section.append(node(doc,'p','worker-resource-label',translate("账号级额度")))
  const list=node(doc,'ul')
  for(const window of agent.windows) {
    const row=node(doc,'li')
    const name=window.scope==='primary'?translate("主窗口"):translate("次窗口")
    const duration=durationLabel(window.minutes)
    const used=numberFormat.format(window.used)
    const remaining=numberFormat.format(100-window.used)
    row.append(node(doc,'strong','',name+(duration?' · '+duration:'')),
      node(doc,'span','',translate("已用 {0}%，剩余 {1}%", used, remaining)))
    const meter=node(doc,'meter')
    meter.min=0
    meter.max=100
    meter.value=window.used
    meter.setAttribute('aria-label',translate("{0}使用百分比",name))
    row.append(meter)
    if (window.reset) {
      const date=new Date(window.reset*1000)
      const time=node(doc,'time','',translate("{0} 重置",resetFormat.format(date)))
      time.dateTime=date.toISOString()
      row.append(time)
    } else row.append(node(doc,'small','',translate("重置时间未知")))
    list.append(row)
  }
  section.append(list)
  return section
}

function renderHistory(doc,counts) {
  const section=node(doc,'div','worker-resource-history')
  section.append(node(doc,'p','worker-resource-label',translate("当前项目近期回执")))
  if (!counts) {
    section.append(node(doc,'p','worker-resource-note',translate("暂无可显示的回执。")))
    return section
  }
  const list=node(doc,'dl')
  for(const [field,label] of [['answered',translate("已完成")],['failed',translate("失败或中断")],['verified',translate("已验证")]]) {
    const pair=node(doc,'div')
    pair.append(node(doc,'dt','',label),node(doc,'dd','',numberFormat.format(counts[field])))
    list.append(pair)
  }
  section.append(list)
  return section
}

/** Render a projected, server-authorized snapshot. Pass undefined to clear stale project data. */
export function renderResources(container,snapshot) {
  const view=resourceView(snapshot)
  const signature=JSON.stringify(view)
  const prior=rendered.get(container)
  if (prior?.signature===signature && prior.root===container.firstElementChild) return
  const doc=container.ownerDocument
  const panel=node(doc,'div','worker-resources')
  if (!view.length) {
    panel.append(node(doc,'p','worker-resource-note',translate("暂无可显示的 Agent 能力。")))
  } else {
    for(const agent of view) {
      const card=node(doc,'section','worker-resource')
      card.setAttribute('aria-label',agent.name+translate(" 能力与额度"))
      const head=node(doc,'header','worker-resource-head')
      const status=node(doc,'span','worker-resource-status',availability[agent.status])
      status.dataset.state=agent.status
      head.append(node(doc,'h4','',agent.name),status)
      card.append(head,renderModels(doc,agent))
      if (agent.id!=='codex-cli') {
        const note=agent.id==='claude-cli'
          ?translate("未指定型号或推理等级时，Threads 不传对应参数。Claude Code 使用工作台设置文件；也可在成员设置中明确选择使用本机用户设置。")
          :translate("未指定型号或推理等级时，沿用本机 CLI 配置。")
        card.append(node(doc,'p','worker-resource-note',note))
        if (agent.efforts.length) {
          const preset=node(doc,'p','worker-resource-note')
          preset.append(node(doc,'strong','',translate("适配器推理等级")),doc.createTextNode(' '+agent.efforts.join(' · ')))
          card.append(preset)
        }
      }
      card.append(renderQuota(doc,agent),renderHistory(doc,agent.counts))
      panel.append(card)
    }
  }
  container.replaceChildren(panel)
  rendered.set(container,{signature,root:panel})
}
