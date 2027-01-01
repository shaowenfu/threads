import {createHash} from 'node:crypto'
import {projectSession,type Call} from './codex-desktop.ts'
import {readActivity} from './desktop-activity.ts'
import type {Activity,TurnInfo} from './desktop-activity.ts'

export type Binding = {
  projectId:string; sessionId:string; path:string; lastTurn:string|null
  resumeAfter?:string|null; roleVersion?:number
}
export type Attachment = {type:'input'|'generated'; index:number; itemId:string; turnId:string; localPath?:string}
export type ChatEntry = {
  id:string; kind:'prompt'|'reply'; text:string; createdAt:number; attachments:Attachment[]; clientId?:string
}
export type ChatTurn = {id:string; entries:ChatEntry[]; clients:string[]; activity?:Activity}
export type History = {turns:ChatTurn[]; latest:string}

type Input = {
  type:string; text?:string; path?:string
  imageRef?:{turnId:string; itemId:string; index:number}
}
type Item = {
  id:string; type:string; clientId?:string; clientUserMessageId?:string; phase?:string; text?:string
  content?:Input[]; startedAtMs?:number; completedAtMs?:number
}
type Turn = TurnInfo & {items:Item[]}
type Page<T=Turn> = {data:T[]; nextCursor?:string|null}

// Only a positively identified, idle Desktop can attest to an empty history.
// A different process can own a live turn even when the session is notLoaded.
export async function idleBoundary(rpc:Call,cwd:string,sessionId:string,isClosed?:()=>boolean) {
  // Two observations narrow the race with Desktop. They do not lock it.
  // Bound both the overall wait and pagination through the session list.
  const stopped=new Error('无法及时核对 Codex 会话。')
  let expired=false
  async function observe() {
    const cursors=new Set<string>()
    const bounded:Call=async <T>(method:string,params:object)=>{
      if (expired || isClosed?.()) throw stopped
      const result=await rpc<T>(method,params)
      if (expired || isClosed?.()) throw stopped
      if (method==='thread/list') {
        const cursor=(result as Page<unknown>).nextCursor
        if (cursor && (cursors.size>=99 || cursors.has(cursor))) throw stopped
        if (cursor) cursors.add(cursor)
      }
      return result
    }
    const match=await projectSession(bounded,cwd,sessionId)
    if (!match || !['idle','notLoaded'].includes(match.status)) return
    const page=await bounded<Page<TurnInfo>>('thread/turns/list',{
      threadId:sessionId,itemsView:'notLoaded',sortDirection:'desc',limit:1
    })
    if (!Array.isArray(page.data) || page.data.length>1) return
    const turn=page.data[0]
    if (!page.data.length) {
      if (page.nextCursor || match.status!=='idle') return
    } else if (!turn || typeof turn.id!=='string' || !turn.id.trim() ||
      !(turn.status==='completed' || turn.status==='failed' ||
        (turn.status==='interrupted' && typeof turn.completedAt==='number' && turn.completedAt>0))) return
    const queue=await bounded<Page<unknown>>('thread/queue/list',{threadId:sessionId,limit:1})
    if (!Array.isArray(queue.data) || queue.data.length || queue.nextCursor) return
    return {lastTurn:turn?.id??null,status:match.status,end:turn?.status,completedAt:turn?.completedAt}
  }
  async function verify() {
    const before=await observe()
    if (!before) return
    const after=await observe()
    if (after && before.lastTurn===after.lastTurn && before.status===after.status &&
        before.end===after.end && before.completedAt===after.completedAt) return {lastTurn:after.lastTurn}
  }
  const timeout=Promise.withResolvers<undefined>()
  const timer=setTimeout(()=>{expired=true;timeout.resolve(undefined)},8000)
  try {return await Promise.race([verify(),timeout.promise])}
  catch (error) {if (error!==stopped) throw error}
  finally {clearTimeout(timer)}
}

