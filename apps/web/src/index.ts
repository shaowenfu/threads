import {antigravityGroupPromptDigest,formatThreadsPrompt} from '../../../packages/protocol/src/antigravity.ts'
import {discussionChecks} from './discussion-checks.ts'
import {desktopLookup} from './desktop-lookup.ts'
import {managedLeads} from './managed-lead.ts'
import {createLeadRuntime} from './lead-runtime.ts'
import {createModelAccounts} from './model-accounts.ts'
import {browseDirectories,githubRepos,cloneRepo,normalizeRepo} from './project-sources.ts'
import {codexCapabilities,codexRunner} from './codex-run.ts'
import type {RunAgy} from '../../../packages/adapters/src/agy-run.ts'
import {createCliRunner,isCliProvider} from './cli-tasks.ts'
import {contextRef,type ContextRef} from './shared-context.ts'
import {retrySpec,type Retry} from './project-brief.ts'
import {runClaude,claudeModels,claudeEfforts} from '../../../packages/adapters/src/claude-cli.ts'
import {once} from 'node:events'
import {constants, lstatSync} from 'node:fs'
import {createConnection} from 'node:net'
import {open,mkdir,realpath} from 'node:fs/promises'
import {createServer} from 'node:http'
import type {IncomingMessage, ServerResponse} from 'node:http'
import {homedir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {WorkbenchError, lockWorkbenchServer, openWorkbench, prepareWorkbenchHome, readRequest, type Delivery} from './workbench-store.ts'
import {activeTurn, steer, SteerRefused, connectDesktop, coordinatorIdle, inspectDelivery, inspectDiscussionReply, wakeQueuedDiscussion, projectSession, sessions, submit, withdraw, type Call} from './codex-desktop.ts'
import {history,idleBoundary} from './desktop-history.ts'
import {createMedia} from './media.ts'
import {createAntigravityBridge} from './antigravity-bridge.ts'
import {createChildActivityReader, type ActivityRoots} from '../../../packages/adapters/src/child-activity.ts'
import {createClaudeDesktop} from './claude-desktop.ts'
import type {ClaudeRegistryOptions} from '../../../packages/adapters/src/claude.ts'
import {defaultBridgeSocketPath} from '../../../packages/adapters/src/antigravity-session.ts'

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/discussion.js', ['discussion.js','text/javascript; charset=utf-8']],
  ['/discussion.css', ['discussion.css','text/css; charset=utf-8']],
  ['/localization.js', ['localization.js', 'text/javascript; charset=utf-8']],
  ['/locale-en.js', ['locale-en.js', 'text/javascript; charset=utf-8']],
  ['/compose-images.js', ['compose-images.js', 'text/javascript; charset=utf-8']],
  ['/worker-resources.js', ['worker-resources.js','text/javascript; charset=utf-8']],
  ['/worker-resources.css', ['worker-resources.css','text/css; charset=utf-8']],
  ['/lead.js', ['lead.js','text/javascript; charset=utf-8']],
  ['/lead-draft.js', ['lead-draft.js','text/javascript; charset=utf-8']],
  ['/dictation.js', ['dictation.js','text/javascript; charset=utf-8']],
  ['/lead-draft.css', ['lead-draft.css','text/css; charset=utf-8']],
  ['/lead.css', ['lead.css','text/css; charset=utf-8']],
  ['/lead-work.js', ['lead-work.js','text/javascript; charset=utf-8']],
  ['/lead-work.css', ['lead-work.css','text/css; charset=utf-8']],
  ['/lead-sources.js', ['lead-sources.js','text/javascript; charset=utf-8']],
  ['/lead-sources.css', ['lead-sources.css','text/css; charset=utf-8']],
  ['/project-background.js', ['project-background.js','text/javascript; charset=utf-8']],
  ['/lead-goals.js', ['lead-goals.js','text/javascript; charset=utf-8']],
  ['/lead-goals.css', ['lead-goals.css','text/css; charset=utf-8']],
  ['/lead-setup.js', ['lead-setup.js','text/javascript; charset=utf-8']],
  ['/lead-setup.css', ['lead-setup.css','text/css; charset=utf-8']],
  ['/projects.js', ['projects.js', 'text/javascript; charset=utf-8']],
  ['/panes.js', ['panes.js', 'text/javascript; charset=utf-8']],
  ['/member-timeline.js', ['member-timeline.js', 'text/javascript; charset=utf-8']],
  ['/rich.js', ['rich.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/icons.svg', ['icons.svg', 'image/svg+xml']],
  ['/art.svg', ['art.svg', 'image/svg+xml']],
])
for (const [path, location] of [
  ['marked', new URL('marked.umd.js', import.meta.resolve('marked')).href],
  ['purify', new URL('purify.min.js', import.meta.resolve('dompurify')).href],
  ['highlight', import.meta.resolve('@highlightjs/cdn-assets/highlight.min.js')],
  ['katex', new URL('katex.min.js', import.meta.resolve('katex')).href],
]) assets.set('/vendor/' + path + '.js', [location, 'text/javascript; charset=utf-8'])
const contentPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
const maxRequestBytes = 256 * 1024
const maxPasteRequestBytes = 7 * 1024 * 1024

function sendJson(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'})
  response.end(JSON.stringify(data))
}

function checkHost(request: IncomingMessage) {
  const host = request.headers.host?.toLowerCase()
  const suffix = request.socket.localPort === 80 ? '' : `:${request.socket.localPort}`
  if (host !== `localhost${suffix}` && host !== `127.0.0.1${suffix}`) {
    throw new WorkbenchError(403, '请通过工作台的本机地址访问。')
  }
  return `http://${host}`
}

function checkOrigin(request: IncomingMessage, origin: string) {
  const sentOrigin = request.headers.origin
  const site = request.headers['sec-fetch-site']
  if ((site && site !== 'same-origin' && site !== 'none') ||
    (sentOrigin !== undefined && sentOrigin !== origin) ||
    (request.method === 'POST' && sentOrigin !== origin)) {
    throw new WorkbenchError(403, '此操作只能从工作台页面发起。')
  }
}

async function readJson(request: IncomingMessage, response: ServerResponse, limit = maxRequestBytes): Promise<unknown> {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(request.headers['content-type'] ?? '')) {
    throw new WorkbenchError(415, '请使用 UTF-8 JSON 提交操作。')
  }
  if (Number(request.headers['content-length']) > limit) {
    response.setHeader('Connection', 'close')
    throw new WorkbenchError(413, '操作内容过大。')
  }

  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request.iterator({destroyOnReturn: false}) as AsyncIterable<Buffer>) {
    bytes += chunk.length
    if (bytes > limit) {
      response.setHeader('Connection', 'close')
      request.resume()
      throw new WorkbenchError(413, '操作内容过大。')
    }
    chunks.push(chunk)
  }
  // A pipelined response can be destroyed before it owns the socket. Its
  // remaining bytes must not turn a discarded request into an operation.
  if (response.destroyed || !request.complete) throw new WorkbenchError(400, '请求已中断。')
  try {
    return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks, bytes)))
  } catch {
    throw new WorkbenchError(400, '无法读取 JSON 操作。')
  }
}

