import {claudeSessionBusy} from './claude.ts'
import {homedir} from 'node:os'
import {isAbsolute,join} from 'node:path'
import {existsSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'

export class ClaudeFailure extends Error {
  constructor(reason:'account'|'rejected'|'busy') {
    super(reason==='account' ? 'Claude 账号暂停使用，请在原客户端检查账号状态。' :
      reason==='busy' ? '原会话正在其他客户端中运行，已停止接管。' : 'Claude Code 明确返回错误，未收到有效答复。')
  }
}
export const claudeModels = ['haiku','sonnet','opus']
export const claudeEfforts = ['low','medium','high']
export type ClaudeRun = {
  sessionId:string; resume:boolean; model:string; effort:string; path:string; text:string
}
export type Progress = (kind:'agent'|'commentary'|'tool', text:string)=>void
export type RunClaude = (job:ClaudeRun, progress:Progress, signal:AbortSignal)=>Promise<string>

// Only the coordinator can launch a review. Do not inherit its identity,
// external tool servers or project hooks. No unattended write permissions.
export function claudeArgs(job:ClaudeRun, settingsFile?:string) {
  // A deployment may point at a trusted, user-selected gateway profile.
  // Never read the file into Threads or accept this path from a task.
  if (settingsFile && !isAbsolute(settingsFile)) throw Error('Expected an absolute Claude settings path')
  if (!claudeModels.includes(job.model) || !claudeEfforts.includes(job.effort) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(job.sessionId)) throw Error('Invalid Claude settings')
  return ['-p','--verbose','--output-format','stream-json','--include-partial-messages',
    '--strict-mcp-config','--setting-sources','',...(settingsFile?['--settings',settingsFile,'--restricted']:[]),
    '--disable-slash-commands','--tools','',
    '--permission-mode','dontAsk','--model',job.model,'--effort',job.effort,
    job.resume ? '--resume' : '--session-id', job.sessionId]
}

function object(value:unknown): Record<string,unknown> {
  return value && typeof value === 'object' ? value as Record<string,unknown> : {}
}

// Accept only public text deltas, known operation categories and final results.
// Never put a provider's stderr, raw tool payload, or thinking blocks in chat.
export function parseClaudeEvent(input:unknown) {
  const row = object(input)
  const sessionId = typeof row.session_id === 'string' ? row.session_id : ''
  if (row.type === 'system' && row.subtype === 'init') return {kind:'init',sessionId} as const
  if (row.type === 'stream_event') {
    const event = object(row.event)
    const delta = object(event.delta)
    if (event.type === 'content_block_delta' && delta.type === 'text_delta' && typeof delta.text === 'string') {
      return {kind:'delta',sessionId,text:delta.text} as const
    }
    if (event.type === 'content_block_start' && object(event.content_block).type === 'tool_use') {
      return {kind:'tool',sessionId,text:'调用工具'} as const
    }
  }
  if (row.type === 'result') {
    if (row.subtype !== 'success' || row.is_error || typeof row.result !== 'string' || !row.result.trim()) {
      const account = typeof row.result==='string' && /account is on hold|claude\.ai\/restricted/iu.test(row.result)
      return {kind:'error',sessionId,reason:account?'account':'rejected'} as const
    }
    return {kind:'result',sessionId,text:row.result.trim()} as const
  }
}

export const runClaude:RunClaude = (job,progress,signal) => {
  if (job.resume && claudeSessionBusy(job.sessionId)) throw new ClaudeFailure('busy')
  const local = join(homedir(),'.local','bin','claude')
  return executeClaude(existsSync(local) ? local : 'claude',job,progress,signal)
}

export async function executeClaude(binary:string,job:ClaudeRun,progress:Progress,signal:AbortSignal) {
  const env = {...process.env}
  for (const key of Object.keys(env)) {
    if (/^(CODEX_|THREADS_|ANTIGRAVITY_|CLAUDE_CODE_SESSION_ID$)/u.test(key)) delete env[key]
  }
  const settingsFile=process.env.THREADS_CLAUDE_SETTINGS
  if (settingsFile && !existsSync(settingsFile)) throw Error('Claude profile unavailable')
  const proc = spawn(binary,claudeArgs(job,settingsFile),{cwd:job.path,env,signal,stdio:['pipe','pipe','ignore']})
  const exited = new Promise<number|null>(resolve=>{
    proc.once('error',()=>resolve(null))
    proc.once('close',resolve)
  })
  const lines = createInterface({input:proc.stdout,crlfDelay:Infinity})
  proc.stdin.on('error',()=>{})
  proc.stdin.end(job.text)
  let ready = false, reply = '', total = 0
  try {
    for await (const line of lines) {
      total += line.length
      if (total > 8_000_000) throw Error('Output limit')
      if (!line.trimStart().startsWith('{')) continue
      const event = parseClaudeEvent(JSON.parse(line))
      if (!event) continue
      if (event.sessionId !== job.sessionId || reply) throw Error('Unexpected session')
      if (event.kind === 'error') throw new ClaudeFailure(event.reason)
      if (event.kind === 'init') {
        ready = true
        progress('agent',job.resume ? '已恢复原会话' : 'Claude Code 已接收任务')
      } else if (!ready) throw Error('Claude CLI failed')
      else if (event.kind==='result') reply = event.text
      else progress(event.kind==='delta' ? 'commentary' : 'tool',event.text)
    }
    if (await exited !== 0 || signal.aborted || !reply) throw Error('Unconfirmed result')
    // A size limit on the timeline does not change the outcome of the turn.
    if (reply.length > 100_000) {
      const notice = '【回复过长，以下仅为节选。完整内容请查看 Claude Code 原会话。】\n\n'
      return notice + reply.slice(0,100_000-notice.length).replace(/[\uD800-\uDBFF]$/u,'')
    }
    return reply
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill()
  }
}
