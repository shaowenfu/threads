// Use only the already running local Codex app server. In particular, never
// start or resume a thread here: Desktop may own it in a different process.
import {realpathSync, statSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute, join, resolve} from 'node:path'
import WebSocket from 'ws'
import {WorkbenchError} from './workbench-store.ts'
import type {Delivery, DeliveryUpdate} from './workbench-store.ts'

const defaultSocket = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-control', 'app-server-control.sock')
const unavailable = () => new WorkbenchError(503, '无法连接本机 Codex。请确认同一环境中的 Codex Desktop 正在运行。')
const unsupported = () => new WorkbenchError(502, '本机 Codex 暂不支持此操作。请检查 Desktop 版本和会话状态。')

// Only definite, pre-admission failures allow an automatic send to be queued.
// Never pass server diagnostics (which may contain private input) to the page.
const desktopOnly = '当前轮由 Codex Desktop 单独运行，请在原窗口插话，或改用排队'
export class SteerRefused extends Error {}
function rpcError(error:{code?:number;message?:string},steering:boolean) {
  if (steering) {
    const message=typeof error.message==='string'?error.message:''
    if (error.code===-32601) return new SteerRefused('当前 Codex 服务不支持插话，请改用排队')
    if (error.code===-32600) {
      if (/^thread not found\b/i.test(message)) return new SteerRefused(desktopOnly)
      if (/^(no active turn\b|expected (active )?turn (id )?mismatch\b)/i.test(message)) {
        return new SteerRefused('当前轮已结束或切换，请重新发送')
      }
    }
  }
  return unsupported()
}

export type Call = <T>(method:string, params:object) => Promise<T>
type Page<T> = {data:T[]; nextCursor?:string | null}
type Session = {
  id:string; name?:string; cwd:string; source:string; status?:{type:string}
  originator?:string|null; parentThreadId?:string|null; threadSource?:string|null; ephemeral?:boolean; archived?:boolean
}
export type DesktopDirectoryQuery = {cursor?:string;limit?:number;id?:string}
export type DesktopDirectoryEntry = {id:string;name:string;cwd:string;status:string}
export type DesktopDirectoryPage = {sessions:DesktopDirectoryEntry[];nextCursor:string|null}
const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu
type Item = {
  type:string; clientId?:string|null; clientUserMessageId?:string|null; text?:string; phase?:string
  content?:{type:string;text?:string}[]; delivery?:string|null; display?:{mode?:string}|null
}
type Turn = {id:string; status:string; startedAt?:number; completedAt?:number|null}
type Submission = {id:string; clientUserMessageId:string}

export type ServerFrame = {method:string; params:Record<string,unknown>;id?:number|string}
export type Observer = {frame:(frame:ServerFrame,reply:(result:object)=>void)=>void; close:()=>void}
export async function connectDesktop<T>(socketPath:string | undefined, work:(rpc:Call) => Promise<T>, observer?:Observer) {
  const path = socketPath ?? defaultSocket
  try {
    const socket = statSync(path)
    if (!socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o077)) throw unavailable()
  } catch { throw unavailable() }

  const ws = new WebSocket('ws+unix:' + path + ':/', {handshakeTimeout:3500, maxPayload:8 * 1024 * 1024, perMessageDeflate:false})
  let serial = 0
  const waiting = new Map<number, (result:unknown, error?:WorkbenchError | {code?:number;message?:string}) => void>()
  const disconnected = () => {
    observer?.close()
    for (const reject of waiting.values()) reject(null, unavailable())
  }
  ws.on('error', disconnected)
  ws.on('close', disconnected)
  ws.on('message', raw => {
    try {
      const frame = JSON.parse(raw.toString())
      if (frame.method) {
        if (observer && frame.params) observer.frame(frame, result => {
          if (frame.id !== undefined && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({id:frame.id,result}))
        })
        return
      }
      if (typeof frame.id !== 'number') return
      waiting.get(frame.id)?.(frame.result, frame.error)
    } catch { ws.terminate() }
  })
  const rpc:Call = <R>(method:string, params:object) => new Promise<R>((accept, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(unavailable())
    const id = ++serial
    const timeout = setTimeout(() => ws.terminate(), observer ? 30000 : 8000)
    waiting.set(id, (result, error) => {
      waiting.delete(id)
      clearTimeout(timeout)
      if (error) reject(error instanceof WorkbenchError ? error : rpcError(error,method==='turn/steer'))
      else accept(result as R)
    })
    ws.send(JSON.stringify({id, method, params}))
  })
  try {
    await new Promise<void>((ok, fail) => {
      ws.once('open', ok)
      ws.once('error', () => fail(unavailable()))
      ws.once('close', () => fail(unavailable()))
    })
    await rpc('initialize', {clientInfo:{name:'threads_workbench', title:'Threads', version:'0.1.0'}, capabilities:{experimentalApi:true}})
    ws.send(JSON.stringify({method:'initialized', params:{}}))
    return await work(rpc)
  } finally { ws.close() }
}

