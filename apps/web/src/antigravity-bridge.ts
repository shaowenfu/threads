import {chmodSync, lstatSync, realpathSync, statSync, unlinkSync} from 'node:fs'
import {isAbsolute} from 'node:path'
import {createServer, createConnection} from 'node:net'
import type {Socket} from 'node:net'
import type {BridgeFrame, BridgeResponse, ExternalProjectDirectory, ExternalSession} from '../../../packages/protocol/src/antigravity.ts'
import {WorkbenchError} from './workbench-store.ts'

const unavailable = () => new WorkbenchError(503, '无法连接本机 Antigravity。请确认 Antigravity Sidecar 已启用并运行。')

export type BridgeRpcHandler = (method: string, params: Record<string, unknown>) => Promise<unknown>

export function createAntigravityBridge(socketPath: string, onClientRpc: BridgeRpcHandler, onChange:()=>void, onOwner?:()=>void) {
  type Connection = {socket: Socket; projectId?: string; cwd?: string}
  const connections = new Map<Socket, Connection>()
  const knownProjects = new Set<string>()
  let serial = 0
  const waiting = new Map<number, {
    socket: Socket
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()

  function failWaiting(socket?: Socket) {
    for (const [id, entry] of waiting) {
      if (socket && entry.socket !== socket) continue
      waiting.delete(id)
      clearTimeout(entry.timer)
      entry.reject(unavailable())
    }
  }

  function candidates(projectId?: string) {
    const live = [...connections.values()].filter(connection => !connection.socket.destroyed)
    if (projectId === undefined) return live
    const scoped = live.filter(connection => connection.projectId === projectId)
    if (scoped.length || knownProjects.has(projectId)) return scoped
    // A legacy unscoped sidecar may answer an explicit native project query.
    // A named connection is never used as a fallback for another project.
    return live.length === 1 && live[0].projectId === undefined ? live : []
  }

  function requireConnection(projectId?: string): Connection {
    const matches = candidates(projectId)
    if (matches.length > 1) throw new WorkbenchError(409, 'Antigravity 项目连接有歧义，请仅保留对应项目的 Sidecar。')
    if (!matches.length) throw unavailable()
    return matches[0]
  }

  function callSidecar<T>(connection: Connection, projectId: string | undefined, method: string,
    params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    if (requireConnection(projectId) !== connection) return Promise.reject(unavailable())
    const {socket} = connection
    return new Promise<T>((resolve, reject) => {
      const id = ++serial
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(unavailable())
      }, timeoutMs)
      waiting.set(id, {
        socket,
        resolve: value => resolve(value as T),
        reject,
        timer,
      })
      socket.write(JSON.stringify({id, method, params: {...params, projectId}}) + '\n')
    })
  }

  function scopedSession(connection: Connection, projectId: string | undefined, session?: ExternalSession | null): ExternalSession | null {
    const scope = projectId ?? connection.projectId
    if (typeof session?.id !== 'string' || !session.id || session.provider !== 'antigravity' ||
      (scope !== undefined && session.projectId !== scope)) return null
    const {id, provider} = session
    const name = typeof session.name === 'string' ? session.name.trim().slice(0,200) : ''
    const status = session.status === 'idle' || session.status === 'active' ? session.status : 'unknown'
    const nativeProjectId = typeof session.projectId === 'string' ? session.projectId : undefined
    return {
      id, name:name || 'Antigravity · ' + id.slice(-8), status, provider, projectId:nativeProjectId,
      ...(connection.cwd ? {cwd:connection.cwd} : {}),
    }
  }

  async function list(connection: Connection, projectId?: string): Promise<ExternalSession[]> {
    const result = await callSidecar<{sessions?: ExternalSession[]}>(connection, projectId, 'antigravity/sessions')
    if (requireConnection(projectId) !== connection) throw unavailable()
    const sessions = (result.sessions ?? []).flatMap(session => scopedSession(connection, projectId, session) ?? [])
    const ids = new Set<string>()
    const duplicates = new Set<string>()
    for (const {id} of sessions) {
      if (ids.has(id)) duplicates.add(id)
      ids.add(id)
    }
    return sessions.filter(({id}) => !duplicates.has(id))
  }

  async function exact(connection: Connection, sessionId: string, projectId?: string): Promise<ExternalSession | null> {
    const result = await callSidecar<{session?: ExternalSession | null}>(connection, projectId, 'antigravity/session', {sessionId})
    if (requireConnection(projectId) !== connection) throw unavailable()
    return result.session?.id === sessionId ? scopedSession(connection, projectId, result.session) : null
  }

  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.setEncoding('utf8')
    let buffer = ''

    socket.on('close', () => {
      sockets.delete(socket)
      if (connections.delete(socket)) {
        failWaiting(socket)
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
            if (frame.params?.provider !== 'antigravity' || connections.has(socket)) return socket.destroy()
            const projectId = frame.params.projectId
            if (projectId != null && (typeof projectId !== 'string' || !projectId.trim() ||
              projectId !== projectId.trim() || projectId.length > 512)) return socket.destroy()
            let cwd: string | undefined
            if (projectId && typeof frame.params.cwd === 'string' && isAbsolute(frame.params.cwd)) {
              try {
                const canonical = realpathSync(frame.params.cwd)
                if (statSync(canonical).isDirectory()) cwd = canonical
              } catch { /* The directory cannot be verified on this host. */ }
            }
            connections.set(socket, {socket, projectId:projectId ?? undefined, cwd})
            if (projectId) knownProjects.add(projectId)
            onChange()
          } else if ('id' in frame && !('method' in frame) && typeof frame.id === 'number') {
            if (!connections.has(socket)) return socket.destroy()
            const response = frame as BridgeResponse
            const pending = waiting.get(response.id)
            if (pending && pending.socket !== socket) return socket.destroy()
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
    connected: (projectId?: string) => {
      const matches = candidates(projectId)
      return projectId === undefined ? matches.length > 0 : matches.length === 1
    },
    async directory(projectId?: string): Promise<ExternalProjectDirectory[]> {
      const visible = new Map<string, ExternalSession[]>()
      const live = candidates()
      if (live.length === 1 && (projectId === undefined || candidates(projectId).length === 0)) {
        const source = live[0]
        try {
          const method = source.projectId ? 'antigravity/directory' : 'antigravity/sessions'
          const result = await callSidecar<{sessions?: ExternalSession[]}>(source, undefined, method)
          if (requireConnection() === source) {
            for (const raw of result.sessions ?? []) {
              if (!raw?.projectId) continue
              const session = scopedSession({socket:source.socket}, raw.projectId, raw)
              if (!session?.projectId) continue
              const sessions = visible.get(session.projectId) ?? []
              sessions.push(session)
              visible.set(session.projectId, sessions)
            }
          }
        } catch { /* Older or disconnected sidecars may only serve their own scope. */ }
      }
      const projects = projectId === undefined ? [...new Set([...knownProjects, ...visible.keys()])].sort() : [projectId]
      return Promise.all(projects.map(async projectId => {
        const matches = candidates(projectId)
        if (matches.length !== 1) return {
          projectId, availability:matches.length ? 'ambiguous' : 'unavailable',
          sessions:matches.length ? [] : visible.get(projectId) ?? [],
        }
        const connection = matches[0]
        const {cwd} = connection
        const discovered = !connection.projectId && visible.get(projectId)
        if (discovered) return {projectId, availability:'available', sessions:discovered}
        try {
          const sessions = await list(connection, projectId)
          return {projectId, cwd, availability:'available', sessions}
        } catch {
          return {projectId, cwd, availability:candidates(projectId).length > 1 ? 'ambiguous' : 'unavailable', sessions:[]}
        }
      }))
    },
    async sessions(projectId?: string): Promise<ExternalSession[]> {
      return list(requireConnection(projectId), projectId)
    },
    async session(sessionId: string, projectId?: string): Promise<ExternalSession | null> {
      return exact(requireConnection(projectId), sessionId, projectId)
    },
    async send(sessionId: string, messageId: string, text: string, sender = 'user', projectId?: string): Promise<void> {
      const connection = requireConnection(projectId)
      const session = await exact(connection, sessionId, projectId)
      if (!session) throw new WorkbenchError(409, 'Antigravity 未在对应原生项目中确认目标会话。')
      if (session.status !== 'idle') throw new WorkbenchError(409, 'Antigravity 原会话尚未空闲。')
      const receipt = await callSidecar<{ok?: boolean; sessionId?: string; projectId?: string; messageId?: string}>(
        connection, projectId, 'antigravity/send', {sessionId, messageId, text, sender},
      )
      if (!receipt?.ok || (receipt.sessionId !== undefined && receipt.sessionId !== sessionId) ||
        (receipt.projectId !== undefined && receipt.projectId !== session.projectId) ||
        (receipt.messageId !== undefined && receipt.messageId !== messageId)) {
        throw new WorkbenchError(502, 'Antigravity 未确认目标会话及消息编号，请检查原会话。')
      }
    },
    close() {
      failWaiting()
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      connections.clear()
      closed = true
      if (server.listening) server.close()
    },
  }
}
