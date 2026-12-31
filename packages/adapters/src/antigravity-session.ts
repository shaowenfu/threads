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
import {formatThreadsPrompt, hasThreadsMessageMarker} from '../../protocol/src/antigravity.ts'

const execFileAsync = promisify(execFile)

export type AntigravityConversation = {
  id?: string
  metadata?: {
    createTime?: string
    projectId?: string
    environmentId?: string
    parentConversationId?: string
    tags?: string[]
  }
  annotations?: {
    title?: string
    archived?: boolean
  }
  state?: {
    summary?: string
    runState?: string
    updateTime?: string
  }
}

export type AntigravityServiceConfig = {
  lsAddress: string
  csrfToken: string
  projectId?: string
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
  options: {projectId?: string; pageSize?: number} = {},
): Promise<ExternalSession[]> {
  const requestBody: Record<string, unknown> = {
    pageSize: options.pageSize ?? 50,
    includeArchived: false,
  }
  const filterProjectId = options.projectId ?? config.projectId
  if (filterProjectId) requestBody.projectId = filterProjectId

  let data = await callConversationService<{conversations?: AntigravityConversation[]}>(
    config,
    'ListConversations',
    requestBody,
  )
  // Some host versions return no results for a project filter. Apply the
  // same native project boundary locally before exposing any session.
  if (filterProjectId && !data.conversations?.length) {
    delete requestBody.projectId
    data = await callConversationService(config,'ListConversations',requestBody)
  }
  const sessions: ExternalSession[] = []
  for (const conv of data.conversations ?? []) {
    if (!conv.id || conv.annotations?.archived || (filterProjectId && conv.metadata?.projectId !== filterProjectId)) continue
    const rawName = conv.annotations?.title?.trim() || ''
    sessions.push({
      id: conv.id,
      name: rawName ? rawName.slice(0, 200) : 'Antigravity · ' + conv.id.slice(-8),
      status: mapRunState(conv.state?.runState),
      provider: 'antigravity',
      projectId: conv.metadata?.projectId,
    })
  }
  return sessions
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
  if (!conv?.id || conv.id !== conversationId || conv.annotations?.archived) return null
  if (config.projectId && conv.metadata?.projectId !== config.projectId) return null
  const rawName = conv.annotations?.title?.trim() || ''
  return {
    id: conv.id,
    name: rawName ? rawName.slice(0, 200) : 'Antigravity · ' + conv.id.slice(-8),
    status: mapRunState(conv.state?.runState),
    provider: 'antigravity',
    projectId: conv.metadata?.projectId,
  }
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
    const detail = error instanceof Error ? error.message : String(error)
    // Fall back only when --as-user is explicitly unsupported in a non-sidecar context.
    if (/only available to sidecars|unknown flag/iu.test((error as {stderr?:string}).stderr ?? detail)) {
      await run(['send-message', '--title=Threads', sessionId, framed], {timeout: 15_000})
      return
    }
    throw error
  }
}

type TranscriptLine = {
  step_index?: number
  type?: string
  content?: string
  tool_calls?: unknown[]
  truncated_fields?: string[]
}

function readFullTranscriptStep(transcriptPath: string, stepIndex: number): string | null {
  const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl')
  if (!existsSync(fullPath)) return null
  const lines = readFileSync(fullPath, 'utf8').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim()
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw) as TranscriptLine
      if (parsed.step_index === stepIndex && typeof parsed.content === 'string') {
        return parsed.content.trim()
      }
    } catch {
      // Ignore malformed trailing line if still flushing.
    }
  }
  return null
}

/**
 * Extracts ONLY the final assistant reply corresponding to a specific Threads messageId
 * from an Antigravity transcript JSONL file. Never returns earlier turns or an answer to a different prompt.
 */