export function canonicalDesktopDirectory(path:string) {
  try { return realpathSync.native(path) } catch { return resolve(path) }
}

function directoryEntry(thread:Session, requireDesktopOrigin:boolean):DesktopDirectoryEntry | undefined {
  if (thread.source !== 'vscode' || thread.parentThreadId || thread.ephemeral || thread.archived ||
      (thread.threadSource && thread.threadSource !== 'user') ||
      (requireDesktopOrigin ? thread.originator !== 'Codex Desktop'
        : thread.originator != null && thread.originator !== 'Codex Desktop') ||
      typeof thread.id !== 'string' || !thread.id ||
      typeof thread.cwd !== 'string' || !isAbsolute(thread.cwd)) return
  const status = thread.status?.type
  return {
    id:thread.id,
    name:(typeof thread.name === 'string' && thread.name.trim().slice(0,200)) || 'Codex · ' + thread.id.slice(-8),
    cwd:canonicalDesktopDirectory(thread.cwd),
    status:status === 'active' || status === 'idle' || status === 'notLoaded' ? status : 'unknown'
  }
}

function collectEntries(rows:Session[], requireDesktopOrigin:boolean, target?:string) {
  const entries = new Map<string,DesktopDirectoryEntry>()
  const conflicts = new Set<string>()
  for (const row of rows) {
    const entry = directoryEntry(row,requireDesktopOrigin)
    if (!entry) continue
    const prior = entries.get(entry.id)
    if (!prior) entries.set(entry.id,entry)
    else if (prior.cwd !== entry.cwd) conflicts.add(entry.id)
    else if (prior.status !== entry.status) prior.status='unknown'
  }
  return [...entries.values()].filter(entry=>!conflicts.has(entry.id) && (!target || entry.cwd===target))
}

/** The directory uses only indexed, unarchived thread metadata from the local server. */
export async function desktopSessions(rpc:Call, query:DesktopDirectoryQuery={}):Promise<DesktopDirectoryPage> {
  const {cursor,id,limit:requestedLimit=50}=query
  const limit=Number.isSafeInteger(requestedLimit) ? Math.min(100,Math.max(1,requestedLimit)) : 50
  const params = {archived:false, sourceKinds:['vscode'], useStateDbOnly:true, limit}
  if (!id) {
    const page = await rpc<Page<Session>>('thread/list',{...params,cursor})
    return {
      sessions:collectEntries(page.data,true),
      nextCursor:page.nextCursor && page.nextCursor!==cursor ? page.nextCursor : null
    }
  }
  if (!uuidPattern.test(id)) return {sessions:[],nextCursor:null}
  const target=id.toLowerCase()
  let next:string|undefined
  const seen=new Set<string>()
  const rows:Session[]=[]
  do {
    const page:Page<Session> = await rpc('thread/list',{...params,includedThreadIds:[target],cursor:next})
    rows.push(...page.data.filter(row=>typeof row.id==='string' && row.id.toLowerCase()===target))
    next=page.nextCursor ?? undefined
    if (!next || seen.has(next)) break
    seen.add(next)
  } while (next)
  return {sessions:collectEntries(rows,true),nextCursor:null}
}

