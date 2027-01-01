// Use only the already running local Codex app server. In particular, never
// start or resume a thread here: Desktop may own it in a different process.
import {statSync} from 'node:fs'
import {homedir} from 'node:os'
import {join, resolve} from 'node:path'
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
type Session = {id:string; name?:string; cwd:string; source:string; status?:{type:string}}
type Item = {type:string; clientId?:string; text?:string; phase?:string}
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

export async function sessions(rpc:Call, cwd:string) {
  if (!cwd) throw new WorkbenchError(400, '请先在项目设置中填写本机目录。')
  const result = new Map<string,{id:string;name:string;status:string}>()
  const cursors=new Set<string>()
  let cursor:string | null | undefined
  do {
    const page:Page<Session> = await rpc('thread/list', {cwd, archived:false, limit:50, cursor})
    for (const t of page.data) {
      // No previews, transcript, file names or client configuration in the browser.
      if (t.source !== 'vscode' || !t.cwd || resolve(t.cwd) !== cwd || !t.id) continue
      const status = t.status?.type
      const prior=result.get(t.id)
      if(prior) {
        if(prior.status!==status) prior.status='unknown'
        continue
      }
      result.set(t.id,{
        id:t.id, name:t.name?.trim().slice(0,200) || 'Codex · ' + t.id.slice(-8),
        status:status === 'active' || status === 'idle' || status === 'notLoaded' ? status : 'unknown'
      })
    }
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) break
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return [...result.values()]
}

// Desktop may own the live turn in a different process. In that case
// thread/list says notLoaded and the current turn has no completion time.
function isRunning(turn:Turn) {
  return turn.status === 'inProgress' || (turn.status === 'interrupted' && !turn.completedAt)
}

export async function coordinatorIdle(rpc:Call, cwd:string, sessionId:string) {
  const session = (await sessions(rpc,cwd)).find(s=>s.id === sessionId)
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
async function deliveryTurn(rpc:Call, d:Delivery) {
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
      if (turn.startedAt && turn.startedAt * 1000 < d.createdAt - 3000) return
      const first = await items(rpc, d.sessionId, turn.id, 'asc')
      if (first.some(item => item.type === 'userMessage' && item.clientId === d.messageId)) return turn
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
