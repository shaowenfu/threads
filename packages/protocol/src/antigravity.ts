export type Provider = 'codex' | 'antigravity'

export type ExternalSessionStatus = 'idle' | 'active' | 'notLoaded' | 'unknown'

export type ExternalSession = {
  id: string
  name: string
  status: ExternalSessionStatus
  provider?: Provider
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

export function hasThreadsMessageMarker(content: string, messageId: string): boolean {
  if (!content || !messageId) return false
  return content.includes(`${messageMarkerPrefix}${messageId} `) ||
    content.includes(`${messageMarkerPrefix}${messageId}]`)
}
