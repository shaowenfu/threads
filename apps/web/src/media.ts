import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {open, realpath} from 'node:fs/promises'
import {homedir} from 'node:os'
import {isAbsolute, join, relative, resolve} from 'node:path'
import {marked} from 'marked'
import {connectDesktop} from './codex-desktop.ts'
import type {Attachment} from './desktop-history.ts'
import {WorkbenchError} from './workbench-store.ts'
import type {Message} from './workbench-store.ts'

type Project = {id:string; path:string; coordinator:{id:string}|null; messages:Message[]}
type Source = {root:string; path:string} | {threadId:string; attachment:Attachment}
const limit = 5 * 1024 * 1024
const missing = () => new WorkbenchError(404,'找不到此图片。')
const codexHome = process.env.CODEX_HOME || join(homedir(),'.codex')

function inside(root:string, file:string) {
  const path = relative(root,file)
  return path && !isAbsolute(path) && path.split('/').every(name => !name.startsWith('.'))
}

function local(root:string, name:string) {
  if (!root || !name || /^(?:[a-z]+:|\/\/)|[\0\\]/iu.test(name) || !/\.(?:png|jpe?g|gif|webp)$/iu.test(name)) return
  const path = resolve(root,name)
  if (inside(root,path)) return {root,path}
}

async function readLocal({root,path}:{root:string;path:string}) {
  const base = await realpath(root)
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    // Verify the opened descriptor, including parent symlinks, before reading.
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > limit ||
        !inside(base,await realpath('/proc/self/fd/'+file.fd))) throw missing()
    return await file.readFile()
  } finally { await file.close() }
}

function image(bytes:Buffer) {
  if (bytes.length > limit) throw missing()
  const header = bytes.subarray(0,12).toString('hex')
  if (header.startsWith('89504e470d0a1a0a')) return {mime:'image/png',bytes}
  if (header.startsWith('ffd8ff')) return {mime:'image/jpeg',bytes}
  if (/^47494638(37|39)61/u.test(header)) return {mime:'image/gif',bytes}
  if (/^52494646.{8}57454250/u.test(header)) return {mime:'image/webp',bytes}
  throw missing()
}

// Only issue URLs for images actually referenced by messages. The browser
// cannot supply a file path, a Desktop item ID, or a remote image URL.
export function createMedia(socketPath?:string) {
  const sources = new Map<string,Source>()
  function presentMessage({images,...message}:Message, project:Project) {
    function register(source:Source) {
      const key = createHash('sha256').update(JSON.stringify([project.id,message.id,source])).digest('hex')
      const url = '/api/media/' + key
      sources.set(url,source)
      return url
    }
    const media:Record<string,string> = {}
    if (message.text.includes('![')) {
      try {
        marked.walkTokens(marked.lexer(message.text), token => {
          if (token.type !== 'image') return
          const name = decodeURIComponent(token.href)
          const file = local(project.path,name)
          if (file) media[token.href] = register(file)
        })
      } catch { /* Invalid Markdown still displays as text. */ }
    }
    const attachments = []
    for (const attachment of images ?? []) {
      if (!project.coordinator) continue
      const path = attachment.localPath
      const source = path ? local(project.path,path) || local(join(codexHome,'attachments'),path)
        : {threadId:project.coordinator.id,attachment}
      if (source) attachments.push({url:register(source),alt:attachment.type === 'input' ? '用户图片' : '生成的图片'})
    }
    return {...message,media:Object.keys(media).length ? media : undefined,
      attachments:attachments.length ? attachments : undefined}
  }
  return {
    invalidate() { sources.clear() },
    present(state:{version:number; projects:Project[]}) {
      return {...state,projects:state.projects.map(p=>({...p,messages:p.messages.map(m=>presentMessage(m,p))}))}
    },
    async read(url:string) {
      const source = sources.get(url)
      if (!source) throw missing()
      try {
        if ('path' in source) return image(await readLocal(source))
        const {turnId,itemId,index} = source.attachment
        const data = await connectDesktop(socketPath,rpc => rpc<{url?:string;result?:string}>(
          'thread/images/read',{threadId:source.threadId,turnId,itemId,index}))
        const encoded = data.url?.match(/^data:image\/[a-z]+;base64,(.+)$/iu)?.[1] ?? data.result
        if (encoded) return image(Buffer.from(encoded,'base64'))
      } catch { /* Do not disclose any local path or transport errors. */ }
      throw missing()
    }
  }
}
