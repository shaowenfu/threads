import {execFile} from 'node:child_process'
import {existsSync, readFileSync, statSync} from 'node:fs'
import {homedir} from 'node:os'
import {createConnection} from 'node:net'
import {dirname, join} from 'node:path'
import {promisify} from 'node:util'
import type {
  BridgeFrame,
  BridgeResponse,
  ExternalSession,
  ExternalSessionStatus,
  PendingDeliveryInfo,
} from '../../protocol/src/antigravity.ts'
import {antigravityGroupPromptDigest, formatThreadsPrompt, threadsMessageId} from '../../protocol/src/antigravity.ts'

const execFileAsync = promisify(execFile)

type AntigravityConversation = {
  id?: string
  metadata?: {projectId?: string}
  annotations?: {title?: string; archived?: boolean}
  state?: {runState?: string}
}

export type AntigravityServiceConfig = {
  lsAddress: string
  csrfToken: string
  projectId?: string
  projectCwd?: string
  agentapiPath?: string
  fetchImpl?: typeof fetch
  execSend?: (args: string[], options?: {timeout?: number}) => Promise<{stdout: string; stderr: string}>
}

export function defaultBridgeSocketPath(home = process.env.THREADS_HOME || join(homedir(), '.threads-local', 'workbench')) {
  return join(home, 'antigravity-bridge.sock')
}

export function mapRunState(runState: string | undefined): ExternalSessionStatus {
  if (runState === 'RUN_STATE_IDLE') return 'idle'
  if (runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING') return 'active'
  return 'unknown'
}

function toSession(conv: AntigravityConversation, projectId?: string): ExternalSession | null {
  if (!conv.id || conv.annotations?.archived || (projectId && conv.metadata?.projectId !== projectId)) return null
  return {
    id: conv.id,
    name: conv.annotations?.title?.trim().slice(0, 200) || 'Antigravity · ' + conv.id.slice(-8),
    status: mapRunState(conv.state?.runState),
    provider: 'antigravity',
    projectId: conv.metadata?.projectId,
  }
}

async function callConversationService<T>(
  config: Pick<AntigravityServiceConfig, 'lsAddress' | 'csrfToken' | 'fetchImpl'>,
  method: string,
  body: Record<string, unknown>,
): Promise<T> {
  const fetchFn = config.fetchImpl ?? fetch
  const url = `http://${config.lsAddress}/product.v1.ConversationService/${method}`
  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': config.csrfToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) {
    throw new Error(`ConversationService/${method} failed with HTTP ${response.status}`)
  }
  return await response.json() as T
}

export async function listAntigravitySessions(
  config: AntigravityServiceConfig,
  options: {pageSize?: number} = {},
): Promise<ExternalSession[]> {
  const requestBody: Record<string, unknown> = {
    pageSize: options.pageSize ?? 50,
    includeArchived: false,
  }
  const filterProjectId = config.projectId
  if (filterProjectId) requestBody.projectId = filterProjectId

  type Page={conversations?: AntigravityConversation[];nextPageToken?:string}
  const sessions=new Map<string,ExternalSession>()
  async function collect() {
    const tokens=new Set<string>()
    let pageToken:string|undefined
    do {
      const page:Page=await callConversationService<Page>(config,'ListConversations',{...requestBody,pageToken})
      for (const conv of page.conversations ?? []) {
        const session=toSession(conv,filterProjectId)
        if (session) sessions.set(session.id,session)
      }
      pageToken=page.nextPageToken
      if (!pageToken || tokens.has(pageToken)) break
      tokens.add(pageToken)
    } while (pageToken)
  }
  await collect()
  // Older hosts may ignore the native filter. Keep the project check on every page.
  if (filterProjectId && !sessions.size) {
    delete requestBody.projectId
    await collect()
  }
  return [...sessions.values()]
}

