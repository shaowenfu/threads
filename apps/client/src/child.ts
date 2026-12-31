import {randomUUID} from 'node:crypto'
import {callBridgeRpc} from '../../../packages/adapters/src/antigravity-session.ts'

export async function readStdinText(): Promise<string> {
  let text = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    text += chunk
    if (text.length > 2 * 1024 * 1024) throw new Error('Hook payload too large')
  }
  return text
}

export async function report(provider: 'claude' | 'antigravity', socketPath: string, mode: 'report' | 'report-result', sub?: string) {
  const sessionId = provider === 'claude' ? process.env.CLAUDE_CODE_SESSION_ID : process.env.ANTIGRAVITY_CONVERSATION_ID
  if (!sessionId) throw Error('请从已绑定的子会话发起。')
  if (mode === 'report') {
    const requestId = sub || randomUUID()
    const text = await readStdinText()
    console.error(JSON.stringify({requestId}))
    const sent = await callBridgeRpc(socketPath, 'threads/sendToCoordinator', {provider, sessionId, requestId, text})
    console.log(JSON.stringify(sent))
  } else {
    if (!sub) throw Error('请提供消息编号。')
    const result = await callBridgeRpc(socketPath, 'threads/reportResult', {provider, sessionId, messageId: sub})
    if (!result) throw Error('未找到此会话发出的来信。')
    console.log(JSON.stringify(result))
  }
}