export function extractReplyFromTranscript(transcriptPath: string, messageId: string): string | null {
  if (!transcriptPath || !messageId || !existsSync(transcriptPath)) return null
  const rawLines = readFileSync(transcriptPath, 'utf8').split('\n')
  const parsed: TranscriptLine[] = []
  for (const line of rawLines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      parsed.push(JSON.parse(trimmed) as TranscriptLine)
    } catch {
      // Ignore partial/malformed line.
    }
  }

  let matchIndex = -1
  for (let i = parsed.length - 1; i >= 0; i--) {
    const entry = parsed[i]
    if ((entry.type === 'USER_INPUT' || entry.type === 'SYSTEM_MESSAGE') &&
      typeof entry.content === 'string' &&
      hasThreadsMessageMarker(entry.content, messageId)) {
      matchIndex = i
      break
    }
  }
  if (matchIndex === -1) return null

  let finalReply: TranscriptLine | null = null
  for (let i = parsed.length - 1; i > matchIndex; i--) {
    const entry = parsed[i]
    if (entry.type === 'USER_INPUT' || (entry.type === 'SYSTEM_MESSAGE' && entry.content?.includes('[Threads message:'))) return null
    if (entry.type === 'PLANNER_RESPONSE' && !finalReply) {
      if (entry.tool_calls?.length || !entry.content?.trim()) return null
      finalReply = entry
    }
  }
  if (!finalReply || typeof finalReply.content !== 'string') return null

  if (Array.isArray(finalReply.truncated_fields) &&
    finalReply.truncated_fields.includes('content') &&
    typeof finalReply.step_index === 'number') {
    const fullContent = readFullTranscriptStep(transcriptPath, finalReply.step_index)
    if (fullContent) return fullContent
  }
  return finalReply.content.trim()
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
  transcriptPath?: string
  terminationReason?: string
  error?: string
}

export async function handleAntigravityStopHook(
  event: StopHookEvent,
  options: {socketPath?: string; callRpc?: typeof callBridgeRpc} = {},
): Promise<Record<string, unknown>> {
  if (!event.conversationId || typeof event.conversationId !== 'string' ||
    (event.hookEventName && event.hookEventName !== 'Stop')) return {}
  const socketPath = options.socketPath ?? defaultBridgeSocketPath()
  const callRpc = options.callRpc ?? callBridgeRpc
  try {
    const pending = await callRpc<PendingDeliveryInfo | null>(socketPath, 'antigravity/pendingForSession', {
      sessionId: event.conversationId,
    })
    if (!pending?.messageId) return {}

    const reply = event.transcriptPath
      ? extractReplyFromTranscript(event.transcriptPath, pending.messageId)
      : null

    // A Stop event can belong to a turn that was already ending at dispatch.
    if (!reply && !event.transcriptPath) return {}
    if (!reply && !event.error && !['ERROR','USER_CANCELED'].includes(event.terminationReason ?? '')) return {}
    await callRpc(socketPath, 'antigravity/reply', {
      sessionId: event.conversationId,
      messageId: pending.messageId,
      reply: reply ?? undefined,
      terminationReason: event.terminationReason ?? 'NO_TOOL_CALL',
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
    if (method === 'antigravity/sessions') {
      const projectId = typeof params.projectId === 'string' && params.projectId ? params.projectId : undefined
      return {sessions: await listAntigravitySessions(options.service, {projectId})}
    }
    if (method === 'antigravity/session') {
      const sessionId = String(params.sessionId ?? '')
      if (!sessionId) throw new Error('Missing sessionId')
      return {session: await getAntigravitySession(options.service, sessionId)}
    }
    if (method === 'antigravity/send') {
      const sessionId = String(params.sessionId ?? '')
      const messageId = String(params.messageId ?? '')
      const text = String(params.text ?? '')
      const sender = typeof params.sender === 'string' ? params.sender : 'user'
      if (!sessionId || !messageId || !text) throw new Error('Missing send parameters')
      await sendAntigravityMessage(options.service, sessionId, messageId, text, sender)
      return {ok: true}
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
