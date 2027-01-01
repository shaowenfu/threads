// Claude Desktop 会话接入。读取 Claude Code 的本机会话注册表，按跨会话消息协议投递消息并接收回执。
import {createHash, randomBytes} from 'node:crypto'
import {chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync} from 'node:fs'
import {createConnection, createServer} from 'node:net'
import type {Socket} from 'node:net'
import {homedir} from 'node:os'
import {dirname, isAbsolute, join, resolve} from 'node:path'
import {formatThreadsPrompt} from '../../protocol/src/antigravity.ts'

export type ClaudeSessionStatus = 'idle' | 'active' | 'unknown'
export type ClaudeSession = {id: string; name: string; status: ClaudeSessionStatus; pid: number; socketPath: string; cwd: string; procStart?:string}
export type ClaudeRegistryOptions = {dir?: string; isRunning?: (pid: number, procStart?: string) => boolean}
export type ClaudeDeliveryStatus = 'held' | 'delivered' | 'refused' | 'expired' | 'denied' | 'dropped'
type ClaudeFrame = {
  msgV: number
  msg_id: string
  type: 'user'
  from: string
  message: {role: 'user'; content: string}
  priority: 'next'
}
type ClaudeHookEvent = {
  hook_event_name?: unknown
  session_id?: unknown
  cwd?: unknown
  model?: unknown
  prompt?: unknown
  prompt_id?: unknown
  last_assistant_message?: unknown
}

const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu
const maxFrameBytes = 1024 * 1024
const maxHookText = 200_000
const addressChars = /[^A-Za-z0-9:_/.\\-]/gu
// 正文同时含开括号和斜杠时，无法保证接收方识别来源标记；此时不带标记原样发送，内容和首行消息编号不变。
const openers = /[<\uFF1C\uFE64\u2329\u27E8\u3008\u2039\u02C2\u1438\u276C\u276E\u2770\u29FC\u226E\u227A\u22D6]/u
const slashes = /[/\uFF0F\u2215\u2044]/u
const peerPromptPrefix = /^Another Claude session sent a message:\r?\n/u
const peerWrapperStart = /^<cross-session-message(?:[ \t]+[a-z-]+="[^"<>\r\n]*")*[ \t]*>\r?\n/u
const threadsHeader = /^\[Threads message:([\da-f-]{36})(?: from:[^\]\r\n]+)?\](?:\r?\n|$)/iu

export function defaultSessionsDir() {
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions')
}

function isRunning(pid: number, procStart?: string) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false
  }
  if (!procStart || process.platform !== 'linux') return true
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // 进程名可能包含空格和括号，从最后一个右括号之后取字段；第 22 项是启动时刻。
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === procStart
  } catch {
    return true
  }
}

function ownedByUser(info: {uid: number; mode: number}, mask: number) {
  const uid = process.getuid?.()
  return uid === undefined || (info.uid === uid && (info.mode & mask) === 0)
}

function privateEndpoint(path: string) {
  if (!isAbsolute(path) || !path.endsWith('.sock')) throw new Error('Expected an absolute local .sock path')
  const endpoint = resolve(path)
  const info = lstatSync(endpoint)
  const parent = lstatSync(dirname(endpoint))
  if (!info.isSocket() || !ownedByUser(info, 0o077) || !parent.isDirectory() || !ownedByUser(parent, 0o022)) {
    throw new Error('Peer endpoint must be a private socket owned by the current user')
  }
  return endpoint
}

function readRecord(path: string, limit: number, mask = 0o022) {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(file)
    if (!info.isFile() || info.size > limit || !ownedByUser(info, mask)) return
    const record: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (record && typeof record === 'object' && !Array.isArray(record)) return record as Record<string, unknown>
  } finally {
    closeSync(file)
  }
}

// A resumed process may belong to Desktop or another terminal. Detect
// the exact id even if the other owner has no usable messaging socket.
export function claudeSessionBusy(id:string, options:ClaudeRegistryOptions={}) {
  const dir=options.dir ?? defaultSessionsDir()
  const running=options.isRunning ?? isRunning
  let files:string[]
  try { files=readdirSync(dir) } catch (err) { return (err as NodeJS.ErrnoException).code!=='ENOENT' }
  for (const file of files) {
    if (!/^[1-9]\d*\.json$/u.test(file)) continue
    try {
      const row=readRecord(join(dir,file),65_536)
      if (row && row.pid===Number(file.slice(0,-5)) && String(row.sessionId).toLowerCase()===id &&
          running(Number(row.pid),typeof row.procStart==='string'?row.procStart:undefined)) return true
    } catch { /* Ignore stale or incomplete records. */ }
  }
  return false
}