export async function sessions(rpc:Call, cwd:string) {
  if (!cwd) throw new WorkbenchError(400, '请先在项目设置中填写本机目录。')
  const target = canonicalDesktopDirectory(cwd)
  const rows:Session[]=[]
  // Older app servers and clients use the recorded cwd as an exact filter.
  for (const path of new Set([cwd,target])) {
    const cursors=new Set<string>()
    let cursor:string | null | undefined
    do {
      const page:Page<Session> = await rpc('thread/list',{cwd:path,archived:false,limit:50,cursor})
      rows.push(...page.data)
      cursor=page.nextCursor
      if (cursor && cursors.has(cursor)) break
      if (cursor) cursors.add(cursor)
    } while (cursor)
  }
  return collectEntries(rows,false,target).map(({id,name,status})=>({id,name,status}))
}

export async function projectSession(rpc:Call,cwd:string,id:string) {
  if (!cwd) return
  const scoped=(await sessions(rpc,cwd)).find(session=>session.id===id)
  if (scoped) return scoped
  const {sessions:exact}=await desktopSessions(rpc,{id})
  const matching=exact.find(session=>session.id===id && session.cwd===canonicalDesktopDirectory(cwd))
  if (matching) return {id:matching.id,name:matching.name,status:matching.status}
}

// Desktop may own the live turn in a different process. In that case
// thread/list says notLoaded and the current turn has no completion time.
function isRunning(turn:Turn) {
  return turn.status === 'inProgress' || (turn.status === 'interrupted' && !turn.completedAt)
}

export async function coordinatorIdle(rpc:Call, cwd:string, sessionId:string) {
  const session = await projectSession(rpc,cwd,sessionId)
  if (!session || !['idle','notLoaded'].includes(session.status)) return false
  const {data:[last]} = await rpc<Page<Turn>>('thread/turns/list',{
    threadId:sessionId,itemsView:'notLoaded',limit:1,sortDirection:'desc'
  })
  if (!last && session.status !== 'idle') return false
  if (last && (isRunning(last) || !['completed','interrupted','failed'].includes(last.status))) return false
  const queue = await rpc<Page<Submission>>('thread/queue/list',{threadId:sessionId,limit:1})
  return queue.data.length === 0
}

export async function submit(rpc:Call, sessionId:string, messageId:string, text:string) {
  const {queuedSubmission} = await rpc<{queuedSubmission:Submission}>('thread/queue/add', {
    threadId:sessionId, input:[{type:'text', text, text_elements:[]}], clientUserMessageId:messageId
  })
  if (!queuedSubmission?.id || queuedSubmission.clientUserMessageId !== messageId) throw unavailable()
  return queuedSubmission.id
}

// The native queue can accept a submission while its conversation is
// unloaded. Load just that conversation through the connected app server.
// Never create a session, start another turn, or issue a second submission.
export async function wakeQueuedDiscussion(rpc:Call,cwd:string,d:Delivery,current:()=>boolean) {
  if (d.delivery!=='queued' || d.threadId || d.turnId || !d.queueId || !current()) return false
  const session=await projectSession(rpc,cwd,d.sessionId)
  if (session?.status!=='notLoaded') return false
  const {data:[last]}=await rpc<Page<Turn>>('thread/turns/list',{
    threadId:d.sessionId,itemsView:'notLoaded',limit:1,sortDirection:'desc'
  })
  if (!last || isRunning(last) || !['completed','interrupted','failed'].includes(last.status)) return false
  const queue=await rpc<Page<Submission>>('thread/queue/list',{threadId:d.sessionId,limit:2})
  if (queue.nextCursor || queue.data.length!==1 || queue.data[0].id!==d.queueId ||
      queue.data[0].clientUserMessageId!==d.messageId || !current()) return false
  const {thread}=await rpc<{thread:Session}>('thread/resume',{threadId:d.sessionId,excludeTurns:true})
  return thread?.id===d.sessionId && canonicalDesktopDirectory(thread.cwd)===canonicalDesktopDirectory(cwd)
}