export async function getAntigravitySession(
  config: AntigravityServiceConfig,
  conversationId: string,
): Promise<ExternalSession | null> {
  const data = await callConversationService<AntigravityConversation | {conversation?: AntigravityConversation}>(
    config,
    'GetConversation',
    {conversationId},
  )
  const conv = 'conversation' in data && data.conversation ? data.conversation : data as AntigravityConversation
  return conv?.id === conversationId ? toSession(conv, config.projectId) : null
}

export async function sendAntigravityMessage(
  config: Pick<AntigravityServiceConfig, 'agentapiPath' | 'execSend'>,
  sessionId: string,
  messageId: string,
  text: string,
  sender = 'user',
): Promise<void> {
  const framed = formatThreadsPrompt(messageId, sender, text)
  const bin = config.agentapiPath || process.env.ANTIGRAVITY_AGENTAPI_BIN || 'agentapi'
  const run = config.execSend ?? ((args: string[], options?: {timeout?: number}) =>
    execFileAsync(bin, args, {timeout: options?.timeout ?? 15_000, encoding: 'utf8'}))

  try {
    await run(['send-message', '--as-user', sessionId, framed], {timeout: 15_000})
  } catch (error) {
    // execFile's error message can echo the entire prompt. Only trust an
    // explicit flag diagnostic, never a timeout or arbitrary command text.
    const failure = error as {stderr?: string; killed?: boolean; signal?: string}
    const diagnostic = failure?.stderr ?? (error instanceof Error ? error.message : '')
    const unsupported = /^(?:error:\s*)?(?:unknown flag:\s*--as-user|(?:flag )?--as-user (?:is )?only available to sidecars)\s*\.?$/imu
    if (!failure?.killed && !failure?.signal && unsupported.test(diagnostic.split('\n', 1)[0])) {
      await run(['send-message', '--title=Threads', sessionId, framed], {timeout: 15_000})
      return
    }
    throw error
  }
}

type TranscriptLine = {
  source?: string
  status?: string
  created_at?: string
  step_index?: number
  type?: string
  content?: string
  tool_calls?: unknown[]
  truncated_fields?: string[]
}

function readFullTranscriptStep(transcriptPath: string, stepIndex: number, requireComplete = false,
    expected:'PLANNER_RESPONSE'|'USER_INPUT'='PLANNER_RESPONSE'): string | null {
  const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl')
  if (!existsSync(fullPath)) return null
  const lines = readFileSync(fullPath, 'utf8').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim()
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw) as TranscriptLine
      if (parsed.step_index === stepIndex && parsed.type === expected &&
        !parsed.tool_calls?.length && typeof parsed.content === 'string') {
        if (!requireComplete) return parsed.content.trim()
        return parsed.truncated_fields?.includes('content') ? null : parsed.content
      }
    } catch {
      // Ignore malformed trailing line if still flushing.
    }
  }
  return null
}

// Stop can race with the next request. Walk back to the latest input and
// distinguish a matching but unfinished turn from an unrelated one.
function matchingTurn(path: string, messageId: string): {final?: TranscriptLine} | null {
  if (!path || !messageId || !existsSync(path)) return null
  const lines = readFileSync(path, 'utf8').split('\n')
  let final: TranscriptLine | undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue
    let entry: TranscriptLine
    try { entry = JSON.parse(lines[i]) }
    catch { return null } // Do not cross an unreadable turn boundary.
    if (entry?.type === 'PLANNER_RESPONSE') final ??= entry
    if (entry?.type !== 'USER_INPUT' && entry?.type !== 'SYSTEM_MESSAGE') continue
    const id = typeof entry.content === 'string' ? threadsMessageId(entry.content) : undefined
    if (entry.type === 'SYSTEM_MESSAGE' && !id) continue
    if (id !== messageId) return null
    return {final}
  }
  return null
}

