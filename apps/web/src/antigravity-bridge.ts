import {chmodSync, lstatSync, unlinkSync} from 'node:fs'
import {createServer, createConnection} from 'node:net'
import type {Socket} from 'node:net'
import type {BridgeFrame, BridgeResponse, ExternalSession} from '../../../packages/protocol/src/antigravity.ts'
import {WorkbenchError} from './workbench-store.ts'

const unavailable = () => new WorkbenchError(503, '无法连接本机 Antigravity。请确认 Antigravity Sidecar 已启用并运行。')

export type BridgeRpcHandler = (method: string, params: Record<string, unknown>) => Promise<unknown>

export function createAntigravityBridge(socketPath: string, onClientRpc: BridgeRpcHandler, onChange:()=>void, onOwner?:()=>void) {
  let sidecar: Socket | null = null
  let serial = 0
  const waiting = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()

  function failWaiting() {
    for (const [id, entry] of waiting) {
      waiting.delete(id)
      clearTimeout(entry.timer)
      entry.reject(unavailable())
    }
  }

  function callSidecar<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    if (!sidecar || sidecar.destroyed) return Promise.reject(unavailable())
    return new Promise<T>((resolve, reject) => {
      const id = ++serial
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(unavailable())
      }, timeoutMs)
      waiting.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer,
      })
      sidecar!.write(JSON.stringify({id, method, params}) + '\n')
    })
  }

  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.setEncoding('utf8')
    let buffer = ''

    socket.on('close', () => {
      sockets.delete(socket)
      if (sidecar === socket) {
        sidecar = null
        failWaiting()
        onChange()
      }
    })
    socket.on('error', () => {
      socket.destroy()
    })

    socket.on('data', chunk => {
      buffer += chunk
      if (buffer.length > 2 * 1024 * 1024) return socket.destroy()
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
          if (!frame || typeof frame !== 'object') return socket.destroy()
          if ('method' in frame && frame.method === 'sidecar/hello') {
            if (frame.params?.provider !== 'antigravity' || (sidecar && !sidecar.destroyed)) return socket.destroy()
            sidecar = socket
            onChange()
          } else if ('id' in frame && !('method' in frame) && typeof frame.id === 'number') {
            if (socket !== sidecar) return socket.destroy()
            const response = frame as BridgeResponse
            const pending = waiting.get(response.id)
            if (pending) {
              waiting.delete(response.id)
              clearTimeout(pending.timer)
              if (response.error) pending.reject(new WorkbenchError(502, 'Antigravity 未确认操作，请检查原会话。'))
              else pending.resolve(response.result)
            }
          } else if ('id' in frame && 'method' in frame && typeof frame.id === 'number') {
            const reqId = frame.id
            onClientRpc(frame.method, frame.params ?? {}).then(
              result => {
                if (!socket.destroyed) socket.write(JSON.stringify({id: reqId, result}) + '\n')
              },
              error => {
                const message = error instanceof Error ? error.message : String(error)
                const code = error instanceof WorkbenchError ? error.status : 500
                if (!socket.destroyed) socket.write(JSON.stringify({id: reqId, error: {code, message}}) + '\n')
              },
            )
          }
        }
        newline = buffer.indexOf('\n')
      }
    })
  })

  // An existing listener belongs to another workbench. Never unlink it.
  let closed = false
  server.on('error', () => {
    console.error('Antigravity 连接不可用，请检查工作台目录和现有服务。')
  })
  function listen() {
    if (!closed) server.listen(socketPath, () => {
      chmodSync(socketPath,0o600)
      if (!closed) onOwner?.()
    })
  }
  try {
    const existing = lstatSync(socketPath)
    if (!existing.isSocket() || existing.uid !== process.getuid?.()) throw Error('Unsafe socket')
    const check = createConnection(socketPath)
    check.once('connect', () => check.destroy())
    check.once('error', error => {
      if (closed || (error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') return
      try {
        if (lstatSync(socketPath).ino !== existing.ino) return
        unlinkSync(socketPath)
        listen()
      } catch { /* Another instance may have replaced the socket. */ }
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') listen()
  }

  return {
    socketPath,
    connected: () => Boolean(sidecar && !sidecar.destroyed),
    async sessions(): Promise<ExternalSession[]> {
      const result = await callSidecar<{sessions: ExternalSession[]}>('antigravity/sessions')
      return result.sessions ?? []
    },
    async session(sessionId: string): Promise<ExternalSession | null> {
      const result = await callSidecar<{session: ExternalSession | null}>('antigravity/session', {sessionId})
      return result.session ?? null
    },
    async send(sessionId: string, messageId: string, text: string, sender = 'user'): Promise<void> {
      await callSidecar('antigravity/send', {sessionId, messageId, text, sender})
    },
    close() {
      failWaiting()
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      sidecar = null
      closed = true
      if (server.listening) server.close()
    },
  }
}