async function queued(rpc:Call, d:Delivery) {
  let cursor:string | undefined | null
  do {
    const page:Page<Submission> = await rpc('thread/queue/list', {threadId:d.sessionId, limit:50, cursor})
    const found = page.data.find(q => q.clientUserMessageId === d.messageId)
    if (found) return found.id
    cursor = page.nextCursor
  } while (cursor)
  return null
}

export async function withdraw(rpc:Call, d:Delivery) {
  const id = await queued(rpc, d)
  if (!id || id !== d.queueId) return false
  const result = await rpc<{deleted:boolean}>('thread/queue/delete', {threadId:d.sessionId, queuedSubmissionId:id})
  return result.deleted
}

async function items(rpc:Call, threadId:string, turnId:string, direction:'asc'|'desc') {
  const page = await rpc<Page<{turnId:string; item:Item}>>('thread/items/list', {
    threadId, turnId, sortDirection:direction, limit:8, deferImages:true,
    deferOutput:{commandExecution:true, mcpToolCall:true}
  })
  return page.data.filter(entry => entry.turnId === turnId).map(entry => entry.item)
}

// Desktop can advance several pages while the workbench is offline. Search
// at most 100 recent turns, matching only a confirmed turn or client ID.
async function deliveryTurn(rpc:Call, d:DeliveryTurnTarget) {
  let cursor:string|undefined
  const seen = new Set<string>()
  for (let page=0;page<5;page++) {
    const {data,nextCursor}:Page<Turn> = await rpc('thread/turns/list', {
      threadId:d.sessionId, itemsView:'notLoaded', limit:20, sortDirection:'desc', cursor
    })
    for (const turn of data) {
      if (d.turnId) {
        if (turn.id===d.turnId) return turn
        continue
      }
      if (d.createdAt!==undefined && turn.startedAt && turn.startedAt*1000<d.createdAt-3000) return
      const first = await items(rpc, d.sessionId, turn.id, 'asc')
      if (first.some(item => item.type==='userMessage' && discussionClientId(item)===d.messageId)) return turn
    }
    if (!nextCursor || seen.has(nextCursor)) return
    seen.add(nextCursor)
    cursor=nextCursor
  }
}

