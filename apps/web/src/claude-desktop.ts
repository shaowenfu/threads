import {claudeDesktopDirectory,claudePromptId,createClaudeTransport,findClaudeSession,listClaudeSessions,peerAddress} from '../../../packages/adapters/src/claude.ts'
import type {ClaudeRegistryOptions} from '../../../packages/adapters/src/claude.ts'
import type {DesktopDirectoryQuery} from './codex-desktop.ts'
import type {openWorkbench} from './workbench-store.ts'

// The existing workbench owns all bindings, dispatch and receipts. This
// adapter translates Claude's native callbacks into those delivery states.
export function createClaudeDesktop(store:ReturnType<typeof openWorkbench>, changed:()=>void, registry?:ClaudeRegistryOptions) {
  let closed = false
  let lastStatus = ''
  const session = (path:string,id:string) => path ? findClaudeSession(path,id,registry) : undefined
  const transport = createClaudeTransport((status,messageId,from) => {
    if (closed) return
    const d = store.pending().find(d=>d.provider === 'claude' && d.messageId === messageId)
    if (!d || d.delivery === 'running') return
    const peer = session(store.location(d.projectId),d.sessionId)
    if (!peer || peerAddress(peer.socketPath) !== from) return
    const updated = status === 'held'
      ? store.update(d,{delivery:'held',error:'请在原 Claude 会话中批准这条消息。'})
      : status === 'delivered' ? store.update(d,{delivery:'sent'})
      : store.update(d,{delivery:'failed',error:'Claude Desktop 未接收此消息。'})
    if (updated) changed()
  },registry)

  function hook(method:string, params:Record<string,unknown>) {
    const {sessionId,promptId,prompt,reply} = params
    if (typeof sessionId !== 'string') return {recorded:false}
    if (method === 'claude/bound') return store.claudeBindings().some(b=>b.sessionId === sessionId)
    if (method === 'claude/session-start' || method === 'claude/session-end') {
      const bound = store.claudeBindings().some(b=>b.sessionId === sessionId)
      if (bound) changed()
      return {bound}
    }
    // Never infer a response from the only open request or a timestamp.
    if (typeof promptId !== 'string' || !promptId || promptId.length > 128) return {recorded:false}
    let recorded = false
    if (method === 'claude/prompt' && typeof prompt === 'string' && prompt.trim() && prompt.length <= 200_000) {
      recorded = store.claudePrompt(sessionId,promptId,prompt,claudePromptId(prompt))
    } else if (method === 'claude/stop' && typeof reply === 'string' && reply.trim() && reply.length <= 200_000) {
      const d = store.claudeTurn(sessionId,promptId)
      if (d && ['native','running','unknown'].includes(d.delivery)) {
        recorded = store.update(d,{delivery:'answered',reply})
      }
    }
    if (recorded) changed()
    return {recorded}
  }

  return {
    session, hook, send:transport.send,
    desktopSessions(query:DesktopDirectoryQuery={}) {
      return claudeDesktopDirectory(query,registry)
    },
    sessions(path:string) {
      return path ? listClaudeSessions(path,registry).map(({id,name,status})=>({id,name,status,provider:'claude'})) : []
    },
    refreshStatus() {
      const status = store.claudeBindings().map(b=>session(b.path,b.sessionId)?.status ?? 'offline').join(',')
      if (status !== lastStatus) changed()
      lastStatus = status
    },
    close() {
      closed = true
      transport.close()
    },
  }
}