// The client can attach an automatic context envelope immediately after
// an explicit input. Exclude just the event paired to that exact step. The
// matched input and every other input still have to pass the receipt check.
function nativeContext(input:TranscriptLine, next?:TranscriptLine) {
  return input.source==='USER_EXPLICIT' && input.status==='DONE' && typeof input.step_index==='number' &&
    input.created_at && input.created_at===next?.created_at && next?.step_index===input.step_index+1 &&
    next.type==='SYSTEM_MESSAGE' && next.source==='SYSTEM' && next.status==='DONE' &&
    !next.truncated_fields?.includes('content') && typeof next.content==='string' &&
    !/\[Threads |<USER_REQUEST>|<ADDITIONAL_METADATA>/u.test(next.content) &&
    /\n\n<SYSTEM_MESSAGE>\n[\s\S]+\n<\/SYSTEM_MESSAGE>$/u.test(next.content.trim())
}

// A native group turn can contain several input records. Inspect its whole
// input block, stopping at the preceding completed reply so a later private
// Stop cannot claim an earlier group request.
function matchingGroupTurn(path: string, messageId: string, digest: string): {final?: TranscriptLine; mixed: boolean} | null {
  if (!existsSync(path)) return null
  let final: TranscriptLine | undefined
  let inputs = 0
  let found = false
  let changed = false
  let following:TranscriptLine|undefined
  const lines = readFileSync(path, 'utf8').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue
    let entry: TranscriptLine
    try { entry = JSON.parse(lines[i]) }
    catch { return null }
    const next=following
    following=entry
    if (entry?.type === 'PLANNER_RESPONSE') {
      if (!inputs) final ??= entry
      else if (!entry.tool_calls?.length && typeof entry.content === 'string' && entry.content.trim()) break
      continue
    }
    if (entry?.type !== 'USER_INPUT' && entry?.type !== 'SYSTEM_MESSAGE') continue
    inputs++
    if (entry.type !== 'USER_INPUT' || typeof entry.content !== 'string' || threadsMessageId(entry.content) !== messageId) continue
    found = true
    const content=entry.truncated_fields?.includes('content')
      ? typeof entry.step_index==='number' && readFullTranscriptStep(path,entry.step_index,true,'USER_INPUT')
      : entry.content
    if (!content || antigravityGroupPromptDigest(content)!==digest) changed=true
    else if (content.startsWith('<USER_REQUEST>') && content.endsWith('</ADDITIONAL_METADATA>') &&
        nativeContext(entry,next)) inputs--
  }
  return found ? {final, mixed: changed || inputs !== 1} : null
}

function groupFinalText(path: string, final?: TranscriptLine): {reply?: string; limit?: true} {
  if (!final || final.tool_calls?.length) return {}
  let reply = typeof final.content === 'string' ? final.content : ''
  if (final.truncated_fields?.includes('content')) {
    const complete = typeof final.step_index === 'number' && readFullTranscriptStep(path, final.step_index, true)
    if (!complete) return {limit:true}
    reply = complete
  }
  if (reply.length > 32_000 || Buffer.byteLength(reply) > 120_000) return {limit:true}
  return reply.trim() ? {reply} : {}
}

function finalText(path: string, final?: TranscriptLine): string | null {
  if (!final || final.tool_calls?.length || typeof final.content !== 'string') return null
  if (final.truncated_fields?.includes('content') && typeof final.step_index === 'number') {
    return readFullTranscriptStep(path, final.step_index) || final.content.trim() || null
  }
  return final.content.trim() || null
}

export function extractReplyFromTranscript(path: string, messageId: string): string | null {
  return finalText(path, matchingTurn(path, messageId)?.final)
}

export function verifyPrivateSocket(socketPath: string) {
  const info = statSync(socketPath)
  const uid = process.getuid?.()
  if (!info.isSocket() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0) {
    throw new Error('Threads bridge socket permissions are invalid.')
  }
}

