import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {open, realpath} from 'node:fs/promises'
import {homedir, tmpdir} from 'node:os'
import {isAbsolute, join, relative, resolve} from 'node:path'
import {imageType, maxImageBytes as limit,pictureName} from './child-images.ts'
import {marked} from 'marked'
import {connectDesktop} from './codex-desktop.ts'
import type {Attachment} from './desktop-history.ts'
import {WorkbenchError} from './workbench-store.ts'
import type {Message} from './workbench-store.ts'

type Project = {id:string; path:string; coordinator:{id:string}|null; messages:Message[]}
type Local = {root:string; path:string; viewedTemp?:boolean}
type Source = Local | {threadId:string; attachment:Attachment}
type TurnPicture = {projectId:string;turnId:string;name:string}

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

async function readLocal({root,path,viewedTemp}:Local) {
  const base = await realpath(root)
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    // Verify the opened descriptor, including parent symlinks, before reading.
    const info = await file.stat()
    const actual = await realpath('/proc/self/fd/'+file.fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > limit || !inside(base,actual)) throw missing()
    if (viewedTemp && (info.uid !== process.getuid?.() || (info.mode & 0o022) || actual !== path)) throw missing()
    return await file.readFile()
  } finally { await file.close() }
}

function image(bytes:Buffer) {
  if (bytes.length > limit) throw missing()
  const type = imageType(bytes)
  if (type) return {mime:'image/'+type,bytes}
  throw missing()
}

// Only issue URLs for images actually referenced by messages. The browser
// cannot supply a file path, a Desktop item ID, or a remote image URL.
export function createMedia(socketPath?:string, home?:string,
    viewImage?:(projectId:string,turnId:string,name:string)=>{mime:string;bytes:Buffer}|undefined) {
  const sources = new Map<string,Source>()
  const turnSources = new Map<string,TurnPicture>()
  const mediaUrl = (scope:unknown[]) => '/api/media/' + createHash('sha256').update(JSON.stringify(scope)).digest('hex')
  function presentMessage({images,pictures,...message}:Message, project:Project) {
    function link(source:Source) {
      const url=mediaUrl([project.id,message.id,source])
      sources.set(url,source)
      return url
    }
    if (message.activity) {
      const steps = message.activity.steps.map(({imagePath,...step}) => {
        if (!project.coordinator || !imagePath || step.kind !== 'image') return step
        // Only a Desktop imageView item can refer to a temporary screenshot.
        // Only assistant replies may reference images in Markdown.
        const file = local(project.path,imagePath) || local(join(codexHome,'attachments'),imagePath)
        const temp = isAbsolute(imagePath) && local(tmpdir(),imagePath)
        const source = file || (temp && {...temp,viewedTemp:true})
        return source ? {...step,url:link(source)} : step
      })
      return {...message,activity:{...message.activity,steps}}
    }
    const media:Record<string,string> = {}
    if (message.kind === 'reply' && message.text.includes('![')) {
      try {
        marked.walkTokens(marked.lexer(message.text), token => {
          if (token.type !== 'image') return
          const name = decodeURIComponent(token.href)
          const file = local(project.path,name)
          if (file) media[token.href] = link(file)
        })
      } catch { /* Invalid Markdown still displays as text. */ }
    }
    const attachments = []
    for (const name of pictures ?? []) {
      if (!home || !pictureName.test(name)) continue
      attachments.push({url:link({root:home,path:join(home,name),viewedTemp:true}),alt:'粘贴的图片'})
    }
    for (const attachment of images ?? []) {
      if (!project.coordinator) continue
      const path = attachment.localPath
      const source = path ? local(project.path,path) || local(join(codexHome,'attachments'),path)
        : {threadId:project.coordinator.id,attachment}
      if (source) attachments.push({url:link(source),alt:attachment.type === 'input' ? '用户图片' : '生成的图片'})
    }
    return {...message,media:Object.keys(media).length ? media : undefined,
      attachments:attachments.length ? attachments : undefined}
  }
  return {
    invalidate() { sources.clear() },
    // Pasted images of a main-conversation turn. The browser receives an
    // opaque URL for this project and turn, never a file name or a path.
    turnAttachments(projectId:string, turnId:string, names:string[]) {
      if (!viewImage) return []
      return names.filter(name=>pictureName.test(name)).map(name=>{
        const url=mediaUrl([projectId,turnId,name])
        turnSources.set(url,{projectId,turnId,name})
        return {url,alt:'粘贴的图片'}
      })
    },
    present(state:{version:number; projects:Project[]}) {
      turnSources.clear()
      return {...state,projects:state.projects.map(p=>({...p,messages:p.messages.map(m=>presentMessage(m,p))}))}
    },
    async read(url:string) {
      const turn = turnSources.get(url)
      if (turn) {
        // A progress event may arrive before the browser retrieves its
        // attachment. Check the current scoped record and content on read.
        try {
          const picture=viewImage?.(turn.projectId,turn.turnId,turn.name)
          if (picture) return picture
        } catch { /* Missing or altered attachment. */ }
        throw missing()
      }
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