type Batch={cursor?:string;ids:string[]}
type Scan={identity:string;cursor:string;digest:string;round:number;marker:string;updated:number}
const scans=new Map<string,Scan>()
const changed='Codex 历史位置发生变化，暂未导入，将重新核对。'
const missing='未找到上次同步的历史位置。已暂停导入，请在 Codex Desktop 核对原会话。'
const checking='正在分批核对 Codex 历史，核对后将继续同步。'
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Find the oldest outstanding page by ID alone. A new RPC connection is used
// on every poll. Keep one bounded checkpoint per project, never an RPC, turn
// body or permission to import an earlier page. Recheck the overlap on resume.
async function resumedTurns(rpc:Call,binding:Binding,saved?:Scan):Promise<Batch|string> {
  const identity=digest([binding.projectId,binding.path,binding.sessionId,binding.roleVersion,
    binding.lastTurn,binding.resumeAfter])
  const anchor=binding.lastTurn ?? binding.resumeAfter
  const seen=new Set<string>()
  const checkpoint=saved?.identity===identity ? saved : undefined
  let cursor=checkpoint?.cursor
  let newer:Batch|undefined
  const read=(cursor?:string,limit=100)=>rpc<Page<TurnInfo>>('thread/turns/list',{
    threadId:binding.sessionId,itemsView:'notLoaded',sortDirection:'desc',limit,cursor
  })
  for (let i=0;i<10;i++) {
    if (i && checkpoint && cursor===checkpoint.marker) return changed
    if (cursor) seen.add(cursor)
    const page=await read(cursor)
    if (!Array.isArray(page.data) || page.data.length>100) return changed
    if (!i && checkpoint && digest(page.data.map(t=>t.id))!==checkpoint.digest) return changed
    const ids:string[]=[]
    for (const {id} of page.data) {
      if (typeof id!=='string' || !id.trim() || ids.includes(id) || newer?.ids.includes(id)) return changed
      if (id===anchor) {
        const batch=ids.length || !newer ? {cursor,ids} : newer
        // When the anchor is first on a page, a stale cursor might have
        // jumped from a *private* page to the anchor. Prove adjacency with
        // both IDs in one metadata response before accepting the newer page.
        if (batch===newer && newer.cursor) {
          const n=newer.ids.length-1
          let edge:string|null|undefined=newer.cursor
          if (n) {
            const prefix=await read(edge,n)
            if (prefix.data.length!==n || prefix.data.some((t,j)=>t.id!==batch.ids[j])) return changed
            edge=prefix.nextCursor
          }
          if (!edge) return changed
          const pair=await read(edge,2)
          if (pair.data[0]?.id!==newer.ids[n] || pair.data[1]?.id!==id) return changed
        }
        if (id!==binding.resumeAfter) batch.ids.push(id)
        return batch
      }
      if (id===binding.resumeAfter) return missing
      ids.push(id)
    }
    // A verified empty conversation has no resident turn to skip.
    if (!page.nextCursor) return anchor===null ? {cursor,ids} : missing
    if (!ids.length || typeof page.nextCursor!=='string' || page.nextCursor.length>4096 ||
      seen.has(page.nextCursor)) return changed
    newer={cursor,ids}
    cursor=page.nextCursor
  }
  if (!newer?.cursor) return changed
  if (scans.size>=128) {
    // Preserve progress for active projects. An abandoned scan expires.
    const oldest=scans.keys().next().value!
    if (Date.now()-scans.get(oldest)!.updated<60_000) return checking
    scans.delete(oldest)
  }
  // Sample at powers of two to detect long cursor cycles across polls
  // without keeping an unbounded set of visited pages.
  const round=(checkpoint?.round??0)+1
  const marker=checkpoint && (round & (round-1)) ? checkpoint.marker : newer.cursor
  scans.set(binding.projectId,{identity,cursor:newer.cursor,digest:digest(newer.ids),round,marker,updated:Date.now()})
  return checking
}