export async function callBridgeRpc<T>(
  socketPath: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 8000,
): Promise<T> {
  verifyPrivateSocket(socketPath)
  return await new Promise<T>((resolve, reject) => {
    const socket = createConnection(socketPath)
    let buffer = ''
    let settled = false
    const done = (err?: Error, value?: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(value as T)
    }
    const timer = setTimeout(() => done(new Error('Threads bridge request timed out.')), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('error', err => done(err))
    socket.on('close', () => done(new Error('Threads bridge connection closed.')))
    socket.on('connect', () => {
      socket.write(JSON.stringify({id: 1, method, params}) + '\n')
    })
    socket.on('data', chunk => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line) {
          try {
            const frame = JSON.parse(line) as BridgeResponse
            if (frame.id === 1) {
              if (frame.error) done(new Error(frame.error.message || 'Bridge RPC error'))
              else done(undefined, frame.result as T)
              return
            }
          } catch {
            done(new Error('Invalid bridge response'))
            return
          }
        }
        newline = buffer.indexOf('\n')
      }
    })
  })
}

export type StopHookEvent = {
  hookEventName?: string
  conversationId?: string
  projectId?: string
  transcriptPath?: string
  terminationReason?: string
  error?: string
}

export async function handleAntigravityStopHook(
  event: StopHookEvent,
  options: {socketPath?: string; projectId?: string; callRpc?: typeof callBridgeRpc} = {},
): Promise<Record<string, unknown>> {
  if (!event.conversationId || typeof event.conversationId !== 'string' ||
    (event.hookEventName && event.hookEventName !== 'Stop')) return {}
  const socketPath = options.socketPath ?? defaultBridgeSocketPath()
  const callRpc = options.callRpc ?? callBridgeRpc
  const eventProjectId = typeof event.projectId === 'string' && event.projectId ? event.projectId : undefined
  if (options.projectId && eventProjectId && options.projectId !== eventProjectId) return {}
  const projectId = options.projectId || eventProjectId
  try {
    const pending = await callRpc<PendingDeliveryInfo | null>(socketPath, 'antigravity/pendingForSession', {
      sessionId: event.conversationId,
      projectId,
    })
    if (!pending?.messageId || (projectId && pending.projectId && projectId !== pending.projectId) ||
      (pending.groupReplyId && (pending.groupReplyId !== pending.messageId ||
        typeof pending.groupPromptDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(pending.groupPromptDigest)))) return {}

    if (!event.transcriptPath) return {}
    const receipt = {
      sessionId: event.conversationId,
      messageId: pending.messageId,
      projectId: projectId ?? pending.projectId,
      groupReplyId: pending.groupReplyId,
    }
    const reason = event.terminationReason ?? 'NO_TOOL_CALL'
    const failed = event.error || reason === 'ERROR' || reason === 'USER_CANCELED'
    if (pending.groupReplyId && pending.groupPromptDigest) {
      const turn = matchingGroupTurn(event.transcriptPath, pending.messageId, pending.groupPromptDigest)
      if (!turn) return {}
      const result = turn.mixed || failed ? {} : groupFinalText(event.transcriptPath, turn.final)
      if (turn.mixed || result.limit) {
        await callRpc(socketPath, 'antigravity/reply', {...receipt, discussionError:turn.mixed?'mixed':'limit'})
      } else if (result.reply || failed) {
        await callRpc(socketPath, 'antigravity/reply', {...receipt, reply:result.reply,
          terminationReason:reason==='ERROR' || reason==='USER_CANCELED' ? reason : 'NO_TOOL_CALL',
          error:event.error?'AG_ERROR':undefined})
      }
      return {}
    }
    const turn = matchingTurn(event.transcriptPath, pending.messageId)
    if (!turn) return {}
    const reply = failed ? null : finalText(event.transcriptPath, turn.final)
    if (!reply && !failed) return {}
    await callRpc(socketPath, 'antigravity/reply', {...receipt,
      reply: reply ?? undefined,
      terminationReason: reason,
      error: event.error ? 'AG_ERROR' : undefined,
    })
  } catch {
    // Fail open so Antigravity conversation loop is never disrupted by a stopped workbench.
  }
  return {}
}

