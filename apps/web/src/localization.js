import english, {apiErrors, selectionReasons} from './locale-en.js'

export const languageKey = 'threads-interface-language'
const supported = new Set(['zh-CN','en'])
function initialLanguage() {
  try {
    const stored=localStorage.getItem(languageKey)
    if (supported.has(stored)) return stored
  } catch { /* The default is still available without browser storage. */ }
  const desktop=globalThis.threadsDesktop?.language
  return supported.has(desktop)?desktop:'zh-CN'
}
export const language=initialLanguage()

// Translate only authored UI messages. Values have already passed the
// caller's usual escaping or textContent boundary. They are never looked up.
export function translate(message,...values) {
  const pattern=language==='en' && Object.hasOwn(english,message)?english[message]:message
  return values.length ? pattern.replace(/\{(\d+)\}/gu,(token,index)=>Number(index)<values.length?String(values[index]):token) : pattern
}

export function translateApiError(message, fallback = '') {
  if (typeof message !== 'string' || !message) return fallback
  return language === 'en' && Object.hasOwn(apiErrors, message) ? apiErrors[message] : message
}

export function translateSelectionReason(reason) {
  if (language !== 'en' || typeof reason !== 'string') return reason
  const parts=reason.match(/[^。]+。/gu)
  if (!parts || parts.join('')!==reason || !parts.every(part=>Object.hasOwn(selectionReasons,part))) return reason
  return parts.map(part=>selectionReasons[part]).join(' ')
}

// Only the server's exact assignment template may be localized. A user prompt,
// edited requirement, quoted example or unknown wrapper stays byte-for-byte intact.
export function assignmentLabel(text, job) {
  if(language!=='en' || !job || typeof text!=='string' || !text.startsWith('目标  ')) return text
  const fields=[['目标',job.goal],['边界',job.scope],['交付',job.deliverable],['验收',job.acceptance]]
  const notice='按以上范围工作，注明验证依据、未验证部分及阻塞。未经授权不要提交、合并或对外发布。'
  if(!fields.every(([,value])=>typeof value==='string')) return text
  const render=t=>[...fields.map(([label,value])=>t(label)+'  '+value),t(notice)].join('\n')
  return text===render(label=>label)?render(translate):text
}

export function cliSessionLabel(name) {
  if(language!=='en' || typeof name!=='string') return name
  const pair=name.split(' · ')
  if(pair.length!==2) return name
  return [pair[0]==='默认模型'?translate("默认模型"):pair[0],pair[1]==='默认等级'?translate("默认等级"):pair[1]].join(' · ')
}

const agentSteps=new Set(['正在启动 Claude Code CLI','正在启动 Codex CLI','正在启动 Antigravity CLI',
  '正在恢复原会话','收到成员答复，正在继续原任务','正在投递成员提问','等待目标成员答复'])
export function stepLabel(step) {
  return step?.kind==='agent' && agentSteps.has(step.text)?translate(step.text):step?.text
}

export function applyPageLanguage(doc) {
  doc.documentElement.lang=language
  for(const element of doc.querySelectorAll('[data-i18n]')) {
    element.textContent=translate(element.getAttribute('data-i18n'))
  }
  for(const attribute of ['title','aria-label','placeholder','alt']) {
    const label='data-i18n-'+attribute
    for(const element of doc.querySelectorAll('['+label+']')) element.setAttribute(attribute,translate(element.getAttribute(label)))
  }
  globalThis.threadsDesktop?.rememberLanguage?.(language)
}

export function saveLanguage(value) {
  if (!supported.has(value) || value===language) return false
  localStorage.setItem(languageKey,value)
  return true
}