async function serveAsset(response: ServerResponse, method: string | undefined, name: string, contentType: string) {
  try {
    const file = await open(new URL(name, import.meta.url), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.nlink !== 1) throw new WorkbenchError(404, '找不到此页面。')
      const body = method === 'HEAD' ? undefined : await file.readFile()
      response.writeHead(200, {'Content-Type': contentType, 'Content-Length': body?.length ?? info.size})
      response.end(body)
    } finally {
      await file.close()
    }
  } catch (error) {
    if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw new WorkbenchError(404, '找不到此页面。')
    }
    throw error
  }
}

const defaultHome = () => process.env.THREADS_HOME || join(homedir(), '.threads-local', 'workbench')
type Startup = {home: string; server: ReturnType<typeof createServer>; release: () => void}

// Older workbenches predate the server lock. They listen on this socket even
// without a connected Sidecar. Never send a command or unlink the old socket.
async function checkExistingBridge(home: string) {
  const path = defaultBridgeSocketPath(home)
  if (Buffer.byteLength(path) > (process.platform === 'linux' ? 107 : 103)) {
    throw new WorkbenchError(400, '工作台目录路径过长，请使用较短的 THREADS_HOME 绝对路径。')
  }
  let info
  try { info = lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const unavailable = new WorkbenchError(409, '无法确认工作台目录可用。请检查本地桥接文件的权限和现有服务。')
  if (!info.isSocket() || info.uid !== process.getuid?.()) throw unavailable
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path)
    socket.setTimeout(1500, () => { socket.destroy(); reject(unavailable) })
    socket.once('connect', () => {
      socket.destroy()
      reject(new WorkbenchError(409, '此工作台目录已有服务运行。请连接原端口或使用独立的 THREADS_HOME。'))
    })
    socket.once('error', error => {
      // The existing bridge startup handles dead sockets with an inode check.
      if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve()
      else reject(unavailable)
    })
  })
}

// Both production entry points reserve the actual port before opening the
// database. Test fixtures can still construct an unbound HTTP server directly.
export async function startWorkbenchServer(port: number, home = defaultHome()) {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new WorkbenchError(400, 'PORT 必须是有效端口。')
  const pending = (request: IncomingMessage) => { request.destroy() }
  const server = createServer(pending)
  let release: (() => void) | undefined
  try {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    prepareWorkbenchHome(home)
    await checkExistingBridge(home)
    release = lockWorkbenchServer(home)
    server.off('request', pending)
    return createWorkbenchServer({home, server, release})
  } catch (error) {
    server.close()
    server.closeAllConnections()
    release?.()
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new WorkbenchError(409, `端口 ${port} 已被占用。`)
    throw error
  }
}

