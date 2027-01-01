import {claudeSessionBusy} from './claude.ts'
import {homedir} from 'node:os'
import {isAbsolute,join,relative,sep} from 'node:path'
import {closeSync,constants,existsSync,fstatSync,openSync,realpathSync} from 'node:fs'
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process'
import type {Readable} from 'node:stream'
import {claudeGatewayInSandbox,nativeWorkspaceLaunch,reportedModel,tokenCount,WorkspaceIsolationFailure} from './native-workspace.ts'

export class ClaudeFailure extends Error {
  constructor(reason:'account'|'rejected'|'busy'|'quota'|'model'|'profile'|'user-profile') {
    super(reason==='account' ? 'Claude 账号暂停使用，请在原客户端检查账号状态。' :
      reason==='quota' ? 'Claude Code 报告额度或速率受限。请核对所用服务、额度和重置时间，或调整成员模型。' :
      reason==='model' ? '提供方无法使用此模型。请核对模型 ID 和 Claude Code 网关设置。' :
      reason==='profile' ? '工作台指定的 Claude Code 设置文件不可用，请在启动工作台的环境中检查路径。' :
      reason==='user-profile' ? '无法加载默认的 Claude Code 用户设置。请确认其目录及设置文件由你拥有、没有链接且位于项目之外。' :
      reason==='busy' ? '原会话正在其他客户端中运行，已停止接管。' : 'Claude Code 明确返回错误，未收到有效答复。')
  }
}
// A truncated stream can follow a real tool invocation. Never mark it as an
// explicit rejection or retry it silently. Only these fixed diagnostics leave
// the adapter.
export class ClaudeInterruption extends Error {
  constructor(reason:'output'|'identity'|'partial'|'format'|'exit') {
    super({
      output:'Claude Code 的输出超过安全上限。',
      identity:'Claude Code 的会话编号或回执顺序不匹配。',
      partial:'Claude Code 结束时没有返回完整结果。',
      format:'Claude Code 返回了无法解析的事件。',
      exit:'Claude Code 进程异常退出。'
    }[reason])
  }
}

export const claudeAliases = ['haiku','sonnet','opus']
export const claudeModels = ['default',...claudeAliases,'MiniMax-M4','MiniMax-M3.1-Flash','MiniMax-M3','MiniMax-M4-Highspeed']
export const claudeEfforts = ['default','low','medium','high']
export function validClaudeModel(model:unknown):model is string {
  return typeof model==='string' && (claudeModels.includes(model) ||
    (model.length<=128 && /^(?:(?:[a-z0-9][a-z0-9._-]{0,47})\/)?(?:claude|minimax)-[a-z0-9][a-z0-9._+-]*$/iu.test(model) && !model.includes('..')))
}
export type NativeUsage = {model?:string;input?:number;output?:number;cached?:number;reasoning?:number}
export type ClaudeRun = {
  sessionId:string; resume:boolean; model:string; effort:string; path:string; text:string
  execution?:'workspace'|'review'|'research'; onUsage?:(usage:NativeUsage)=>void
  memberInstructions?:string; textOnly?:boolean
  userSettings?:boolean; projectPath?:string
  onStopped?:()=>void
}
export type Progress = (kind:'agent'|'commentary'|'tool', text:string,block?:string,replace?:boolean,complete?:boolean)=>void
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
  if (!validClaudeModel(job.model) || !claudeEfforts.includes(job.effort) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(job.sessionId)) throw Error('Invalid Claude settings')
  const workspace = job.execution === 'workspace'
  const research = job.execution === 'research'
  return ['-p','--verbose','--output-format','stream-json','--include-partial-messages',
    '--strict-mcp-config','--setting-sources','',...(settingsFile?['--settings',settingsFile,'--restricted']:[]),
    ...(workspace||research?['--safe-mode','--no-chrome',...(settingsFile?[]:['--restricted'])]:[]),
    '--disable-slash-commands','--tools',workspace?workspaceTools.join(','):research?researchTools.join(','):'',
    '--permission-mode',workspace||research?'default':'dontAsk',
    ...(job.model==='default'?[]:['--model',job.model]),
    ...(job.effort==='default'?[]:['--effort',job.effort]),
    ...(job.memberInstructions?['--append-system-prompt',job.memberInstructions]:[]),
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
    if (row.parent_tool_use_id && !research) return
    if (!row.parent_tool_use_id && event.type === 'content_block_delta' && delta.type === 'text_delta' && typeof delta.text === 'string') {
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
    const {content}=object(row.message)
    const model = reportedModel(object(row.message).model)
    const blocks=Array.isArray(content) ? content.flatMap(value=>{
      const block=object(value)
      return block.type==='text' && typeof block.text==='string' ? [block.text] : []
    }) : []
    if(blocks.length) return {kind:'snapshot',sessionId,model,text:blocks.join('\n\n')} as const
    if (model) return {kind:'model',sessionId,model} as const
  }
  if (row.type === 'result' && !row.parent_tool_use_id) {
    if (row.subtype !== 'success' || row.is_error || typeof row.result !== 'string' || !row.result.trim()) {
      // Classify errors without copying server text or request details into state.
      const detail=[row.result,...(Array.isArray(row.errors)?row.errors.slice(0,4):[])]
        .filter((s):s is string=>typeof s==='string').map(s=>s.slice(0,2048)).join(' ')
      return {kind:'error',sessionId,reason:/account is on hold|claude\.ai\/restricted/iu.test(detail)?'account':
        /rate[_ -]?limit|usage limit|quota|insufficient[_ -](?:balance|credit)|too many requests|\b429\b|额度|限流/iu.test(detail)?'quota':
        /(?:invalid|unknown|unsupported|selected) model|model(?:[_ -].{0,80})?(?:not[_ ]found|not supported|not available|does not exist)|模型不可用/iu.test(detail)?'model':'rejected'} as const
    }
    const usage = readUsage(row,resumed)
    return {kind:'result',sessionId,text:row.result,...(usage?{usage}:{})} as const
  }
}