export type SidecarBridgeOptions = {
  socketPath?: string
  service: AntigravityServiceConfig
  reconnectDelayMs?: number
  onConnected?: () => void
  onError?: (error: Error) => void
}

export function startAntigravitySidecarBridge(options: SidecarBridgeOptions) {
  const socketPath = options.socketPath ?? defaultBridgeSocketPath()
  const reconnectDelay = options.reconnectDelayMs ?? 2000
  let stopped = false
  let activeSocket: ReturnType<typeof createConnection> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null

  async function handleRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const scope = options.service.projectId
    const requested = typeof params.projectId === 'string' ? params.projectId : undefined
    if (scope && requested !== undefined && requested !== scope) throw new Error('Unexpected Antigravity project')
    const service = {...options.service, projectId:scope ?? requested}
    if (method === 'antigravity/directory' && requested === undefined) {
      // The native list operation also works without a project filter. This
      // path exposes only projected metadata and never changes the send scope.
      return {sessions: await listAntigravitySessions({...service, projectId:undefined})}
    }
    if (method === 'antigravity/sessions') {
      return {sessions: await listAntigravitySessions(service)}
    }
    if (method === 'antigravity/session') {
      const sessionId = String(params.sessionId ?? '')
      if (!sessionId) throw new Error('Missing sessionId')
      return {session: await getAntigravitySession(service, sessionId)}
    }
    if (method === 'antigravity/send') {
      const sessionId = String(params.sessionId ?? '')
      const messageId = String(params.messageId ?? '')
      const text = String(params.text ?? '')
      const sender = typeof params.sender === 'string' ? params.sender : 'user'
      if (!sessionId || !messageId || !text) throw new Error('Missing send parameters')
      const session = await getAntigravitySession(service, sessionId)
      if (!session || session.status !== 'idle') throw new Error('Antigravity destination could not be verified as idle')
      await sendAntigravityMessage(service, sessionId, messageId, text, sender)
      return {ok:true, sessionId, projectId:session.projectId, messageId}
    }
    throw new Error(`Unsupported sidecar method: ${method}`)
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, reconnectDelay)
  }

  function connect() {
    if (stopped) return
    try {
      verifyPrivateSocket(socketPath)
    } catch {
      scheduleReconnect()
      return
    }
    const socket = createConnection(socketPath)
    activeSocket = socket
    let buffer = ''
    socket.setEncoding('utf8')

    socket.on('connect', () => {
      socket.write(JSON.stringify({
        method: 'sidecar/hello',
        params: {
          provider: 'antigravity',
          pid: process.pid,
          projectId: options.service.projectId ?? null,
          cwd: options.service.projectId ? options.service.projectCwd : undefined,
        },
      }) + '\n')
      options.onConnected?.()
    })

    socket.on('data', chunk => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line) {
          let frame: BridgeFrame
          try {
            frame = JSON.parse(line) as BridgeFrame
          } catch {
            socket.destroy()
            return
          }
          if ('id' in frame && 'method' in frame && typeof frame.id === 'number') {
            const reqId = frame.id
            handleRequest(frame.method, frame.params ?? {}).then(
              result => {
                if (!socket.destroyed) socket.write(JSON.stringify({id: reqId, result}) + '\n')
              },
              () => {
                const message = 'Antigravity 未确认操作，请检查原会话。'
                if (!socket.destroyed) socket.write(JSON.stringify({id: reqId, error: {message}}) + '\n')
              },
            )
          }
        }
        newline = buffer.indexOf('\n')
      }
    })

    socket.on('error', err => {
      options.onError?.(err)
    })

    socket.on('close', () => {
      if (activeSocket === socket) activeSocket = null
      scheduleReconnect()
    })
  }

  connect()

  return {
    close() {
      stopped = true
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      activeSocket?.destroy()
      activeSocket = null
    },
  }
}