function sessionStatus(status: unknown): ClaudeSessionStatus {
  if (status === 'idle') return 'idle'
  if (status === 'busy' || status === 'active' || status === 'running') return 'active'
  return 'unknown'
}

function sessionName(record: Record<string, unknown>) {
  const name = typeof record.name === 'string' ? record.name.trim().slice(0, 200) : ''
  return name || 'Claude · ' + String(record.sessionId).slice(-8)
}

function canonicalDirectory(path:string) {
  try { return realpathSync.native(path) } catch { return resolve(path) }
}

function liveClaudeSessions(options:ClaudeRegistryOptions, requireDesktopOrigin:boolean, idFilter?:string) {
  const dir=options.dir ?? defaultSessionsDir()
  const running=options.isRunning ?? isRunning
  let files:string[]
  try { files=readdirSync(dir) } catch { return [] }

  const sessions:ClaudeSession[]=[]
  const liveCounts=new Map<string,number>()
  for (const file of files) {
    if (!/^[1-9]\d*\.json$/u.test(file)) continue
    const pid=Number(file.slice(0,-5))
    try {
      const record=readRecord(join(dir,file),65_536)
      if (!Number.isSafeInteger(pid) || !record || record.pid!==pid ||
          typeof record.sessionId!=='string' || !uuidPattern.test(record.sessionId) ||
          (record.entrypoint!==undefined && record.entrypoint!=='claude-desktop-3p')) continue
      const id=record.sessionId.toLowerCase()
      if (idFilter && id!==idFilter) continue
      const procStart=typeof record.procStart==='string' ? record.procStart : undefined
      if (!running(pid,procStart)) continue
      liveCounts.set(id,(liveCounts.get(id) ?? 0)+1)
      if ((requireDesktopOrigin && record.entrypoint!=='claude-desktop-3p') ||
          record.peerProtocol!==1 || typeof record.cwd!=='string' || !isAbsolute(record.cwd) ||
          typeof record.messagingSocketPath!=='string') continue
      sessions.push({id,name:sessionName(record),status:sessionStatus(record.status),pid,
        cwd:canonicalDirectory(record.cwd),procStart,socketPath:privateEndpoint(record.messagingSocketPath)})
    } catch { /* Ignore stale or incomplete registrations. */ }
  }
  // The same ID may briefly have two owners. Only one live owner can prove
  // which workspace and endpoint own the native conversation.
  return sessions.filter(session=>liveCounts.get(session.id)===1)
}

export function listClaudeSessions(cwd:string,options:ClaudeRegistryOptions={}):ClaudeSession[] {
  const target=canonicalDirectory(cwd)
  return liveClaudeSessions(options,false).filter(session=>session.cwd===target)
    .sort((a,b)=>a.name.localeCompare(b.name) || a.pid-b.pid)
}

export function findClaudeSession(cwd:string,sessionId:string,options:ClaudeRegistryOptions={}) {
  if (!uuidPattern.test(sessionId)) return
  const target=canonicalDirectory(cwd)
  return liveClaudeSessions(options,false,sessionId.toLowerCase()).find(session=>session.cwd===target)
}

export function claudeDesktopDirectory(
  query:{cursor?:string;limit?:number;id?:string}={},
  options:ClaudeRegistryOptions={}
) {
  const {id,cursor,limit:requestedLimit=50}=query
  if ((id && !uuidPattern.test(id)) || (cursor && !uuidPattern.test(cursor))) return {sessions:[],nextCursor:null}
  const limit=Number.isSafeInteger(requestedLimit) ? Math.min(100,Math.max(1,requestedLimit)) : 50
  const rows=liveClaudeSessions(options,true,id?.toLowerCase()).sort((a,b)=>a.id.localeCompare(b.id))
  const after=cursor?.toLowerCase()
  const available=after && !id ? rows.filter(row=>row.id>after) : rows
  const sessions=available.slice(0,limit).map(({id,name,cwd,status})=>({id,name,cwd,status}))
  return {sessions,nextCursor:available.length>limit ? sessions.at(-1)!.id : null}
}

