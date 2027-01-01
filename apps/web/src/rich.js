import {translate} from './localization.js'
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[character])

export function mediaUrl(value) {
  return typeof value === 'string' && /^\/api\/media\/[a-f0-9]{64}$/.test(value) ? value : ''
}

function externalUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href
  } catch {
    // Relative and invalid URLs have no destination in the workbench.
  }
  return ''
}

function externalLink(url, label, title) {
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer"${title ? ` title="${escapeHtml(title)}"` : ''}>${label}</a>`
}

const displayMath = {
  name: 'displayMath',
  level: 'block',
  start: source => source.search(/^(?: {0,3})(?:\$\$|\\\[)/m),
  tokenizer(source) {
    const match = /^ {0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/.exec(source)
    if (match) return {type: 'displayMath', raw: match[0], text: (match[1] ?? match[2]).trim()}
  },
  renderer: token => `<div class="math-display">${escapeHtml(token.text)}</div>`
}

const inlineMath = {
  name: 'inlineMath',
  level: 'inline',
  start: source => source.search(/\$(?![\s$])|\\\(/),
  tokenizer(source) {
    const match = /^(?:\$(?![\s$])((?:\\[^\n]|[^\\$\n])+?)\$(?![\d$])|\\\((.+?)\\\))/.exec(source)
    if (match && !/\s$/.test(match[1] ?? '')) {
      return {type: 'inlineMath', raw: match[0], text: match[1] ?? match[2]}
    }
  },
  renderer: token => `<span class="math-inline">${escapeHtml(token.text)}</span>`
}

const tightLabel = {
  name: 'tightLabel',
  level: 'inline',
  tokenizer(source) {
    if (this.lexer.state.inLink || this.lexer.state.inRawBlock) return
    // A colon followed by closing stars and a word is not a Markdown
    // closing delimiter. Treat this common plain-label form as emphasis.
    const match = /^\*\*([\p{L}\p{N}][\p{L}\p{M}\p{N} /()（）·、-]*[：:])\*\*(?=[\p{L}\p{N}])/u.exec(source)
    if (match) return {type: 'tightLabel', raw: match[0], text: match[1]}
  },
  renderer: token => `<strong>${escapeHtml(token.text)}</strong>`
}

const writingBlock = {
  name: 'writingBlock',
  level: 'block',
  start: source => source.search(/^:::writing\{/m),
  tokenizer(source) {
    const match = /^:::writing\{([^\n]*)\}[^\S\n]*\n([\s\S]*?)^:::[^\S\n]*(?:\n|$)/m.exec(source)
    if (match?.index !== 0) return
    const title = /(?:^|\s)(?:title|subject)="([^"]*)"/.exec(match[1])?.[1]
    return {type: 'writingBlock', raw: match[0], title, tokens: this.lexer.blockTokens(match[2], [])}
  },
  renderer(token) {
    return `<section class="writing-block"><div class="writing-title">${escapeHtml(token.title || translate("文稿"))}</div><div class="writing-content">${this.parser.parse(token.tokens)}</div></section>`
  }
}

const markdownPolicy = {
  RETURN_DOM_FRAGMENT: true,
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ALLOWED_TAGS: [
    'a', 'blockquote', 'br', 'code', 'del', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
    'img', 'input', 'li', 'ol', 'p', 'pre', 'section', 'span', 'strong', 'table', 'tbody', 'td',
    'th', 'thead', 'tr', 'ul'
  ],
  ALLOWED_ATTR: ['align', 'alt', 'checked', 'class', 'disabled', 'href', 'rel', 'src', 'start', 'target', 'title', 'type']
}

function markdown(text, images, inBody) {
  const renderer = {
    html: token => escapeHtml(token.raw),
    link(token) {
      const label = this.parser.parseInline(token.tokens)
      const url = externalUrl(token.href)
      return url ? externalLink(url, label, token.title) : label
    },
    image(token) {
      const label = token.text || translate("图片")
      const local = mediaUrl(Object.hasOwn(images, token.href) && images[token.href])
      if (local) {
        inBody.add(local)
        return `<img src="${local}" alt="${escapeHtml(label)}">`
      }
      const external = externalUrl(token.href)
      return external ? externalLink(external, escapeHtml(label), translate("打开外部图片")) : escapeHtml(label)
    }
  }
  const parser = new globalThis.marked.Marked({gfm: true, breaks: true, renderer, extensions: [displayMath, inlineMath, tightLabel, writingBlock]})
  return globalThis.DOMPurify.sanitize(parser.parse(text), markdownPolicy)
}

function copyButton(action, label) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'code-copy'
  button.dataset.action = action
  button.textContent = translate("复制")
  button.setAttribute('aria-label', label)
  return button
}

export function renderMessage(message) {
  const inBody = new Set()
  const userText = message.kind === 'prompt' || message.kind === 'message'
  let content
  if (!userText && globalThis.marked?.Marked && globalThis.DOMPurify?.isSupported) {
    try {
      content = markdown(message.text, message.media || {}, inBody)
    } catch {
      inBody.clear()
    }
  }
  if (!content) {
    content = document.createDocumentFragment()
    const plain = document.createElement('div')
    plain.className = 'message-plain'
    plain.textContent = message.text
    content.append(plain)
  }

  for (const formula of content.querySelectorAll('.math-display, .math-inline')) {
    const displayMode = formula.classList.contains('math-display')
    try {
      const html = globalThis.katex?.renderToString(formula.textContent, {
        output: 'mathml', displayMode, trust: false, maxSize: 10, maxExpand: 1000
      })
      if (!html) continue
      formula.replaceChildren(globalThis.DOMPurify.sanitize(html, {
        USE_PROFILES: {mathMl: true}, FORBID_ATTR: ['style'], RETURN_DOM_FRAGMENT: true
      }))
    } catch {
      // The source remains visible when a formula can't be rendered.
    }
  }

  for (const code of content.querySelectorAll('pre > code')) {
    const pre = code.parentElement
    const language = /(?:^| )language-([\w+-]+)(?: |$)/.exec(code.className)?.[1]
    if (language && globalThis.hljs?.getLanguage(language)) globalThis.hljs.highlightElement(code)
    const frame = document.createElement('div')
    frame.className = 'code-block'
    const toolbar = document.createElement('div')
    toolbar.className = 'code-toolbar'
    const caption = document.createElement('span')
    caption.textContent = language || translate("代码")
    toolbar.append(caption, copyButton('copy-code', translate("复制代码")))
    pre.replaceWith(frame)
    frame.append(toolbar, pre)
    pre.tabIndex = 0
  }

  for (const block of content.querySelectorAll('.writing-block')) {
    const title = block.querySelector('.writing-title')
    title.append(copyButton('copy-writing', translate("复制文稿")))
  }

  for (const table of content.querySelectorAll('table')) {
    const frame = document.createElement('div')
    frame.className = 'table-scroll'
    frame.tabIndex = 0
    table.replaceWith(frame)
    frame.append(table)
  }

  for (const attachment of message.attachments || []) {
    const url = mediaUrl(attachment.url)
    if (!url || inBody.has(url)) continue
    inBody.add(url)
    const image = document.createElement('img')
    image.loading = 'lazy'
    image.src = url
    image.alt = attachment.alt || translate("图片")
    content.append(image)
  }

  for (const image of content.querySelectorAll('img')) {
    image.className = 'message-image'
    image.decoding = 'async'
    // A linked image already has a destination, so don't nest interactive elements.
    if (image.closest('a')) continue
    const preview = document.createElement('button')
    preview.type = 'button'
    preview.className = 'image-button'
    preview.dataset.action = 'preview-image'
    preview.setAttribute('aria-label', translate("放大图片 {0}", image.alt))
    image.replaceWith(preview)
    preview.append(image)
  }
  return content
}