export const runClaude:RunClaude = (job,progress,signal) => {
  if (job.resume && claudeSessionBusy(job.sessionId)) throw new ClaudeFailure('busy')
  const local = join(homedir(),'.local','bin','claude')
  return executeClaude(existsSync(local) ? local : 'claude',job,progress,signal)
}

// Bound individual lines while reading. The old cumulative 8 MB limit
// interrupted long jobs even when almost all output was discarded tool events.
async function* claudeLines(stream:Readable) {
  let pending='', total=0
  const lineLimit=8_000_000
  stream.setEncoding('utf8')
  for await (const chunk of stream) {
    const part=String(chunk)
    total+=part.length
    if(total>128_000_000) throw new ClaudeInterruption('output')
    let start=0
    for(;;) {
      const end=part.indexOf('\n',start)
      if(end<0) break
      if(pending.length+end-start>lineLimit) throw new ClaudeInterruption('output')
      yield pending+part.slice(start,end)
      pending=''
      start=end+1
    }
    pending+=part.slice(start)
    if(pending.length>lineLimit) throw new ClaudeInterruption('output')
  }
  if(pending) yield pending
}

// Open only the trusted, fixed file. Pin the parent directories and then the
// file without reading its bytes, so a rename cannot redirect this launch.
function openUserSettings(project:string) {
  const home=homedir()
  const profile=join(home,'.claude')
  const file=join(profile,'settings.json')
  const flags=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK
  const safe=(fd:number)=> {
    const {uid,mode}=fstatSync(fd)
    return uid===process.getuid?.() && (mode&0o022)===0
  }
  const owner=(fd:number)=>'/proc/self/fd/'+fd
  let homeFd:number|undefined, profileFd:number|undefined, settingsFd:number|undefined
  try {
    if(process.platform!=='linux' || !isAbsolute(home) || realpathSync(home)!==home ||
        (process.env.CLAUDE_CONFIG_DIR && process.env.CLAUDE_CONFIG_DIR!==profile)) throw Error()
    const child=relative(realpathSync(project),file)
    if(!isAbsolute(child) && child!=='..' && !child.startsWith('..'+sep)) throw Error()
    homeFd=openSync(home,flags|constants.O_DIRECTORY)
    profileFd=openSync(join(owner(homeFd),'.claude'),flags|constants.O_DIRECTORY)
    if(!safe(homeFd) || !safe(profileFd)) throw Error()
    settingsFd=openSync(join(owner(profileFd),'settings.json'),flags)
    const info=fstatSync(settingsFd)
    if(!info.isFile() || info.nlink!==1 || !safe(settingsFd)) throw Error()
    return settingsFd
  } catch {
    if(settingsFd!==undefined) closeSync(settingsFd)
    throw new ClaudeFailure('user-profile')
  } finally {
    if(profileFd!==undefined) closeSync(profileFd)
    if(homeFd!==undefined) closeSync(homeFd)
  }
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
  if (settingsFile && (!isAbsolute(settingsFile) || !existsSync(settingsFile))) throw new ClaudeFailure('profile')
  const fd=!settingsFile && job.userSettings===true?openUserSettings(job.projectPath??job.path):undefined
  const settingsFds={entry:3,profile:4}
  if(fd!==undefined) for(const key of Object.keys(inherited)) {
    if (/^(?:ANTHROPIC_|CLAUDE_CODE_(?:OAUTH_TOKEN$|USE_))/u.test(key)) delete inherited[key]
  }
  const execution = job.execution === 'research' || job.execution === 'workspace' ? job.execution : undefined
  const research = execution === 'research'
  const gateway=settingsFile || (fd===undefined?undefined:settingsFds)
  let launch:Awaited<ReturnType<typeof nativeWorkspaceLaunch>>|undefined
  const detached = process.platform !== 'win32'
  let proc:ChildProcessWithoutNullStreams
  try {
    const path=gateway===undefined?undefined:execution?claudeGatewayInSandbox:
      typeof gateway==='string'?gateway:'/proc/self/fd/'+gateway.entry
    const args=claudeArgs(job,path)
    if(execution) launch=await nativeWorkspaceLaunch(binary,job.path,{kind:'claude',
      policy:research?claudeResearchPolicy:claudeWorkspacePolicy,gateway},signal,execution)
    signal.throwIfAborted()
    // Bubblewrap consumes a descriptor per mount. Both refer to the same
    // inode, pinning the explicit entry and protecting the user's usual path.
    const stdio:Array<'pipe'|number>=['pipe','pipe','pipe']
    if(fd!==undefined) stdio.push(fd,...(execution?[fd]:[]))
    proc=spawn(launch?.binary ?? binary,[...(launch?.args ?? []),...args],
      {cwd:launch?.cwd ?? job.path,env:launch?.env ?? inherited,detached,stdio}) as ChildProcessWithoutNullStreams
  } catch(error) {
    launch?.cleanup()
    if(signal.aborted) job.onStopped?.()
    throw error
  } finally {
    if(fd!==undefined) closeSync(fd)
  }
  const exited = new Promise<number|null>(resolve=>{
    proc.once('error',()=>{})
    proc.once('close',resolve)
  })
  function stop() {
    let signalled=false
    if (proc.pid && proc.exitCode===null && proc.signalCode===null) {
      try {
        signalled=detached ? process.kill(-proc.pid,'SIGKILL') : proc.kill('SIGKILL')
      } catch { /* Already exited. */ }
    }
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
  let ready = false, reply = '', usage:NativeUsage|undefined
  const models = new Set<string>()
  let block=0
  try {
    if (signal.aborted) throw Error('执行已取消。')
    proc.stdin.end(job.text)
    for await (const line of claudeLines(proc.stdout)) {
      if (signal.aborted) throw Error('执行已取消。')
      if (!line.trimStart().startsWith('{')) continue
      let input:unknown
      try { input=JSON.parse(line) } catch { throw new ClaudeInterruption('format') }
      const event = parseClaudeEvent(input,launch?.cwd,job.resume,research)
      if (!event) continue
      if (event.sessionId !== job.sessionId || reply) throw new ClaudeInterruption('identity')
      if (event.kind === 'error') throw new ClaudeFailure(event.reason)
      if (event.kind === 'unapproved-tool') throw new WorkspaceIsolationFailure('Claude Code 回报了研究未授权的工具。')
      if (event.kind === 'init') {
        if (ready) throw new ClaudeInterruption('identity')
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
      else if (event.kind==='snapshot') {
        if(event.model) models.add(event.model)
        if(job.memberInstructions) progress('commentary',event.text,'claude-'+block,true,true)
        block++
      }
      else if (event.kind==='delta' && job.memberInstructions) {
        progress('commentary',event.text,'claude-'+block,false,false)
      }
      else progress(event.kind==='delta' ? 'commentary' : 'tool',event.text)
    }
    const code = await exited
    if (signal.aborted) throw Error('执行已取消。')
    if (execution && !ready && /(?:bwrap|socat|sandbox|managed.settings)/iu.test(diagnostic)) {
      throw new WorkspaceIsolationFailure(research ? 'Claude Code 无法启用研究隔离。' : 'Claude Code 无法启用 Bash 隔离，请检查 bubblewrap 与 socat。')
    }
    if (code !== 0 || inputError) throw new ClaudeInterruption('exit')
    if (!reply) throw new ClaudeInterruption('partial')
    if (models.size===1 && !usage?.model) usage = {...usage,model:models.keys().next().value}
    if (usage) job.onUsage?.(usage)
    // A size limit on the timeline does not change the outcome of the turn.
    if (!job.memberInstructions && reply.length > 100_000) {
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
