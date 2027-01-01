// Separate entry point so the project never registers a global messaging MCP.
import {randomUUID} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'
import {
  callBridgeRpc,
  defaultBridgeSocketPath,
  handleAntigravityStopHook,
  startAntigravitySidecarBridge,
} from '../../../packages/adapters/src/antigravity-session.ts'

import {readStdinText, report} from './child.ts'

async function main() {
  const rawArgs = process.argv.slice(2)
  let homeOverride: string | undefined
  let socketOverride: string | undefined
  let projectCwd: string | undefined
  let projectId = process.env.ANTIGRAVITY_PROJECT_ID
  const positional: string[] = []
  for (const arg of rawArgs) {
    if (arg.startsWith('--home=')) homeOverride = arg.slice('--home='.length)
    else if (arg.startsWith('--socket=')) socketOverride = arg.slice('--socket='.length)
    else if (arg.startsWith('--project-id=')) projectId = arg.slice('--project-id='.length)
    else if (arg.startsWith('--project-cwd=')) projectCwd = arg.slice('--project-cwd='.length)
    else positional.push(arg)
  }
  const [mode, sub] = positional
  const socketPath = socketOverride || process.env.THREADS_BRIDGE_SOCKET || defaultBridgeSocketPath(homeOverride)

  if (mode === 'sidecar') {
    const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || ''
    const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || ''
    if (!lsAddress || !csrfToken) {
      throw new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN. Run this under Antigravity Sidecar.')
    }
    const bridge = startAntigravitySidecarBridge({
      socketPath,
      service: {
        lsAddress,
        csrfToken,
        projectId,
        projectCwd,
      },
      onConnected: () => console.error('Threads Antigravity sidecar connected.'),
      onError: () => {},
    })
    process.once('SIGINT', () => bridge.close())
    process.once('SIGTERM', () => bridge.close())
    return
  }

  if (mode === 'hook' && sub === 'antigravity-stop') {
    const raw = await readStdinText()
    const event = raw.trim() ? JSON.parse(raw) as Record<string, unknown> : {}
    const response = await handleAntigravityStopHook(event, {socketPath, projectId})
    console.log(JSON.stringify(response))
    return
  }

  if (mode === 'report' || mode === 'report-result') {
    return report('antigravity', socketPath, mode, sub)
  }

  if (mode === 'list' || (['ask','send','status','result'].includes(mode) && sub)) {
    const coordinatorId = process.env.CODEX_THREAD_ID
    if (!coordinatorId) throw Error('请从已绑定的 Codex 会话发起。')
    if (mode === 'list') {
      console.log(JSON.stringify(await callBridgeRpc(socketPath,'threads/list',{coordinatorId})))
      return
    }
    const target = {coordinatorId,threadId:sub}
    if (mode === 'status') {
      console.log(JSON.stringify(await callBridgeRpc(socketPath,'threads/status',target)))
      return
    }
    let messageId = sub
    if (mode === 'ask' || mode === 'send') {
      const text = await readStdinText()
      const requestId = randomUUID()
      const sent = await callBridgeRpc<{messageId:string}>(socketPath,'threads/sendToThread',
        {...target,text,requestId},35000)
      if (mode === 'send') {
        console.log(JSON.stringify(sent))
        return
      }
      messageId = sent.messageId
      console.error(JSON.stringify({messageId}))
    }
    const until = Date.now()+120000
    do {
      const result = await callBridgeRpc<{delivery:string;reply?:string;error?:string}>(
        socketPath,'threads/result',{coordinatorId,messageId})
      if (!result) throw Error('没有找到当前 Coordinator 发出的这条消息。')
      if (mode === 'result' || !['running','sending','sent'].includes(result.delivery)) {
        console.log(JSON.stringify({messageId,...result}))
        if (result.delivery !== 'answered') process.exitCode = 1
        return
      }
      await wait(1000)
    } while (Date.now()<until)
    throw Error('仍在等待回信，请用 result 和原消息编号查询，不要重复发送。')
  }
  console.error('Usage: node apps/client/src/antigravity.ts <sidecar | hook antigravity-stop | list | ask THREAD | send THREAD | status THREAD | result MESSAGE | report [REQUEST] | report-result MESSAGE>')
  process.exitCode = 1
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