// Project and turn scope matter: older app servers number some items locally.
function visible(turn:Turn, binding:Binding):ChatTurn {
  const entries:ChatEntry[] = []
  const clients:string[] = []
  const generated:Attachment[] = []
  for (const item of turn.items) {
    if (!item.id) continue
    const id = createHash('sha256').update(JSON.stringify([binding.projectId,binding.sessionId,turn.id,item.id])).digest('hex')
    if (item.type === 'userMessage') {
      const clientId=item.clientId ?? item.clientUserMessageId
      if (clientId) clients.push(clientId)
      const content = item.content ?? []
      const text = content.filter(c => c.type === 'text').map(c => c.text).join('\n')
      const attachments:Attachment[] = []
      for (const [position,part] of content.entries()) {
        if (part.type === 'image' || part.type === 'localImage') {
          // Desktop indexes the whole input, including text preceding an image.
          const ref = part.imageRef
          const index = ref?.turnId === turn.id && ref.itemId === item.id &&
            Number.isSafeInteger(ref.index) && ref.index >= 0 ? ref.index : position
          attachments.push({type:'input',turnId:turn.id,itemId:item.id,index,
            localPath:part.type === 'localImage' ? part.path : undefined})
        }
      }
      if (text || attachments.length) entries.push({id,kind:'prompt',text,attachments,clientId,
        createdAt:item.startedAtMs ?? (turn.startedAt ?? 0)*1000})
    } else if (item.type === 'imageGeneration') {
      generated.push({type:'generated',turnId:turn.id,itemId:item.id,index:0})
    } else if (item.type === 'agentMessage' && (item.phase === 'final_answer' || !item.phase) && item.text) {
      entries.push({id,kind:'reply',text:item.text,attachments:[],
        createdAt:item.completedAtMs ?? item.startedAtMs ?? (turn.completedAt ?? turn.startedAt ?? 0)*1000})
    }
  }
  const answer = entries.findLast(e => e.kind === 'reply')
  if (answer) answer.attachments.push(...generated)
  return {id:turn.id,entries,clients}
}

// Revisit the last turn for its final answer. The first page also fills in
// activity for messages already synced by earlier versions of the workbench.
export async function history(rpc:Call, binding:Binding,
  cached?:(turnId:string)=>Activity|undefined,notice?:(value:string|null)=>void):Promise<History | null> {
  const saved=scans.get(binding.projectId)
  scans.delete(binding.projectId)
  let status:string|null='暂时无法核对 Codex 历史，将自动重试。'
  try {
    const batch=binding.resumeAfter===undefined ? undefined : await resumedTurns(rpc,binding,saved)
    if (typeof batch==='string') {
      status=batch
      return null
    }
    if (batch && !batch.ids.length) {
      status=null
      return null
    }
    const result=await readTurns(rpc,binding,cached,batch)
    status=batch && !result ? changed : batch?.cursor ? '正在分批同步交接后的 Codex 历史。' : null
    return result
  } finally {notice?.(status)}
}

async function readTurns(rpc:Call,binding:Binding,cached?: (turnId:string)=>Activity|undefined,
  batch?:Batch):Promise<History|null> {
  const allowed=batch?.ids
  const turns:ChatTurn[] = []
  const seen=new Set<string>()
  let cursor:string|null|undefined=batch?.cursor
  let caughtUp = false
  do {
    const page:Page = await rpc('thread/turns/list', {
      threadId:binding.sessionId, itemsView:'summary', deferImages:true,
      sortDirection:'desc',limit:allowed ? Math.min(10,allowed.length-turns.length) : 10,cursor
    })
    for (const turn of page.data) {
      if (allowed) {
        if (turns.length===allowed.length) break
        // The Desktop may have advanced between the ID read and this page.
        if (allowed[turns.length]!==turn.id) return null
      }
      const previous = cached?.(turn.id)
      if (caughtUp && (cursor || !cached)) break
      if (caughtUp && previous && previous.status !== 'running') continue
      const chat = visible(turn,binding)
      if (chat.entries.some(e=>e.kind === 'prompt')) {
        chat.activity = await readActivity(rpc,binding.sessionId,turn,!batch?.cursor && !turns.length,previous)
      }
      if (!caughtUp || chat.activity) turns.push(chat)
      if (turn.id === binding.lastTurn) caughtUp = true
    }
    if (allowed && turns.length===allowed.length) break
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) return null
    if (cursor) seen.add(cursor)
  } while ((binding.lastTurn || allowed) && !caughtUp && cursor && turns.length < (allowed?.length ?? 100) && seen.size <= 100)
  if (!turns.length || (allowed && turns.length!==allowed.length)) return null
  return {latest:turns[0].id,turns:turns.reverse()}
}