// Read the credential only for the selected live session and its registered endpoint.
function deliveryToken(session: ClaudeSession, endpoint: string, options: ClaudeRegistryOptions) {
  const dir = options.dir ?? defaultSessionsDir()
  const running = options.isRunning ?? isRunning
  const record = readRecord(join(dir, `${session.pid}.json`), 65_536)
  const procStart = typeof record?.procStart === 'string' ? record.procStart : undefined
  if (!record || record.pid !== session.pid || typeof record.sessionId !== 'string' ||
    record.sessionId.toLowerCase() !== session.id.toLowerCase() || record.peerProtocol !== 1 ||
    (session.procStart !== undefined && session.procStart !== procStart) ||
    typeof record.cwd !== 'string' || !isAbsolute(record.cwd) || canonicalDirectory(record.cwd) !== session.cwd ||
    (record.entrypoint !== undefined && record.entrypoint !== 'claude-desktop-3p') ||
    typeof record.messagingSocketPath !== 'string' || privateEndpoint(record.messagingSocketPath) !== endpoint ||
    !running(session.pid, procStart)) {
    throw new Error('Claude session is no longer available')
  }
  const hash = createHash('sha256').update(endpoint).digest('hex')
  try {
    const key = readRecord(join(dir, `${session.pid}.${hash}.key`), 4096, 0o077)
    if (!key || typeof key.peerToken !== 'string' || !/^[0-9a-f]{32}$/u.test(key.peerToken) ||
      (typeof key.procStart === 'string' && ((procStart !== undefined && key.procStart !== procStart) ||
        !running(session.pid, key.procStart)))) {
      throw new Error('Claude session credential is unavailable')
    }
    return key.peerToken
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error('Claude session credential is unavailable')
  }
}

export function peerAddress(endpoint: string) {
  return 'uds:' + endpoint.replace(addressChars, char =>
    [...Buffer.from(char)].map(byte => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join(''))
}

function formatPeerContent(body: string, from: string) {
  if (openers.test(body) && slashes.test(body)) return body
  return `<cross-session-message from="${from}" from-name="Threads" from-mode="prompting">\n${body}\n</cross-session-message>`
}

export function claudePromptId(prompt: string): string | undefined {
  // Claude prefixes incoming peer prompts and may wrap content that already has a sender tag.
  const content = prompt.replace(peerPromptPrefix, '').replace(peerWrapperStart, '').replace(peerWrapperStart, '')
  const id = threadsHeader.exec(content)?.[1]
  if (id && uuidPattern.test(id)) return id.toLowerCase()
}

function formatClaudeFrame(from: string, messageId: string, sender: string, text: string): ClaudeFrame {
  return {
    msgV: 1,
    msg_id: messageId,
    type: 'user',
    from,
    message: {role: 'user', content: formatPeerContent(formatThreadsPrompt(messageId, sender, text), from)},
    priority: 'next',
  }
}

function sendClaudeFrame(input: {socketPath: string; token?: string; frame: ClaudeFrame; signal: AbortSignal}) {
  const line = JSON.stringify(input.frame) + '\n'
  if (Buffer.byteLength(line) > maxFrameBytes) return Promise.reject(new Error('Peer message exceeds 1 MiB'))
  return new Promise<void>((resolve, reject) => {
    const socket = createConnection({path: input.socketPath, signal: input.signal})
    let written = false
    const timer = setTimeout(() => socket.destroy(new Error('Peer send timed out')), 5000)
    socket.once('connect', () => {
      socket.write((input.token ? JSON.stringify({type: 'auth', token: input.token}) + '\n' : '') + line, () => {
        written = true
        socket.end()
      })
    })
    socket.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    socket.once('close', hadError => {
      clearTimeout(timer)
      if (hadError || !written) reject(new Error('Peer connection closed before send completed'))
      else resolve()
    })
  })
}

type OnStatus = (status: ClaudeDeliveryStatus, messageId: string, from: string) => void

// Claude only sends receipts to peer sockets in its own socket directory.
async function createClaudeInbox(directory: string, onStatus: OnStatus) {
  const parent = lstatSync(directory)
  if (!parent.isDirectory() || !ownedByUser(parent, 0o022)) {
    throw new Error('Inbox socket directory must be owned by the current user and not writable by others')
  }
  const endpoint = join(directory, `t-${randomBytes(8).toString('base64url')}.sock`)
  if (Buffer.byteLength(endpoint) > (process.platform === 'linux' ? 107 : 103)) {
    throw new Error('Claude inbox socket path is too long')
  }
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.setEncoding('utf8')
    socket.setTimeout(5000, () => socket.destroy())
    let buffer = ''
    socket.on('error', () => socket.destroy())
    socket.on('close', () => sockets.delete(socket))
    socket.on('data', chunk => {
      buffer += chunk
      let end: number
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (Buffer.byteLength(line) > maxFrameBytes) {
          socket.destroy()
          return
        }
        let frame: Record<string, unknown>
        try {
          frame = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        if (!frame || frame.type !== 'control' || frame.action !== 'peer_message_status' || typeof frame.orig_msg_id !== 'string' ||
          typeof frame.from !== 'string') {
          continue
        }
        const status = frame.status === 'expired' && frame.status_detail === 'refused' ? 'refused' : frame.status
        if (!['held', 'delivered', 'refused', 'expired', 'denied', 'dropped'].includes(status as string)) continue
        onStatus(status as ClaudeDeliveryStatus, frame.orig_msg_id, frame.from)
      }
      if (Buffer.byteLength(buffer) > maxFrameBytes) socket.destroy()
    })
  })
  function close() {
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    // Closing the listener removes the socket it bound. Never unlink an existing path.
    server.close()
  }
  try {
    await new Promise<void>((ok, fail) => {
      server.once('error', fail)
      server.listen(endpoint, () => {
        server.removeListener('error', fail)
        ok()
      })
    })
    chmodSync(endpoint, 0o600)
  } catch (error) {
    close()
    throw error
  }
  return {address: peerAddress(endpoint), close}
}

