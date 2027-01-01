import {createHash} from 'node:crypto'

export type ExternalSessionStatus = 'idle' | 'active' | 'unknown'

export type ExternalSession = {
  id: string
  name: string
  status: ExternalSessionStatus
  provider: 'antigravity'
  projectId?: string
  cwd?: string
}

export type ExternalProjectDirectory = {
  projectId: string
  cwd?: string
  availability: 'available' | 'unavailable' | 'ambiguous'
  sessions: ExternalSession[]
}

export type BridgeRequest = {
  id: number
  method: string
  params?: Record<string, unknown>
}

export type BridgeResponse = {
  id: number
  result?: unknown
  error?: {code?: number; message: string}
}

export type BridgeNotification = {
  method: string
  params?: Record<string, unknown>
}

export type BridgeFrame = BridgeRequest | BridgeResponse | BridgeNotification

export type PendingDeliveryInfo = {
  messageId: string
  projectId?: string
  groupReplyId?: string
  groupPromptDigest?: string
}

const messageMarkerPrefix = '[Threads message:'

export function formatThreadsPrompt(messageId: string, sender: string, text: string): string {
  const safeSender = sender.replace(/[\r\n\]]+/gu, ' ').trim() || 'user'
  return `${messageMarkerPrefix}${messageId} from:${safeSender}]\n${text}`
}

export function antigravityGroupPromptDigest(prompt: string): string {
  // Some native clients append a clock record to the wrapped user input.
  // Match the entire suffix. Never discard a free-form block after an input.
  const body = prompt.trim().replace(/^<USER_REQUEST>\s*([\s\S]*)\s*<\/USER_REQUEST>(?:\r?\n<ADDITIONAL_METADATA>\r?\nThe current local time is: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)\.\r?\n<\/ADDITIONAL_METADATA>)?$/u, '$1')
  return createHash('sha256').update(body.replace(/\r\n/gu, '\n').trim()).digest('hex')
}

// Antigravity wraps --as-user input in <USER_REQUEST>. Only a complete
// header at the start of the input identifies a turn, never a quote in its body.
export function threadsMessageId(content: string): string | undefined {
  return /^\s*(?:<USER_REQUEST>\s*)?\[Threads message:([\da-f-]{36})(?: from:[^\]\r\n]+)?\](?:\r?\n|$)/iu.exec(content)?.[1]
}
