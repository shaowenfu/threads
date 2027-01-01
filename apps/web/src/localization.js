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
