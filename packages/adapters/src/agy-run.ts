import {spawn} from 'node:child_process'
import {existsSync, realpathSync, statSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute, join} from 'node:path'
import {
  buildAgyArgs, classifyAgyRejection, createAgyStreamParser, isValidAgyConversationId,
  type AgyEffort, type AgyParsedEvent, type AgyRejection,
} from './agy-cli.ts'
import type {ClaudeRun, Progress} from './claude-cli.ts'
import {nativeWorkspaceLaunch, reportedModel, WorkspaceIsolationFailure} from './native-workspace.ts'
import type {NativeUsage} from './claude-cli.ts'

type FailureReason = AgyRejection | 'installation'

const failureMessages: Record<FailureReason, string> = {
  authentication: '请先在工作台所在环境登录 Antigravity CLI。',
  installation: '无法启动 Antigravity CLI，请检查 agy 的安装。',
  configuration: 'Antigravity CLI 配置无效，请检查项目、模型和推理等级。',
  rejected: 'Antigravity CLI 已明确返回失败，请检查原会话。',
}

export class AgyFailure extends Error {
  readonly reason: FailureReason

  constructor(reason: FailureReason) {
    super(failureMessages[reason])
    this.name = 'AgyFailure'
    this.reason = reason
  }
}

export type RunAgy = (job: ClaudeRun, progress: Progress, signal: AbortSignal, identify: (nativeId: string) => void) => Promise<string>

// Explicit deny rules take precedence over account and workspace allow rules.
// The settings override belongs to this process and is never saved by the CLI.
const reviewSettings = JSON.stringify({
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  permissions: {deny: ['command(*)', 'unsandboxed(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']},
})
const workspaceDenied = ['unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']
export function agyWorkspaceSettings(path: string, profile = join(homedir(), '.gemini')) {
  if ([path, profile].some(value => /[()\r\n*]/u.test(value))) throw new AgyFailure('configuration')
  return JSON.stringify({
    toolPermission: 'proceed-in-sandbox', enableTerminalSandbox: true, allowNonWorkspaceAccess: false,
    permissions: {deny: [...workspaceDenied, `read_file(${profile})`, `write_file(${profile})`,
      ...['.git', '.agents', '.gemini'].map(file=>`write_file(${join(path,file)})`)]},
  })
}
export function agyResearchSettings(path: string, profile = join(homedir(), '.gemini')) {
  if ([path, profile].some(value => /[()\r\n*]/u.test(value))) throw new AgyFailure('configuration')
  return JSON.stringify({
    toolPermission: 'proceed-in-sandbox', enableTerminalSandbox: true, allowNonWorkspaceAccess: false,
    permissions: {allow: [`read_file(${path})`],
      deny: [...workspaceDenied, 'command(*)', 'write_file(*)', `read_file(${profile})`, 'read_file(/proc)']},
  })
}
const safeEnvironment = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TERM',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
const outputLimit = 8_000_000
const replyLimit = 100_000
const diagnosticsLimit = 8_192

function launchArgs(job: ClaudeRun, settings: string) {
  try {
    if (!isAbsolute(job.path) || !statSync(job.path).isDirectory()) throw new Error()
    return [...buildAgyArgs({
      prompt: job.text,
      inputFormat: 'stream-json',
      conversationId: job.resume ? job.sessionId : undefined,
      model: job.model === 'default' ? undefined : job.model,
      effort: job.effort === 'default' ? undefined : job.effort as AgyEffort,
      mode: job.execution === 'workspace' ? 'accept-edits' : 'plan',
      sandbox: true,
      disableSlashCommands: true,
    }), '--no-server', '--settings', settings]
  } catch {
    throw new AgyFailure('configuration')
  }
}

function unconfirmed() {
  return new Error('Antigravity CLI 执行结果未确认。')
}

export const runAgy: RunAgy = (job, progress, signal, identify) => {
  const local = join(homedir(), '.local', 'bin', 'agy')
  return executeAgy(existsSync(local) ? local : 'agy', job, progress, signal, identify)
}

