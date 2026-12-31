export type ExternalSessionStatus = 'idle' | 'active' | 'unknown'

export type ExternalSession = {
  id: string
  name: string
  status: ExternalSessionStatus
  provider: 'antigravity'
  projectId?: string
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
}

const messageMarkerPrefix = '[Threads message:'

export function formatThreadsPrompt(messageId: string, sender: string, text: string): string {
  const safeSender = sender.replace(/[\r\n\]]+/gu, ' ').trim() || 'user'
  return `${messageMarkerPrefix}${messageId} from:${safeSender}]\n${text}`
}

// Antigravity wraps --as-user input in <USER_REQUEST>. Only a complete
// header at the start of the input identifies a turn, never a quote in its body.
export function threadsMessageId(content: string): string | undefined {
  return /^\s*(?:<USER_REQUEST>\s*)?\[Threads message:([\da-f-]{36})(?: from:[^\]\r\n]+)?\](?:\r?\n|$)/iu.exec(content)?.[1]
}