export function createClaudeTransport(onStatus: OnStatus, registry: ClaudeRegistryOptions = {}) {
  type Inbox = {
    ready: ReturnType<typeof createClaudeInbox>
    sending: number
    used: boolean
  }
  const inboxes = new Map<string, Inbox>()
  const lifetime = new AbortController()

  function closeInbox(inbox: Inbox) {
    void inbox.ready.then(ready => ready.close(), () => {})
  }

  return {
    async send(session: ClaudeSession, messageId: string, text: string, sender: string) {
      lifetime.signal.throwIfAborted()
      if (!Number.isSafeInteger(session.pid) || session.pid <= 0) throw new Error('Invalid Claude session')
      const endpoint = privateEndpoint(session.socketPath)
      const directory = dirname(endpoint)
      let inbox = inboxes.get(directory)
      if (!inbox) {
        inbox = {ready: createClaudeInbox(directory, onStatus), sending: 0, used: false}
        inboxes.set(directory, inbox)
      }
      inbox.sending++
      try {
        const ready = await inbox.ready
        lifetime.signal.throwIfAborted()
        const token = deliveryToken(session, endpoint, registry)
        await sendClaudeFrame({socketPath: endpoint, token,
          frame: formatClaudeFrame(ready.address, messageId, sender, text), signal: lifetime.signal})
        inbox.used = true
      } finally {
        inbox.sending--
        if (!inbox.used && inbox.sending === 0 && inboxes.get(directory) === inbox) {
          inboxes.delete(directory)
          closeInbox(inbox)
        }
      }
    },
    close() {
      lifetime.abort()
      for (const inbox of inboxes.values()) closeInbox(inbox)
      inboxes.clear()
    },
  }
}

function hookText(value: unknown) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && value.length <= maxHookText ? value : ''
}

// 把 Hook 事件转换为对工作台桥接的调用。没有可同步内容的事件返回 null。
export function claudeHookRequest(event: unknown) {
  if (!event || typeof event !== 'object') return null
  const input = event as ClaudeHookEvent
  if (typeof input.session_id !== 'string' || !uuidPattern.test(input.session_id)) return null
  const sessionId = input.session_id.toLowerCase()
  const promptId = typeof input.prompt_id === 'string' && uuidPattern.test(input.prompt_id) ? input.prompt_id.toLowerCase() : ''
  switch (input.hook_event_name) {
    case 'SessionStart':
      return {method: 'claude/session-start', params: {sessionId, cwd: hookText(input.cwd).slice(0, 4096), model: hookText(input.model).slice(0, 200)}}
    case 'UserPromptSubmit': {
      const prompt = hookText(input.prompt)
      return prompt ? {method: 'claude/prompt', params: {sessionId, promptId, prompt}} : null
    }
    case 'Stop':
      return {method: 'claude/stop', params: {sessionId, promptId, reply: hookText(input.last_assistant_message)}}
    case 'SessionEnd':
      return {method: 'claude/session-end', params: {sessionId}}
    default:
      return null
  }
}