export async function executeAgy(binary: string, job: ClaudeRun, progress: Progress, signal: AbortSignal, identify: (nativeId: string) => void) {
  if (signal.aborted) {
    job.onStopped?.()
    throw unconfirmed()
  }
  if (job.resume && !isValidAgyConversationId(job.sessionId)) throw new AgyFailure('configuration')
  const execution = job.execution === 'research' || job.execution === 'workspace' ? job.execution : undefined
  const research = execution === 'research'
  let settings = reviewSettings
  if (execution) {
    if (!isAbsolute(job.path) || !existsSync(job.path)) throw new AgyFailure('configuration')
    const home = realpathSync(homedir())
    const localProfile = join(home, '.gemini')
    const permissions = research ? agyResearchSettings : agyWorkspaceSettings
    settings = permissions(realpathSync(job.path), existsSync(localProfile) ? realpathSync(localProfile) : localProfile)
  }
  const args = launchArgs(job, settings)
  const env: NodeJS.ProcessEnv = {AGY_CLI_DISABLE_AUTO_UPDATE: '1'}
  for (const name of safeEnvironment) {
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }

  const launch = execution ? await nativeWorkspaceLaunch(binary, job.path, {kind: 'agy', settings}, signal, execution).catch(error=>{
    if (signal.aborted) job.onStopped?.()
    throw error
  }) : undefined
  if (signal.aborted) {
    launch?.cleanup()
    job.onStopped?.()
    throw unconfirmed()
  }
  const detached = process.platform !== 'win32'
  const proc = spawn(launch?.binary ?? binary, [...(launch?.args ?? []), ...args],
    {cwd: launch?.cwd ?? job.path, env: launch?.env ?? env, detached, stdio: ['pipe', 'pipe', 'pipe']})
  let launchError: NodeJS.ErrnoException | undefined
  const exited = new Promise<number | null>(resolve => {
    proc.once('error', (error: NodeJS.ErrnoException) => { launchError = error })
    proc.once('close', resolve)
  })
  function stop() {
    let signalled=false
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      try {
        signalled=detached ? process.kill(-proc.pid,'SIGKILL') : proc.kill('SIGKILL')
      } catch {
        // The process can exit between checking its status and sending the signal.
      }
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
  proc.stderr.setEncoding('utf8').on('data', (text: string) => {
    diagnostic += text.slice(0, Math.max(0, diagnosticsLimit - diagnostic.length))
  })
  proc.stdin.once('error', () => { inputError = true })

  const parser = createAgyStreamParser(job.resume ? job.sessionId : undefined, true, launch?.cwd, !!job.memberInstructions)
  const shownTools = new Set<number>()
  let confirmed = false, total = 0, model: string | undefined
  let result: Extract<AgyParsedEvent, {type: 'result'}> | undefined
  function accept(event: AgyParsedEvent) {
    if (signal.aborted) throw unconfirmed()
    if (event.type === 'init') {
      if (!isValidAgyConversationId(event.conversationId)) throw unconfirmed()
      if (execution && (!event.workspaceMatches || event.permissionMode !== 'proceed-in-sandbox')) {
        throw new WorkspaceIsolationFailure(research ? 'Antigravity CLI 未确认调研目录和受限权限。' : 'Antigravity CLI 未确认工作副本及受限权限。')
      }
      identify(event.conversationId)
      confirmed = true
      if (/^(?:always-proceed|accept-edits|auto)$/iu.test(event.permissionMode ?? '')) throw new AgyFailure('configuration')
      // `init.model` is the effective explicit model reported by agy. On default selections it can be absent.
      model = reportedModel(event.model)
      if (signal.aborted) throw unconfirmed()
      progress('agent', job.resume ? '已恢复原会话' : 'Antigravity CLI 已接收任务')
    } else if (research && (event.type === 'approval' || (event.type === 'tool' &&
        !((event.kind === 'files' && event.summary === '读取文件') || (event.kind === 'search' && event.summary === '搜索项目'))))) {
      throw new WorkspaceIsolationFailure('Antigravity CLI 回报了研究未授权的操作。')
    } else if (event.type === 'result') {
      result = event
    } else if (event.type === 'text_delta') {
      if(job.memberInstructions) progress('commentary',event.fullText,'agy-'+event.stepIndex,true,event.state==='done')
      else if(event.delta) progress('commentary', event.delta)
    } else if ((event.type === 'tool' || event.type === 'approval') && !shownTools.has(event.stepIndex)) {
      shownTools.add(event.stepIndex)
      progress('tool', event.type === 'tool' ? event.summary : event.message)
    }
  }

  try {
    if (signal.aborted) throw unconfirmed()
    proc.stdin.end(JSON.stringify({event: 'user', message: {content: job.memberInstructions ? job.memberInstructions+"\n\n"+job.text : job.text}}) + '\n')
    for await (const chunk of proc.stdout.setEncoding('utf8')) {
      total += chunk.length
      if (total > outputLimit) throw unconfirmed()
      for (const event of parser.push(chunk)) accept(event)
      if (parser.mismatchedConversation) throw unconfirmed()
    }
    for (const event of parser.flush()) accept(event)
    if (parser.mismatchedConversation || signal.aborted) throw unconfirmed()
    if (research && parser.snapshot().invalidLines) throw new WorkspaceIsolationFailure('Antigravity CLI 的操作记录不完整，未采信本次调研。')
    const code = await exited
    if (signal.aborted) throw unconfirmed()
    if (execution && /(?:^bwrap:|terminal sandbox unavailable|sandbox(?: is)? not available)/imu.test(diagnostic)) {
      throw new WorkspaceIsolationFailure(research ? 'Antigravity CLI 无法启用研究隔离。' : 'Antigravity CLI 无法启用终端隔离。')
    }
    if (launchError && ['ENOENT', 'EACCES', 'ENOEXEC'].includes(launchError.code ?? '')) {
      throw new AgyFailure('installation')
    }
    if (!confirmed && code !== 0) {
      const rejection = classifyAgyRejection(diagnostic)
      if (rejection) throw new AgyFailure(rejection)
    }
    if (result?.rejection) throw new AgyFailure(result.rejection)
    // Headless tools may be denied despite a successful process exit.
    if (research && /\bread_file\b[^\n]*\bdenied\b/i.test(diagnostic)) {
      throw new WorkspaceIsolationFailure('Antigravity 未获准读取快照，未采信本次调研。')
    }
    if (code !== 0 || inputError || !confirmed || !result?.reply) throw unconfirmed()
    // The result counters are cumulative for a stream. Each process sends one prompt.
    // On resume only use counters that explicitly describe a single turn.
    const counters = result.numTurns === 1 || (!job.resume && result.numTurns === undefined) ? result.usage : undefined
    const values: NativeUsage = {model, input: counters?.inputTokens, output: counters?.outputTokens,
      cached: counters?.cacheReadTokens, reasoning: counters?.thinkingTokens}
    const usage: NativeUsage = Object.fromEntries(Object.entries(values).filter(([,value])=>value!==undefined))
    if (Object.keys(usage).length) job.onUsage?.(usage)
    if (job.memberInstructions || result.reply.length <= replyLimit) return result.reply
    const notice = '【回复过长，以下仅为节选。完整内容请查看 Antigravity CLI 原会话。】\n\n'
    return notice + result.reply.slice(0, replyLimit - notice.length).replace(/[\uD800-\uDBFF]$/u, '')
  } catch (error) {
    if (!signal.aborted && (error instanceof AgyFailure || error instanceof WorkspaceIsolationFailure)) throw error
    throw unconfirmed()
  } finally {
    signal.removeEventListener('abort',cancel)
    stop()
    await exited
    try { launch?.cleanup() }
    finally {
      if ((interrupted && proc.signalCode==='SIGKILL') ||
          (confirmed && !parser.mismatchedConversation && result?.status==='cancelled')) job.onStopped?.()
    }
  }
}