export async function inspectDelivery(rpc:Call, d:Delivery, idle?:()=>Promise<boolean>): Promise<DeliveryUpdate | undefined> {
  if (!d.turnId) {
    const queuedId = await queued(rpc, d)
    if (queuedId) return {delivery:'queued', queueId:queuedId}
  }
  const turn = await deliveryTurn(rpc,d)
  const resident = d.provider==='codex-desktop'
  const expired = Date.now() - d.createdAt > 120_000
  if (turn) {
    const turnId = turn.id
    // A different Desktop process can own a live turn. This read-only server
    // reports it as interrupted with no completion time until the owner finishes.
    if (isRunning(turn)) {
      return {delivery:'running', turnId}
    }
    if (turn.status === 'failed' || turn.status === 'interrupted') {
      return {delivery:'failed', turnId, error:'Codex 已停止处理，请在原会话查看详情。'}
    }
    if (turn.status === 'completed') {
      const last = await items(rpc, d.sessionId, turnId, 'desc')
      const answer = last.find(item => item.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer'))
      if (answer?.text?.trim()) return {delivery:'answered', turnId, reply:answer.text}
      // A completed turn may be visible just before its final item.
      if (resident && !expired) return
      return {delivery:'unknown', turnId, error:'原会话已结束，但未能确认最终回复。请在 Desktop 查看。'}
    }
  }
  // The known main turn may be older than the bounded history search.
  // A failed read or an active Desktop never proves the turn is missing.
  if(!turn && expired && !d.threadId && d.turnId && await idle?.()) {
    return {delivery:'unknown',turnId:d.turnId,error:'原会话已空闲，最近记录中未找到该轮，请在原会话核对。'}
  }
  if (expired && (!d.turnId || resident)) {
    if (d.turnId) return {delivery:'unknown', error:'未找到已确认的 Codex 轮次，请在原会话核对结果。'}
    return {delivery:'unknown', error:'未能确认 Codex 是否已接收。请检查原会话，避免重复发送。'}
  }
}

type DeliveryTurnTarget = {
  sessionId:string
  messageId:string
  turnId?:string|null
  createdAt?:number
}
export type DiscussionReplyTarget = DeliveryTurnTarget & {marker?:string;expectedText?:string}
export type DiscussionReply =
  | {status:'pending'|'ambiguous'|'failed';turnId?:string}
  | {status:'answered';turnId:string;reply:string}

function discussionClientId(item:Item) {
  return item.clientId ?? item.clientUserMessageId
}

function matchesDiscussion(item:Item,target:DiscussionReplyTarget) {
  if (target.expectedText!==undefined) {
    const text=item.content
      ? item.content.length===1 && item.content[0]?.type==='text' && item.content[0].text
      : item.text
    if (text!==target.expectedText) return false
  }
  const clientId=discussionClientId(item)
  if (clientId) return clientId===target.messageId
  if (!target.turnId || !target.marker || /[\r\n]/u.test(target.marker)) return false
  const text=item.content?.find(input=>input.type==='text')?.text ?? item.text
  return text?.split(/\r?\n/u,1)[0]===target.marker
}

/** Read only the verified final reply. Check every item of the selected turn for native steering. */
export async function inspectDiscussionReply(rpc:Call,target:DiscussionReplyTarget):Promise<DiscussionReply> {
  if (!target.messageId) return {status:'ambiguous'}
  const turn=await deliveryTurn(rpc,target)
  if (!turn) return {status:'pending',turnId:target.turnId ?? undefined}
  const turnId=turn.id
  let prompt:Item|undefined
  let answer:Item|undefined
  let cursor:string|undefined
  const seen=new Set<string>()
  for (let page=0;page<25;page++) {
    const {data,nextCursor}:Page<{turnId:string;item:Item}>=await rpc('thread/items/list',{
      threadId:target.sessionId,turnId,sortDirection:'asc',limit:50,cursor,deferImages:true,
      deferOutput:{commandExecution:true,mcpToolCall:true}
    })
    for (const entry of data) {
      if (entry.turnId!==turnId) continue
      const {item}=entry
      if (item.type==='userMessage') {
        if (prompt || answer || !matchesDiscussion(item,target)) return {status:'ambiguous',turnId}
        prompt=item
      } else if (item.type==='agentMessage' && item.phase==='final_answer') {
        if (answer || item.delivery || item.display?.mode==='hide') return {status:'ambiguous',turnId}
        answer=item
      }
    }
    if (!nextCursor) {
      if (!isRunning(turn) && (turn.status==='failed' || turn.status==='interrupted')) return {status:'failed',turnId}
      if (turn.status==='completed' && prompt && answer?.text?.trim()) {
        return {status:'answered',turnId,reply:answer.text}
      }
      return {status:'pending',turnId}
    }
    if (seen.has(nextCursor)) break
    seen.add(nextCursor)
    cursor=nextCursor
  }
  return {status:'ambiguous',turnId}
}

// A steer belongs to the exact observed turn. Never cancel work, resume the
// conversation or silently send the message again if the turn changed.
export async function activeTurn(rpc:Call, threadId:string, notLoaded=false) {
  const {data:[last]} = await rpc<Page<Turn>>('thread/turns/list',{
    threadId,itemsView:'notLoaded',limit:1,sortDirection:'desc'
  })
  if (!last || !isRunning(last)) throw new WorkbenchError(409,'当前没有进行中的 Codex 对话，请用 Enter 发送')
  // History from a different app-server process can prove work is ongoing,
  // but its unfinished "interrupted" record is not a local steering target.
  if (notLoaded && last.status==='interrupted') throw new SteerRefused(desktopOnly)
  return last.id
}

export async function steer(rpc:Call,threadId:string,expectedTurnId:string,clientUserMessageId:string,text:string) {
  const result = await rpc<{turnId:string}>('turn/steer',{
    threadId,expectedTurnId,clientUserMessageId,input:[{type:'text',text,text_elements:[]}]
  })
  if (result?.turnId !== expectedTurnId) throw unavailable()
}