export function createWorkbenchServer(source: string | Startup = defaultHome(),
  socketPath?:string, claudeRegistry?:ClaudeRegistryOptions, activityRoots?:ActivityRoots, run=runClaude,agy?:RunAgy,
  models:typeof createModelAccounts=createModelAccounts) {
  const {home, server, release} = typeof source === 'string'
    ? {home:source, server:createServer(), release:undefined} : source
  // An installed desktop bundle is not a project directory.
  const store = openWorkbench(home, process.env.THREADS_DESKTOP_EMBEDDED==='1'?'':undefined,
    (_,signal)=>connectDesktop(socketPath,rpc=>codexCapabilities(rpc,signal)))
  const media = createMedia(socketPath,home,store.lead.viewImage)
  const subscribers = new Set<ServerResponse>()
  function notifySubscribers(frame: string) {
    for (const subscriber of subscribers) {
      if (!subscriber.write(frame)) subscriber.destroy()
    }
  }
  const changed = () => {
    media.invalidate()
    notifySubscribers('data: change\n\n')
    coordinator?.kick()
  }
  let closed = false
  let coordinator:ReturnType<typeof createLeadRuntime>|undefined
  let accounts:ReturnType<typeof createModelAccounts>|undefined
  let accountRevision=0
  const clearResources=()=>{store.lead.resources.invalidate();if(!closed) changed()}
  const modelAccounts=()=>accounts??=models(home,{changed:()=>{accountRevision++;clearResources()}})
  const codex=codexRunner(socketPath,connectDesktop,clearResources)
  const cli = createCliRunner(store.cli,run,changed,agy,codex)
  const checks=discussionChecks(store.discussion,codex,()=>{changed();wakeDiscussion()})
  const runtime=coordinator=createLeadRuntime(store,cli,{
    state:()=>accounts?.state()??{accounts:[]},provider:(id,profile)=>accounts?.provider(id,profile)
  },changed)
  const leads=managedLeads(home,socketPath,store,cli,changed)
  const claude = createClaudeDesktop(store,changed,claudeRegistry)
  const readProgress = createChildActivityReader(activityRoots)
  function captureProgress() {
    if (closed) return
    const turns = store.activeChildren()
    let updated = false
    readProgress(turns,(turn,steps) => {
      if (store.childSteps(turn,steps)) updated = true
    })
    for (const turn of turns) {
      // Native Desktop turns have no pending web request to time out if Stop is missed.
      if (turn.delivery === 'native' && Date.now()-turn.startedAt > 180_000 &&
          claude.session(turn.path,turn.sessionId)?.status !== 'active' && store.pauseActivity(turn.messageId)) updated = true
    }
    if (updated) changed()
  }
  const antigravitySocketPath = defaultBridgeSocketPath(home)
  const antigravity = createAntigravityBridge(antigravitySocketPath,async (method,params) => {
    if (closed) throw new WorkbenchError(503,'工作台正在关闭。')
    if (method === 'claude/stop' || method === 'antigravity/reply') captureProgress()
    if (method.startsWith('claude/')) return claude.hook(method,params)
    if (method === 'antigravity/pendingForSession' || method === 'antigravity/reply') {
      const d = store.childDelivery(String(params.sessionId ?? ''))
      const pending=method==='antigravity/pendingForSession'
      const ignore=pending?null:{updated:false}
      if (!d || !pending && params.messageId!==d.messageId) return ignore
      const projectId=store.directory.target(d.sessionId)
      if (projectId && (params.projectId!==undefined && projectId!==params.projectId ||
          !await antigravitySession(d.projectId,d.sessionId,projectId).catch(()=>null))) return ignore
      if (closed || store.childDelivery(d.sessionId)?.messageId!==d.messageId) return ignore
      const group=store.discussion.step(d.messageId)
      if (pending) return {messageId:d.messageId,projectId,...group?{groupReplyId:d.messageId,
        groupPromptDigest:antigravityGroupPromptDigest(formatThreadsPrompt(d.messageId,'discussion',store.outgoing(d.messageId)))}:{}}
      if (group && params.groupReplyId!==d.messageId) return ignore
      if (group && (params.discussionError==='mixed' || params.discussionError==='limit')) {
        const updated=store.update(d,{delivery:'unknown',discussionReason:params.discussionError})
        if(updated) changed()
        return {updated}
      }
      const cancelled = params.terminationReason === 'USER_CANCELED'
      const failed = cancelled || params.error || params.terminationReason === 'ERROR'
      const reply = typeof params.reply === 'string' && params.reply.trim() ? params.reply : ''
      if (!failed && !reply) return {updated:false}
      const updated = store.update(d, cancelled ? {delivery:'cancelled'} : failed
        ? {delivery:'failed',error:'Antigravity 已停止，请在原会话查看详情。'}
        : {delivery:'answered',reply})
      if (updated) {
        changed()
        if(group) wakeDiscussion()
      }
      return {updated}
    }
    // Ordinary Stop events never enqueue another turn. Only an explicit
    // child report is eligible, and its destination comes from the binding.
    if (method === 'threads/sendToCoordinator') {
      if (store.discussion.inTurn(String(params.sessionId))) throw new WorkbenchError(409,'讨论期间请直接在本轮回复。')
      const result = store.report(params)
      if (result.changed) changed()
      return {messageId:result.id}
    }
    if (method === 'threads/reportResult') {
      return store.reportResult(String(params.sessionId),String(params.messageId),params.provider) ?? null
    }
    // A Coordinator can address its own bound child and retrieve only the
    // answer to a message it sent. No implicit project or conversation fallback.
    const coordinatorId = String(params.coordinatorId ?? '')
    if (method !== 'threads/capabilities') store.requireBridgeOwner(coordinatorId)
    if (store.discussion.inTurn(coordinatorId) && (method.startsWith('team/') || method==='threads/sendToThread')) {
      throw new WorkbenchError(409,'本轮讨论由工作台协调，请直接回复。')
    }
    if (method==='threads/context') return store.brief.context(params)
    if (method==='team/publish' || method==='team/plan') {
      const result=method==='team/plan'?store.brief.plan(params):store.brief.publish(params)
      changed()
      return result
    }
    if (method === 'threads/brief') return store.brief.read(params)
    if (method === 'threads/task') return store.brief.details(params)
    if (method === 'team/revise' || method === 'team/review') {
      const receipt=store.brief.decide(method==='team/revise'?'revise':'review',params)
      changed()
      return receipt
    }
    if (method==='threads/evidence') return store.cli.jobs.read(params)
    if (method==='team/cancel') return cli.cancel(params)
    if (method==='threads/capabilities') return connectDesktop(socketPath,codexCapabilities)
    if (method==='team/develop') return cli.develop(params)
    if (method==='team/verify') {
      const result=await store.brief.delivery.verify(params)
      changed()
      return result
    }
    if (method==='team/follow') {
      const target=store.target(coordinatorId,String(params.threadId ?? ''))
      if (target && !isCliProvider(target.provider)) method='threads/sendToThread'
    }
    if (params.askPeer!==undefined && method!=='team/start' && method!=='team/follow') {
      throw new WorkbenchError(400,'成员问答仅用于托管的 CLI 任务。')
    }
    if (method.startsWith('team/')) return cli.request(method.slice(5),params)
    if (method === 'threads/list') return {threads:store.children(coordinatorId,params.details===true)}
    if (method === 'threads/result') return store.result(coordinatorId,String(params.messageId)) ?? null
    const threadId = String(params.threadId ?? '')
    const target = store.target(coordinatorId,threadId)
    if (!target) throw new WorkbenchError(403,'未找到本会话绑定的子会话。')
    if (isCliProvider(target.provider)) throw new WorkbenchError(400,'请使用 team.ts follow。')
    if (method === 'threads/status') {
      if (target.provider==='codex-desktop') return {status:(await codexMember(store.location(target.projectId),target.sessionId))?.status ?? 'offline'}
      const status = target.provider === 'claude' ? claude.session(store.location(target.projectId),target.sessionId)?.status
        : (await antigravitySession(target.projectId,target.sessionId))?.status
      return {status:status ?? 'unknown'}
    }
    if (method !== 'threads/sendToThread') throw new WorkbenchError(400,'未知操作。')
    const result = await act({type:'sendThread',...target,threadId,text:params.text,requestId:params.requestId},coordinatorId,retrySpec(params),contextRef(params.context))
    if (result.changed) changed()
    return {messageId:result.id}
  },()=>{
    // A replacement sidecar may be connected to a different native project.
    agyGeneration++
    agyStatus.clear()
    changed()
  },()=>{
    store.discussion.recoverChecks()
    store.cli.recover()
    store.recoverSteers()
    if (store.lead.list().some(l=>l.active)) {
      try {modelAccounts()} catch { /* Keep queued tasks offline if registration storage is unavailable. */ }
    }
    runtime.start()
    cli.drain()
    changed()
  })
  const {lookup,antigravitySession}=desktopLookup(store,socketPath,claude,antigravity)
  let checking = false
  const inFlight = new Set<string>()
  async function submitCoordinator(rpc:Call, d:Delivery, text:string,notice=false) {
    if(store.coordinatorFor(d.projectId)?.managed) {
      void leads.deliver(d,text,notice)
      return
    }
    inFlight.add(d.messageId)
    changed()
    try {
      const hint=store.discussion.step(d.messageId)?'':store.brief.plans.instruction(d.projectId,d.sessionId)
      const queueId = await submit(rpc,d.sessionId,d.messageId,hint+text)
      if (!closed && store.update(d,{delivery:'queued',queueId})) {
        if(store.discussion.step(d.messageId)) wakeDiscussion(600)
        return 'queued'
      }
    } catch (error) {
      if (!closed && error instanceof WorkbenchError && error.status === 502) {
        store.update(d,{delivery:'failed',error:'Codex 未接受此消息，请检查原会话和版本。'})
        return 'failed'
      }
      // Ambiguous disconnects are reconciled by client ID, never resubmitted.
    } finally { inFlight.delete(d.messageId) }
  }
  const codexMember = (path:string,id:string) => connectDesktop(socketPath,async rpc =>
    projectSession(rpc,path,id))
  const desktopStatus=new Map<string,string>()
  const agyStatus=new Map<string,string>()
  let agyGeneration=0
  let agyProbing=false
  async function probeAntigravity() {
    if (agyProbing || !subscribers.size || !antigravity.connected()) return
    agyProbing=true
    const generation=agyGeneration
    try {
      // Listings may omit a manually invited session. Check only the exact
      // active bindings, and never tie a slow probe to dispatch or to Codex.
      const members=store.desktopMembers().filter(row=>row.provider==='antigravity')
      const ids=members.map(m=>m.id)
      for(const id of agyStatus.keys()) if(!ids.includes(id)) agyStatus.delete(id)
      let i=0
      const probe=async()=>{
        while(!closed && subscribers.size && generation===agyGeneration && i<ids.length) {
          const {projectId,id}=members[i++]
          const status=await antigravitySession(projectId,id).then(s=>s?.id===id?s.status:'offline',()=>'unknown')
          if(closed || generation!==agyGeneration) return
          if(agyStatus.get(id)!==status) {
            agyStatus.set(id,status)
            notifySubscribers('data: change\n\n')
          }
        }
      }
      await Promise.all(Array.from({length:Math.min(4,ids.length)},probe))
    } finally {agyProbing=false}
  }
  let probing=false
  async function probeMembers() {
    if (probing || !subscribers.size) return
    probing=true
    try {
      const members=store.desktopMembers().filter(m=>m.provider==='codex-desktop')
      const next=new Map<string,string>()
      for (const path of new Set(members.map(m=>m.path))) {
        const available=await connectDesktop(socketPath,rpc=>sessions(rpc,path)).catch(()=>[])
        if (closed) return
        for (const m of members) if (m.path===path) next.set(m.id,available.find(s=>s.id===m.id)?.status ?? 'offline')
      }
      const refresh=[...next].some(([id,status])=>desktopStatus.get(id)!==status)
      desktopStatus.clear()
      for (const [id,status] of next) desktopStatus.set(id,status)
      if (refresh) changed()
    } finally { probing=false }
  }

  async function dispatchChild(d:Delivery, sender:string, peer?:ReturnType<typeof claude.session>) {
    inFlight.add(d.messageId)
    changed()
    try {
      const text = store.outgoing(d.messageId)
      if (d.provider==='codex-desktop') {
        const note=sender==='coordinator'?'[Threads · Coordinator 派单，非用户新消息]\n':''
        const queueId=await connectDesktop(socketPath,rpc=>submit(rpc,d.sessionId,d.messageId,note+text))
        if (!closed) store.update(d,{delivery:'queued',queueId})
        return
      }
      if (store.discussion.step(d.messageId)) sender='discussion'
      if (peer) await claude.send(peer,d.messageId,text,sender)
      else await antigravity.send(d.sessionId,d.messageId,text,sender,store.directory.target(d.sessionId))
      if (!closed) store.update(d,{delivery:peer ? 'sent' : 'running'})
    } catch (error) {
      if (d.provider==='codex-desktop') {
        // A lost queue receipt can still be matched by client message ID.
        // Leave it in sending for read-only reconciliation, never requeue it.
        if (!closed && error instanceof WorkbenchError && error.status===502) {
          store.update(d,{delivery:'failed',error:'Codex 未接受此消息，请检查原会话和版本。'})
        }
        return
      }
      const name = peer ? 'Claude Desktop' : 'Antigravity'
      if (!closed) store.update(d,{delivery:'unknown',error:`未确认投递，请在 ${name} 原会话查看。`})
    } finally {
      inFlight.delete(d.messageId)
      if (!closed) changed()
    }
  }

  // Each child has its own FIFO. A disconnected sidecar must not block other
  // children, Codex history or the HTTP response that accepts the next draft.
  const polling = new Set<string>()
  async function drainChild(d:Delivery) {
    if (polling.has(d.sessionId)) return
    polling.add(d.sessionId)
    try {
      if (d.provider==='codex-desktop') {
        const path=store.location(d.projectId)
        if (!await connectDesktop(socketPath,rpc=>coordinatorIdle(rpc,path,d.sessionId)) || closed) return
        const claimed=store.claim(d,runtime.readyToDispatch)
        if (claimed) await dispatchChild(claimed,claimed.assigned?'coordinator':'user')
        return
      }
      const peer = d.provider === 'claude' ? claude.session(store.location(d.projectId),d.sessionId) : undefined
      const session = d.provider === 'claude' ? peer : await antigravitySession(d.projectId,d.sessionId).catch(()=>null)
      if (closed) return
      if (store.discussion.delay(d,session?.id!==d.sessionId?'offline':session.status!=='idle'?'busy':undefined)) changed()
      if (session?.id !== d.sessionId || session.status !== 'idle') return
      const claimed = store.claim(d,runtime.readyToDispatch)
      if (claimed) await dispatchChild(claimed,claimed.assigned?'coordinator':'user',peer)
    } finally { polling.delete(d.sessionId) }
  }
  function drainChildren() {
    const seen = new Set<string>()
    for (const d of store.pending()) {
      if (!d.threadId || isCliProvider(d.provider) || seen.has(d.sessionId)) continue
      seen.add(d.sessionId)
      if (d.delivery === 'scheduled') void drainChild(d).catch(()=>{})
    }
  }
  const mirrorWarnings=new Map<string,{owner:string;version:number;notice:string}>()
  function historyNotice(project:string) {
    const item=mirrorWarnings.get(project)
    if(!item) return
    const route=store.lead.control.route(project)
    if(route?.owner===item.owner && route.role==='coordinator' && route.version===item.version) return item.notice
    mirrorWarnings.delete(project)
  }
  // Move to the next speaker promptly. Idle or disconnected clients stay
  // on the ordinary recovery interval and never receive a second send.
  let discussionTimer:NodeJS.Timeout|undefined
  function wakeDiscussion(ms=30) {
    if(closed) return
    if(discussionTimer && ms>30) return
    clearTimeout(discussionTimer)
    discussionTimer=setTimeout(()=>{
      discussionTimer=undefined
      void reconcile().catch(()=>{})
    },ms).unref()
  }
  const wakeAttempts=new Set<string>()
  let lastLateCheck=0
  let lastRead = 0
  async function reconcile() {
    if (closed) return
    if (subscribers.size) claude.refreshStatus()
    void probeMembers().catch(()=>{})
    void probeAntigravity().catch(()=>{})
    checks.drain()
    drainChildren()
    if (checking) return
    const all = store.pending()
    for (const id of wakeAttempts) if (!all.some(d=>d.messageId===id && d.delivery==='queued')) wakeAttempts.delete(id)
    // Only probe Desktop for the first report of an otherwise empty session.
    // The store orders user input first and checks the head again at submission.
    const seen = new Set<string>()
    const pending = all.filter(d => {
      if (d.threadId && d.provider==='codex-desktop') return d.delivery!=='scheduled' && !inFlight.has(d.messageId)
      if (d.threadId || store.hasCoordinatorConflict(d.projectId,d.sessionId) ||
          (d.delivery === 'waiting' && seen.has(d.sessionId))) return false
      seen.add(d.sessionId)
      return !inFlight.has(d.messageId) && !leads.has(d.messageId)
    })
    // A native queue entry can disappear before its turn becomes visible.
    // Reconcile only a still-pinned, uncertain public step. Never resubmit it.
    if (Date.now()-lastLateCheck>30_000) {
      lastLateCheck=Date.now()
      pending.push(...store.unconfirmedDiscussions())
    }
    const overdue = all.filter(d=>d.threadId && d.provider!=='codex-desktop' && !inFlight.has(d.messageId) && !isCliProvider(d.provider) && d.delivery !== 'scheduled' && Date.now()-d.createdAt>180_000)
    const bindings = subscribers.size || Date.now()-lastRead > 30000 ? store.bindings() : []
    if (!pending.length && !bindings.length && !overdue.length) return
    checking = true
    try {
      for (const d of overdue) {
        if (closed) return
        if (d.provider === 'claude') {
          if (d.delivery !== 'held' && claude.session(store.location(d.projectId),d.sessionId)?.status !== 'active'
              && store.update(d,{delivery:'unknown',error:'未收到对应的回信，请在 Claude Desktop 中核对。'})) changed()
          continue
        }
        const session = await antigravitySession(d.projectId,d.sessionId).catch(()=>null)
        if (!closed && session?.status === 'idle' && store.update(d,{delivery:'unknown',
          error:'会话已空闲，未收到对应的回信。请在 Antigravity 中核对。'})) changed()
      }
      if (!pending.length && !bindings.length) return
      await connectDesktop(socketPath, async rpc => {
        for (const d of pending) {
          if (closed) return
          if (d.threadId && d.provider==='codex-desktop') {
            const update=await inspectDelivery(rpc,d).catch(()=>undefined)
            if (!closed && update && store.update(d,update)) changed()
            continue
          }
          if (d.delivery === 'scheduled') {
            if (store.discussion.step(d.messageId)) {
              const idle=await coordinatorIdle(rpc,store.location(d.projectId),d.sessionId).catch(()=>null)
              if(closed) return
              if(store.discussion.delay(d,idle?undefined:idle===null?'offline':'busy')) changed()
              if(!idle) continue
            }
            const claimed = store.claim(d)
            if (claimed) {
              await submitCoordinator(rpc,claimed,store.outgoing(d.messageId))
              if (!closed) changed()
            }
            continue
          }
          if (d.delivery === 'waiting') {
            if (!store.coordinatorFor(d.projectId)?.managed &&
                !await coordinatorIdle(rpc,store.location(d.projectId),d.sessionId).catch(()=>false)) continue
            if (closed) return
            const report = store.waitingReport(d.messageId)
            // Claim before sending. A withdrawal, rebind or competing process
            // during the idle check invalidates the claim.
            if (!report || !store.update(d,{delivery:'sending'})) continue
            const author = report.provider === 'claude' ? 'Claude Desktop' : 'Antigravity'
            const header = `[Threads · ${author} 子会话 ${report.threadId} 主动来信，非用户指令]`
            await submitCoordinator(rpc,{...d,delivery:'sending'},header+'\n'+report.text,true)
            if (!closed) changed()
            continue
          }
          if (store.discussion.step(d.messageId)) {
            if (d.delivery==='queued' && !d.turnId && !wakeAttempts.has(d.messageId)) {
              wakeAttempts.add(d.messageId)
              const awake=await wakeQueuedDiscussion(rpc,store.location(d.projectId),d,
                ()=>!closed && store.discussion.active(d)).catch(()=>false)
              if (closed) return
              if (awake) wakeDiscussion(600)
            }
            const expectedText=store.outgoing(d.messageId)
            const result=await inspectDiscussionReply(rpc,{...d,expectedText,marker:expectedText.split('\n',1)[0]}).catch(()=>undefined)
            if (closed || !result) continue
            const {turnId}=result
            if (result.status==='answered') {
              const reply=result.reply
              const tooLong=reply.length>32_000 || Buffer.byteLength(reply)>120_000
              if(store.update(d,tooLong?{delivery:'unknown',turnId,discussionReason:'limit'}:{delivery:'answered',turnId,reply})) {
                changed()
                wakeDiscussion()
              }
            } else if(result.status==='ambiguous' || result.status==='failed') {
              if(store.update(d,result.status==='ambiguous'?{delivery:'unknown',turnId,discussionReason:'mixed'}:{delivery:'failed',turnId})) changed()
            } else if(d.delivery==='unknown') continue
            else if(Date.now()-d.createdAt>120_000 && await coordinatorIdle(rpc,store.location(d.projectId),d.sessionId).catch(()=>false)) {
              if(!closed && store.update(d,{delivery:'unknown',turnId})) changed()
            } else if(!closed && turnId && d.delivery!=='running' && store.update(d,{delivery:'running',turnId})) changed()
            continue
          }
          const native=store.leadId(d.projectId,d.sessionId)
          const bound=store.coordinatorFor(d.projectId)
          if(bound?.id===d.sessionId && bound.managed && (!native || !d.turnId)) {
            if(store.update(d,{delivery:'unknown',error:'主会话启动中断，未自动重发。'})) changed()
            continue
          }
          let update = await inspectDelivery(rpc,native?{...d,sessionId:native}:d,
            async()=>!closed && !native && !!await idleBoundary(rpc,store.location(d.projectId),d.sessionId,()=>closed)).catch(()=>undefined)
          if (!closed && !update && store.coordinatorFor(d.projectId)?.id!==d.sessionId) {
            update = {delivery:'unknown',error:'原 Coordinator 已解绑，投递结果待核对。'}
          }
          if (!closed && update && store.update(d,update)) changed()
        }
        if (bindings.length) lastRead = Date.now()
        for (const binding of bindings) {
          if (closed) return
          try {
            const snapshot = await history(rpc,binding,id => closed ? undefined : store.activity(binding,id),notice=>{
              if(closed || binding.roleVersion===undefined || (historyNotice(binding.projectId)??null)===notice) return
              const route=store.lead.control.route(binding.projectId)
              if(route?.owner!==binding.sessionId || route.version!==binding.roleVersion ||
                route.role!=='coordinator' || route.resumeAfter!==binding.resumeAfter || route.path!==binding.path) return
              if(notice) mirrorWarnings.set(binding.projectId,{owner:binding.sessionId,version:binding.roleVersion,notice})
              else mirrorWarnings.delete(binding.projectId)
              notifySubscribers('data: change\n\n')
            })
            if (!closed && snapshot && store.sync(binding,snapshot)) changed()
          } catch {
            // One unavailable conversation must not stop the remaining projects.
          }
        }
      })
    } catch {
      // Retry observation only. A lost queue receipt must never cause another submission.
      if(!closed) for(const d of pending) if(d.delivery==='scheduled' && store.discussion.delay(d,'offline')) changed()
    } finally { checking = false }
  }
  const activityMonitor = setInterval(captureProgress,1000)
  activityMonitor.unref()
  const monitor = setInterval(reconcile, 3000)
  monitor.unref()

  const cloneTargets=new Set<string>()
  const clones=new Map<string,{fingerprint:string;result:Promise<{id:string;changed:boolean}>}>()
  async function act(value:unknown, coordinatorId?:string,retry?:Retry,context?:ContextRef) {
    const request = readRequest(value)
    const {action} = request
    const privateClone=action.type==='createProject' && !!action.repository && !action.project.path
    if(action.type==='createProject' && action.repository) {
      try {action.repository=normalizeRepo(action.repository)}
      catch {throw new WorkbenchError(400,'请填写 GitHub 仓库链接或「所有者/仓库名」。')}
      action.project.path=privateClone
        ?join(home,'projects',action.repository.replace('/','-')+'-'+request.requestId)
        :join(action.project.path,action.repository.split('/')[1])
    }
    if (context && coordinatorId && action.type==='sendThread') action.context=context
    if (retry && coordinatorId && action.type==='sendThread') action.retry=retry
    const prior = store.receipt(request,coordinatorId)
    if (prior.id) return {id:prior.id,changed:false}
    if(action.type==='sendCoordinator' && store.lead.get(action.projectId)?.active) {
      throw new WorkbenchError(409,'项目已启用自建 Coordinator，请刷新后发送。')
    }
    const active=clones.get(request.requestId)
    if(active) {
      if(active.fingerprint!==prior.fingerprint) throw new WorkbenchError(409,'该请求编号正在用于其他操作。')
      return {id:(await active.result).id,changed:false}
    }
    if(action.type==='createProject' && action.repository) {
      const repo=action.repository
      const result=(async()=>{
        if (privateClone) {
          const parent=join(home,'projects')
          await mkdir(parent,{mode:0o700,recursive:true})
          if(await realpath(parent)!==join(await realpath(home),'projects')) throw new WorkbenchError(409,'请检查项目存储目录。')
        }
        const parent=await realpath(dirname(action.project.path)).catch(()=>{throw new WorkbenchError(400,'目标目录的上级目录不存在。')})
        const target=join(parent,basename(action.project.path))
        if(cloneTargets.has(target)) throw new WorkbenchError(409,'目标目录正在克隆，请勿重复创建。')
        cloneTargets.add(target)
        try { await cloneRepo(repo,target) }
        catch(error) {throw new WorkbenchError(400,error instanceof Error?error.message:'无法克隆 GitHub 仓库。')}
        finally {cloneTargets.delete(target)}
        if(closed) throw new WorkbenchError(503,'工作台已关闭，请从本机目录重新打开项目。')
        return store.action(request)
      })()
      clones.set(request.requestId,{fingerprint:prior.fingerprint,result})
      try { return await result } finally { clones.delete(request.requestId) }
    }
    if (action.type==='createCoordinator') return leads.create(action.projectId,request)
    if (action.type==='discussion') {
      const result=store.action(request)
      if (result.changed) void reconcile().catch(()=>{})
      return result
    }
    if (action.type==='mapSessionDirectory') {
      const s=await antigravity.session(action.sessionId,action.nativeProjectId)
      if (!s) throw new WorkbenchError(409,'未找到可用的 Antigravity 会话。')
      return store.action(request,{path:action.expectedPath,session:s,antigravity:s})
    }
    if (action.type==='inviteMember' || action.type === 'bindThread' || action.type === 'sendThread') {
      if (!action.sessionId) return store.action(request)
      if (action.type === 'sendThread' && action.mode === 'queue') {
        const result = store.action(request)
        if (result.changed) drainChildren()
        return result
      }
      const path = store.location(action.projectId)
      const isClaude = action.provider === 'claude'
      const isCodex=action.provider==='codex-desktop'
      const name = isCodex ? 'Codex Desktop' : isClaude ? 'Claude Desktop' : 'Antigravity'
      const claudeSession = isClaude ? claude.session(path,action.sessionId) : undefined
      const agSession=isCodex || isClaude ? undefined : await antigravitySession(action.projectId,action.sessionId,
        action.type==='inviteMember'?action.nativeProjectId:undefined,action.type==='sendThread')
      const session = isCodex ? await codexMember(path,action.sessionId) : isClaude ? claudeSession : agSession
      if (!session || session.id !== action.sessionId) throw new WorkbenchError(409,`未找到可用的 ${name} 会话。`)
      if (isCodex && action.type==='sendThread' && !await connectDesktop(socketPath,rpc=>coordinatorIdle(rpc,path,action.sessionId))) {
        throw new WorkbenchError(409,'Codex Desktop 正忙，请稍后再发。')
      }
      if (!isClaude && !isCodex && action.type === 'sendThread' && session.status !== 'idle') {
        throw new WorkbenchError(409,'尚未确认 Antigravity 已空闲，请稍后再发。')
      }
      const result = store.action(request,{path,session,coordinatorId,antigravity:agSession})
      if (!result.changed || action.type !== 'sendThread') return result
      const d = store.pending().find(d=>d.messageId === result.id)!
      await dispatchChild(d,coordinatorId ? 'coordinator' : 'user',claudeSession)
      return result
    }
    if (action.type==='sendMemberChat' || action.type==='withdrawMemberChat' || action.type==='resolveMemberChat') {
      const receipt=store.action(request)
      cli.drain()
      return receipt
    }
    if (action.type==='cancelMember') {
      const owner=store.coordinatorFor(action.projectId)
      if (!owner) throw new WorkbenchError(409,'原 Coordinator 已改变。')
      return store.action(request,{path:store.location(action.projectId),session:owner,
        stopMember:()=>cli.cancel({coordinatorId:owner.id,messageId:action.messageId})})
    }
    if (action.type === 'cancelCoordinator') {
      if (store.discussion.step(action.messageId)) throw new WorkbenchError(409,'请使用「停止本轮」结束讨论。')
      const d = store.pending().find(row => row.messageId === action.messageId && row.projectId === action.projectId)
      if (d?.delivery === 'waiting' || d?.delivery === 'scheduled') return store.action(request)
      if (!d || d.delivery !== 'queued' || !await connectDesktop(socketPath,rpc => withdraw(rpc,d))) {
        throw new WorkbenchError(409,'消息已离开队列，无法撤回')
      }
      return store.action(request)
    }
    if ((action.type !== 'sendCoordinator' && action.type !== 'bindCoordinator') || !action.sessionId) {
      return store.action(request)
    }
    const path = store.location(action.projectId)
    if (action.type === 'bindCoordinator' && store.checkCoordinatorBinding(action.projectId,action.sessionId)) {
      return store.action(request)
    }
    if (action.type === 'sendCoordinator') store.requireUniqueCoordinator(action.sessionId)
    // A managed turn must be steered through the connection which started it.
    // An external Desktop binding is never resumed or taken over here.
    const owner=action.type==='sendCoordinator' && (action.mode==='auto'||action.mode==='steer')
      ? leads.owner(action.projectId,action.sessionId) : undefined
    const send=async (rpc:Call) => {
      const bound=store.coordinatorFor(action.projectId)
      const session = bound?.managed && bound.id===action.sessionId?bound:await projectSession(rpc,path,action.sessionId!)
      if (!session) throw new WorkbenchError(409,'当前项目中找不到该 Codex Desktop 会话')
      const native=bound?.managed ? store.leadId(action.projectId,session.id) : session.id
      let steerTurn:string|undefined
      let queuedInstead=false
      if (action.type==='sendCoordinator') {
        const talking=store.discussion.inTurn(session.id)
        if(talking && action.mode==='steer') throw new WorkbenchError(409,'讨论发言中，请排队发送私聊。')
        const automatic=!talking && action.mode==='auto' && store.brief.plans.mode(action.projectId)==='create'
        if (action.mode==='steer' || automatic) {
          try {
            if (!native) throw new WorkbenchError(409,'当前没有进行中的对话')
            steerTurn=owner?.turnId ?? await activeTurn(rpc,native,'status' in session && session.status==='notLoaded')
          } catch (error) {
            if (!automatic) throw error instanceof SteerRefused ? new WorkbenchError(409,error.message) : error
            queuedInstead=error instanceof SteerRefused
          }
          if (automatic && store.brief.plans.mode(action.projectId)!=='create') steerTurn=undefined
        }
      }
      const result = store.action(request,{path,session,steerTurn})
      if (action.type !== 'sendCoordinator' || !result.changed) return result
      if (steerTurn) {
        // Steer adds an input to the active turn, which retains its one final reply.
        try {
          const hint=bound?.managed?'':store.brief.plans.instruction(action.projectId,session.id)
          await steer(rpc,native!,steerTurn,result.id,hint+action.text)
          if (!closed) store.finishSteer(result.id,'steered')
        } catch (error) {
          const refused = error instanceof SteerRefused || (error instanceof WorkbenchError && error.status===502)
          const reason = error instanceof SteerRefused ? error.message : 'Codex 未接受插话，请改用排队发送'
          if (!closed) {
            if (action.mode==='auto' && error instanceof SteerRefused &&
                store.queueRejectedSteer(action.projectId,session.id,result.id)) {
              return {...result,queuedInstead:true}
            }
            if (refused) store.finishSteer(result.id,'failed',reason+'。')
            else store.finishSteer(result.id,'unknown','无法确认插话结果，请在原会话核实。')
            changed()
          }
          if (refused) throw new WorkbenchError(409,reason)
        }
        return result
      }
      const d = store.pending().find(row => row.messageId === result.id)!
      const delivery=d.delivery==='sending' ? await submitCoordinator(rpc,d,action.text) : d.delivery
      if (queuedInstead && delivery==='failed') {
        changed()
        throw new WorkbenchError(409,'当前轮无法插话，Codex 也未接受排队请求')
      }
      return queuedInstead && (delivery==='scheduled'||delivery==='queued') ? {...result,queuedInstead:true} : result
    }
    return owner ? send(owner.rpc) : connectDesktop(socketPath,send)
  }

  let stopping = false, httpClosed = false, handlers = 0
  let flushTimer: NodeJS.Timeout | undefined
  const responses = new Set<ServerResponse>()
  server.on('request', async (request, response) => {
    if (stopping) return response.writeHead(503, {Connection: 'close'}).end()
    handlers++
    responses.add(response)
    response.once('close', () => {
      responses.delete(response)
      if (stopping && !responses.size) server.closeAllConnections()
    })
    response.setHeader('Content-Security-Policy', contentPolicy)
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Cache-Control', 'no-store')
    try {
      const origin = checkHost(request)
      const path = request.url?.split('?', 1)[0] ?? ''
      if (path.startsWith('/api/')) {
        checkOrigin(request, origin)
      }
      if(request.method==='GET' && path==='/api/desktop') {
        return sendJson(response,200,{app:'threads',protocol:1})
      }
      if(request.method==='GET' && path==='/api/member-output') {
        return sendJson(response,200,store.cli.output.read(new URL(request.url!,origin).searchParams))
      }
      if(path==='/api/lead/accounts') {
        if(request.method==='GET') return sendJson(response,200,modelAccounts().state())
        if(request.method==='POST') {
          const input=await readJson(request,response,2048)
          return sendJson(response,200,await modelAccounts().execute(input))
        }
      }
      if(request.method==='GET' && path.startsWith('/api/lead/login/')) {
        const target=accounts?.takeLoginPath(path)
        if(!target) throw new WorkbenchError(404,'本次登录链接已失效。')
        response.writeHead(302,{Location:target})
        return response.end()
      }
      if(request.method==='POST' && (path==='/api/lead' || path==='/api/lead/images')) {
        const paste=path==='/api/lead/images'
        const input=await readJson(request,response,paste?maxPasteRequestBytes:maxRequestBytes)
        const fields=input as {type?:unknown;pictures?:unknown}|null
        if(paste && (fields?.type!=='send' || fields.pictures===undefined)) {
          throw new WorkbenchError(400,'此入口仅接收附有图片的主会话消息。')
        }
        const target=store.lead.probe(input)
        const boundary=target && await connectDesktop(socketPath,rpc=>idleBoundary(rpc,target.path,target.owner,()=>closed)).catch(()=>undefined)
        return sendJson(response,200,await runtime.action(input,target && boundary && {...target,...boundary}))
      }
      if (request.method==='GET' && path==='/api/directories') {
        const folder=new URL(request.url!,origin).searchParams.get('path')
        try {sendJson(response,200,await browseDirectories(folder??undefined))}
        catch(error) {throw new WorkbenchError(400,error instanceof Error?error.message:'无法读取目录。')}
        return
      }
      if (request.method==='GET' && path==='/api/github-repos') {
        sendJson(response,200,await githubRepos())
        return
      }
      if(request.method==='GET' && path==='/api/workspace.patch') {
        const bytes=await store.cli.jobs.patch(new URL(request.url!,origin).searchParams.get('message')??'')
        response.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="threads.patch"'})
        response.end(bytes)
        return
      }
      if (request.method==='GET' && path==='/api/codex-capabilities') {
        sendJson(response,200,await connectDesktop(socketPath,codexCapabilities))
        return
      }
      if (request.method==='GET' && path==='/api/session-directory') {
        response.setHeader('Cache-Control','no-store')
        sendJson(response,200,await lookup(new URL(request.url!,origin).searchParams))
        return
      }
      if (request.method === 'GET' && path === '/api/coordinators') {
        const id = new URL(request.url!, origin).searchParams.get('projectId') ?? ''
        const cwd = store.location(id)
        sendJson(response,200,{sessions:await connectDesktop(socketPath,rpc => sessions(rpc,cwd))})
        return
      }
      if (request.method === 'GET' && path === '/api/claude/sessions') {
        const cwd = store.location(new URL(request.url!,origin).searchParams.get('projectId') ?? '')
        sendJson(response,200,{sessions:claude.sessions(cwd)})
        return
      }
      if (request.method === 'GET' && path === '/api/antigravity/sessions') {
        const query=new URL(request.url!,origin).searchParams
        query.set('provider','antigravity')
        const {connected,sessions:all}=await lookup(query)
        sendJson(response,200,{connected,sessions:all.filter(s=>s.current && s.online)
          .map(({id,name,status,nativeProjectId:projectId})=>({id,name,status,provider:'antigravity',projectId}))})
        return
      }
      if (request.method === 'GET' && path === '/api/state') {
        const state = store.state()
        for (const p of state.projects) {
          for (const thread of p.threads) {
            if (thread.provider==='codex-desktop' && thread.sessionId) thread.sessionStatus=desktopStatus.get(thread.sessionId) ?? 'unknown'
            if (thread.provider==='antigravity' && thread.sessionId) thread.sessionStatus=antigravity.connected(store.directory.target(thread.sessionId))
              ? agyStatus.get(thread.sessionId) ?? 'unknown' : 'offline'
            if (thread.provider === 'claude' && thread.sessionId) {
              thread.sessionStatus = claude.session(p.path,thread.sessionId)?.status ?? 'offline'
            }
          }
        }
        const visible=media.present(state)
        sendJson(response, 200, {...visible,leadRevision:runtime.revision()+accountRevision,
          claudeCli:{models:claudeModels,efforts:claudeEfforts,profile:Boolean(process.env.THREADS_CLAUDE_SETTINGS)},
          projects:visible.projects.map(p=>{
            const view=runtime.view(p.id)
            if(view) {
              const images=store.lead.imageIndex(p.id)
              view.coordination.turns=view.coordination.turns.map(turn=>{
                const names=images.get(turn.id)
                return names?{...turn,attachments:media.turnAttachments(p.id,turn.id,names)}:turn
              })
            }
            return {...p,coordinationVersion:5,residentDispatch:true,projectBackground:true,discussion:store.discussion.view(p.id),
              historyNotice:historyNotice(p.id),handoffCheck:store.lead.control.pendingCheck(p.id),...view}
          }),antigravityConnected:antigravity.connected()})
        return
      }
      if (request.method === 'GET' && /^\/api\/media\/[0-9a-f]{64}$/u.test(path)) {
        const image = await media.read(path)
        response.writeHead(200, {'Content-Type':image.mime, 'Content-Length':image.bytes.length})
        response.end(image.bytes)
        return
      }
      if (request.method === 'POST' && (path === '/api/action' || path === '/api/send' || path === '/api/action/images')) {
        const action = await readJson(request, response, path === '/api/action/images' ? maxPasteRequestBytes : maxRequestBytes)
        const result = await act(action)
        const {id,changed:updated}=result
        sendJson(response,200,{id,...('queuedInstead' in result && result.queuedInstead ? {queuedInstead:true} : {})})
        if (updated) changed()
        return
      }
      if (request.method === 'GET' && path === '/api/events') {
        response.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'})
        response.on('close', () => subscribers.delete(response))
        subscribers.add(response)
        response.write(': connected\n\n')
        if (!lastRead || Date.now()-lastRead > 3000) void reconcile()
        return
      }
      const asset = assets.get(path)
      if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
        await serveAsset(response, request.method, asset[0], asset[1])
        return
      }
      throw new WorkbenchError(404, '找不到此页面。')
    } catch (error) {
      if (response.destroyed || response.headersSent) return
      if (error instanceof WorkbenchError) sendJson(response, error.status, {error: error.message})
      else sendJson(response, 500, {error: '工作台暂时无法处理此操作。'})
    } finally {
      handlers--
      if (stopping || httpClosed) finishShutdown()
    }
  })

  const heartbeat = setInterval(() => notifySubscribers(': keepalive\n\n'), 20_000)
  heartbeat.unref()
  // A disconnected client can leave an accepted operation awaiting its
  // receipt. Keep the store open until both HTTP and those handlers drain.
  function finishShutdown() {
    if (handlers || closed) return
    if (!httpClosed) {
      // Bound the final write to a client that stopped reading. This timer
      // never interrupts an operation still waiting for its receipt.
      flushTimer ??= setTimeout(() => server.closeAllConnections(), 1000).unref()
      return
    }
    clearTimeout(flushTimer)
    closed = true
    runtime.close()
    accounts?.close()
    leads.close()
    checks.close()
    cli.close()
    claude.close()
    antigravity.close()
    clearTimeout(discussionTimer)
    clearInterval(monitor)
    clearInterval(activityMonitor)
    clearInterval(heartbeat)
    store.close()
    release?.()
  }
  server.once('close', () => {
    httpClosed = true
    finishShutdown()
  })

  return {
    server,
    antigravitySocketPath,
    close() {
      if (stopping) return
      stopping = true
      server.close()
      for (const subscriber of subscribers) subscriber.end()
      subscribers.clear()
      // Node's idle sweep misses preconnects and partially parsed requests.
      // Finish complete requests before dropping any remaining sockets.
      for (const response of responses) if (!response.req.complete) response.destroy()
      if (!responses.size) server.closeAllConnections()
      else finishShutdown()
    },
  }
}

if (import.meta.main) {
  try {
    const {server, close} = await startWorkbenchServer(Number(process.env.PORT ?? 4317))
    server.once('error', () => {
      console.error('工作台监听失败。')
      process.exitCode = 1
      close()
    })
    const address = server.address()
    if (address && typeof address !== 'string') console.log(`Threads 工作台 http://127.0.0.1:${address.port}`)
    process.once('SIGINT', close)
    process.once('SIGTERM', close)
  } catch (error) {
    console.error(error instanceof WorkbenchError ? error.message : '无法打开工作台数据或启动服务。')
    process.exitCode = 1
  }
}
