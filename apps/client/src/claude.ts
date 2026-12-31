import {callBridgeRpc, defaultBridgeSocketPath} from '../../../packages/adapters/src/antigravity-session.ts'
import {claudeHookRequest} from '../../../packages/adapters/src/claude.ts'
import {readStdinText, report} from './child.ts'

async function main() {
  const [mode, sub] = process.argv.slice(2)
  const socketPath = process.env.THREADS_BRIDGE_SOCKET || defaultBridgeSocketPath()
  if (mode === 'hook') {
    try {
      const request = claudeHookRequest(JSON.parse(await readStdinText()))
      if (!request) return
      const {sessionId} = request.params
      // Project hooks also run in unbound chats. Only send content for an opted-in session.
      if (await callBridgeRpc(socketPath, 'claude/bound', {sessionId}, 1000) === true) {
        await callBridgeRpc(socketPath, request.method, request.params, 1500)
      }
    } catch {
      // An unavailable workbench must not block the native conversation or log its contents.
    } finally {
      console.log('{}')
    }
    return
  }
  if (mode === 'report' || mode === 'report-result') return report('claude', socketPath, mode, sub)
  throw Error('Usage: node apps/client/src/claude.ts <hook | report [REQUEST] | report-result MESSAGE>')
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
