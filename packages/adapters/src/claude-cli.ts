import {claudeSessionBusy} from './claude.ts'
import {homedir} from 'node:os'
import {isAbsolute,join} from 'node:path'
import {existsSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {claudeGatewayInSandbox,nativeWorkspaceLaunch,reportedModel,tokenCount,WorkspaceIsolationFailure} from './native-workspace.ts'

export class ClaudeFailure extends Error {
  constructor(reason:'account'|'rejected'|'busy') {
    super(reason==='account' ? 'Claude 账号暂停使用，请在原客户端检查账号状态。' :
      reason==='busy' ? '原会话正在其他客户端中运行，已停止接管。' : 'Claude Code 明确返回错误，未收到有效答复。')
  }
}
export const claudeModels = ['haiku','sonnet','opus']
export const claudeEfforts = ['low','medium','high']
export type NativeUsage = {model?:string;input?:number;output?:number;cached?:number;reasoning?:number}
export type ClaudeRun = {
  sessionId:string; resume:boolean; model:string; effort:string; path:string; text:string
  execution?:'workspace'|'review'|'research'; onUsage?:(usage:NativeUsage)=>void
  onStopped?:()=>void
}
export type Progress = (kind:'agent'|'commentary'|'tool', text:string)=>void
export type RunClaude = (job:ClaudeRun, progress:Progress, signal:AbortSignal)=>Promise<string>

const researchTools = ['Read','Grep','Glob']
const workspaceTools = [...researchTools,'Edit','Write','Bash']

export function claudeWorkspacePolicy({home,profile}: {home:string;profile:string}) {
  const privatePaths = [profile,join(home,'.claude.json'),claudeGatewayInSandbox,'/proc']
  const absoluteRule = (tool: string, path: string) => `${tool}(/${path})`
  return {
    disableAllHooks:true, allowManagedHooksOnly:true, allowManagedPermissionRulesOnly:true,
    disableClaudeAiConnectors:true, autoMemoryEnabled:false,
    permissions:{
      blockReadsOutsideWorkingDirectories:true, blockWritesOutsideWorkingDirectories:true, disableBypassPermissionsMode:'disable',
      allow:['Edit(./**)','Bash(node --test)','Bash(node --test *)'],
      deny:[...privatePaths.flatMap(path=>[absoluteRule('Read',path),absoluteRule('Read',`${path}/**`)]),
        'Edit(./.git/**)', 'Edit(./.claude/**)', 'Edit(./.mcp.json)'],
    },
    sandbox:{
      enabled:true, failIfUnavailable:true, autoAllowBashIfSandboxed:true,
      allowUnsandboxedCommands:false, excludedCommands:[],
      filesystem:{denyRead:privatePaths, denyWrite:[...privatePaths,'.git','.claude','.mcp.json']},
      network:{strictAllowlist:true,allowManagedDomainsOnly:true,allowedDomains:[],allowUnixSockets:[],allowAllUnixSockets:false,allowLocalBinding:false},
    },
  }
}

export function claudeResearchPolicy(paths: {home:string;profile:string}) {
  const policy = claudeWorkspacePolicy(paths)
  const denyRead = policy.sandbox.filesystem.denyRead
  return {...policy,permissions:{...policy.permissions,allow:researchTools,
    deny:[...denyRead.flatMap(path=>researchTools.flatMap(tool=>[`${tool}(/${path})`,`${tool}(/${path}/**)`])),
      'Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'mcp__*']},
    sandbox:{...policy.sandbox,autoAllowBashIfSandboxed:false}}
}

export function claudeArgs(job:ClaudeRun, settingsFile?:string) {
  // A deployment may point at a trusted, user-selected gateway profile.
  // Never read the file into Threads or accept this path from a task.
  if (settingsFile && !isAbsolute(settingsFile)) throw Error('Expected an absolute Claude settings path')
  if (!claudeModels.includes(job.model) || !claudeEfforts.includes(job.effort) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(job.sessionId)) throw Error('Invalid Claude settings')
  const workspace = job.execution === 'workspace'
  const research = job.execution === 'research'
  return ['-p','--verbose','--output-format','stream-json','--include-partial-messages',
    '--strict-mcp-config','--setting-sources','',...(settingsFile?['--settings',settingsFile,'--restricted']:[]),
    ...(workspace||research?['--safe-mode','--no-chrome',...(settingsFile?[]:['--restricted'])]:[]),
    '--disable-slash-commands','--tools',workspace?workspaceTools.join(','):research?researchTools.join(','):'',
    '--permission-mode',workspace||research?'default':'dontAsk','--model',job.model,'--effort',job.effort,
    job.resume ? '--resume' : '--session-id', job.sessionId]
}

function object(value:unknown): Record<string,unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : {}
}

function readUsage(row:Record<string,unknown>, resumed:boolean): NativeUsage | undefined {
  const totals = object(row.usage)
  // Claude restores previous-session counts into modelUsage on --resume.
  // Only the terminal usage object is scoped to the current turn then.
  const models = resumed ? [] : Object.entries(object(row.modelUsage))
  function sum(key:string) {
    if (!models.length) return undefined
    let all = 0
    for (const [,raw] of models) {
      const count = tokenCount(object(raw)[key])
      if (count===undefined) return undefined
      all += count
    }
    return tokenCount(all)
  }
  const model = models.length===1 ? reportedModel(object(models[0][1]).canonicalModel) ?? reportedModel(models[0][0]) : undefined
  const counts = {
    input:tokenCount(totals.input_tokens) ?? sum('inputTokens'),
    output:tokenCount(totals.output_tokens) ?? sum('outputTokens'),
    cached:tokenCount(totals.cache_read_input_tokens) ?? sum('cacheReadInputTokens'),
    reasoning:tokenCount(totals.thinking_tokens) ?? sum('thinkingTokens'),
  }
  const usage:NativeUsage = Object.fromEntries(Object.entries({model,...counts}).filter(([,value])=>value!==undefined))
  if (Object.keys(usage).length) return usage
}

function unapprovedResearchTool(value: unknown) {
  const {type,name} = object(value)
  return typeof type==='string' && type.endsWith('tool_use') &&
    (type!=='tool_use' || typeof name!=='string' || !researchTools.includes(name))
}

// Accept only public text deltas, known operation categories and final results.
// Never put a provider's stderr, raw tool payload, or thinking blocks in chat.
export function parseClaudeEvent(input:unknown, expectedWorkspace?:string, resumed=false, research=false) {
  const row = object(input)
  const sessionId = typeof row.session_id === 'string' ? row.session_id : ''
  if (row.type === 'system' && row.subtype === 'init') {
    const tools = Array.isArray(row.tools) ? row.tools : []
    const allowed = research ? researchTools : workspaceTools
    // In restricted safe mode even a dontAsk request can report default.
    // Require that exact mode and the exact read tools on the read-only mount.
    const workspaceMatches = row.cwd===expectedWorkspace && row.permissionMode==='default' &&
      (!research || tools.length===allowed.length) && allowed.every(tool=>tools.includes(tool)) &&
      tools.every(tool=>typeof tool==='string' && allowed.includes(tool))
    return {kind:'init',sessionId,...(expectedWorkspace!==undefined?{workspaceMatches}:{})} as const
  }
  if (row.type === 'stream_event') {
    const event = object(row.event)
    const delta = object(event.delta)
    if (event.type === 'content_block_delta' && delta.type === 'text_delta' && typeof delta.text === 'string') {
      return {kind:'delta',sessionId,text:delta.text} as const
    }
    if (event.type === 'content_block_start') {
      if (research && unapprovedResearchTool(event.content_block)) return {kind:'unapproved-tool',sessionId} as const
      if (object(event.content_block).type === 'tool_use') return {kind:'tool',sessionId,text:'调用工具'} as const
    }
  }
  if (research && row.type==='assistant') {
    const {content} = object(row.message)
    if (row.parent_tool_use_id || (Array.isArray(content) && content.some(unapprovedResearchTool))) {
      return {kind:'unapproved-tool',sessionId} as const
    }
  }
  if (row.type === 'assistant' && !row.parent_tool_use_id) {
    const model = reportedModel(object(row.message).model)
    if (model) return {kind:'model',sessionId,model} as const
  }
  if (row.type === 'result') {
    if (row.subtype !== 'success' || row.is_error || typeof row.result !== 'string' || !row.result.trim()) {
      const account = typeof row.result==='string' && /account is on hold|claude\.ai\/restricted/iu.test(row.result)
      return {kind:'error',sessionId,reason:account?'account':'rejected'} as const
    }
    const usage = readUsage(row,resumed)
    return {kind:'result',sessionId,text:row.result.trim(),...(usage?{usage}:{})} as const
  }
}

export const runClaude:RunClaude = (job,progress,signal) => {
  if (job.resume && claudeSessionBusy(job.sessionId)) throw new ClaudeFailure('busy')
  const local = join(homedir(),'.local','bin','claude')
  return executeClaude(existsSync(local) ? local : 'claude',job,progress,signal)
}

export async function executeClaude(binary:string,job:ClaudeRun,progress:Progress,signal:AbortSignal) {
  if (signal.aborted) {
    job.onStopped?.()
    throw Error('执行已取消。')
  }
  const inherited = {...process.env}
  for (const key of Object.keys(inherited)) {
    if (/^(CODEX_|THREADS_|ANTIGRAVITY_|CLAUDE_CODE_SESSION_ID$)/u.test(key)) delete inherited[key]
  }
  const settingsFile=process.env.THREADS_CLAUDE_SETTINGS
  if (settingsFile && (!isAbsolute(settingsFile) || !existsSync(settingsFile))) throw Error('Claude profile unavailable')
  const execution = job.execution === 'research' || job.execution === 'workspace' ? job.execution : undefined
  const research = execution === 'research'
  const args = claudeArgs(job,execution && settingsFile ? claudeGatewayInSandbox : settingsFile)
  const launch = execution ? await nativeWorkspaceLaunch(binary,job.path,{kind:'claude',
    policy:research?claudeResearchPolicy:claudeWorkspacePolicy,gateway:settingsFile},signal,execution).catch(error=>{
    if (signal.aborted) job.onStopped?.()
    throw error
  }) : undefined
  if (signal.aborted) {
    launch?.cleanup()
    job.onStopped?.()
    throw Error('执行已取消。')
  }
  const detached = process.platform !== 'win32'
  const proc = spawn(launch?.binary ?? binary,[...(launch?.args ?? []),...args],
    {cwd:launch?.cwd ?? job.path,env:launch?.env ?? inherited,detached,stdio:['pipe','pipe','pipe']})
  const exited = new Promise<number|null>(resolve=>{
    proc.once('error',()=>{})
    proc.once('close',resolve)
  })
  const lines = createInterface({input:proc.stdout,crlfDelay:Infinity})
  function stop() {
    let signalled=false
    if (proc.pid && proc.exitCode===null && proc.signalCode===null) {
      try {
        signalled=detached ? process.kill(-proc.pid,'SIGKILL') : proc.kill('SIGKILL')
      } catch { /* Already exited. */ }
    }
    lines.close()
    proc.stdin.destroy()
    proc.stdout.destroy()
    proc.stderr.destroy()
    return signalled
  }
  let interrupted=false
  const cancel=()=>{interrupted=stop()}
  signal.addEventListener('abort',cancel,{once:true})
  let diagnostic = '', inputError = false
  proc.stderr.setEncoding('utf8').on('data',(part:string)=>{ diagnostic += part.slice(0,Math.max(0,8192-diagnostic.length)) })
  proc.stdin.on('error',()=>{ inputError = true })
  let ready = false, reply = '', total = 0, usage:NativeUsage|undefined
  const models = new Set<string>()
  try {
    if (signal.aborted) throw Error('执行已取消。')
    proc.stdin.end(job.text)
    for await (const line of lines) {
      if (signal.aborted) throw Error('执行已取消。')
      total += line.length
      if (total > 8_000_000) throw Error('Output limit')
      if (!line.trimStart().startsWith('{')) continue
      const event = parseClaudeEvent(JSON.parse(line),launch?.cwd,job.resume,research)
      if (!event) continue
      if (event.sessionId !== job.sessionId || reply) throw Error('Unexpected session')
      if (event.kind === 'error') throw new ClaudeFailure(event.reason)
      if (event.kind === 'unapproved-tool') throw new WorkspaceIsolationFailure('Claude Code 回报了研究未授权的工具。')
      if (event.kind === 'init') {
        if (ready) throw Error('Unexpected session')
        if (execution && !event.workspaceMatches) {
          throw new WorkspaceIsolationFailure(research ? 'Claude Code 未确认研究快照及只读工具。' : 'Claude Code 未确认工作副本及受限权限。')
        }
        ready = true
        progress('agent',job.resume ? '已恢复原会话' : 'Claude Code 已接收任务')
      } else if (!ready) throw Error('Claude CLI failed')
      else if (event.kind==='result') {
        reply = event.text
        usage = event.usage
      }
      else if (event.kind==='model') models.add(event.model)
      else progress(event.kind==='delta' ? 'commentary' : 'tool',event.text)
    }
    const code = await exited
    if (signal.aborted) throw Error('执行已取消。')
    if (execution && !ready && /(?:bwrap|socat|sandbox|managed.settings)/iu.test(diagnostic)) {
      throw new WorkspaceIsolationFailure(research ? 'Claude Code 无法启用研究隔离。' : 'Claude Code 无法启用 Bash 隔离，请检查 bubblewrap 与 socat。')
    }
    if (code !== 0 || inputError || !reply) throw Error('Unconfirmed result')
    if (models.size===1 && !usage?.model) usage = {...usage,model:models.keys().next().value}
    if (usage) job.onUsage?.(usage)
    // A size limit on the timeline does not change the outcome of the turn.
    if (reply.length > 100_000) {
      const notice = '【回复过长，以下仅为节选。完整内容请查看 Claude Code 原会话。】\n\n'
      return notice + reply.slice(0,100_000-notice.length).replace(/[\uD800-\uDBFF]$/u,'')
    }
    return reply
  } finally {
    signal.removeEventListener('abort',cancel)
    stop()
    await exited
    try { launch?.cleanup() }
    finally { if (interrupted && proc.signalCode==='SIGKILL') job.onStopped?.() }
  }
}
