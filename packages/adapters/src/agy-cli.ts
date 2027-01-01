// Antigravity CLI (agy) 纯参数构造与无头流式事件解析。
// 对齐官方 headless stream-json 嵌套格式：event + init / step_update / result。
// 不启动子进程、不读写配置、不暴露内部推理或原始命令参数。
import {tokenCount} from './native-workspace.ts'

export type AgyEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type AgyPermissionMode = 'plan' | 'accept-edits' | 'auto'

export type AgyRunOptions = {
  prompt: string
  inputFormat?: 'stream-json'
  conversationId?: string
  model?: string
  effort?: AgyEffort
  mode?: AgyPermissionMode
  sandbox?: boolean
  disableSlashCommands?: boolean
}

export type AgyToolCategory = 'files' | 'search' | 'command' | 'agent' | 'plan' | 'tool'

export type AgyTimelineStep = {
  stepIndex: number
  kind: 'commentary' | AgyToolCategory
  text: string
  state: 'active' | 'done'
}

export type AgyUsage = {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  thinkingTokens?: number
}

export type AgyRejection = 'authentication' | 'configuration' | 'rejected'

export type AgyParsedEvent =
  | {
      type: 'init'
      conversationId?: string
      model?: string
      effort?: string
      permissionMode?: string
      workspaceMatches?: boolean
    }
  | {
      type: 'text_delta'
      stepIndex: number
      delta: string
      fullText: string
      state: 'active' | 'done'
    }
  | {
      type: 'tool'
      stepIndex: number
      kind: AgyToolCategory
      summary: string
      state: 'active' | 'done'
    }
  | {
      type: 'approval'
      stepIndex: number
      message: string
    }
  | {
      type: 'result'
      conversationId?: string
      status: 'completed' | 'failed' | 'cancelled'
      reply?: string
      deduplicated: boolean
      durationMs?: number
      numTurns?: number
      usage?: AgyUsage
      rejection?: AgyRejection
      error?: string
    }

export type AgyStreamSnapshot = {
  conversationId: string | null
  model: string | null
  effort: string | null
  permissionMode: string | null
  status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'
  /** 仅在收到有效且状态为 SUCCESS 的 result 事件后填充；半截输出或错误时始终为空串。 */
  reply: string
  /** 运行中的已流式展示正文，仅用于进度预览，不等同于已确认最终结果。 */
  streamedText: string
  steps: AgyTimelineStep[]
  pendingApproval: boolean
  usage: AgyUsage | null
  invalidLines: number
  mismatchedConversation: boolean
}

const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu
const modelPattern = /^[a-z0-9][a-z0-9._:/-]{0,127}$/iu
const validEfforts = new Set<AgyEffort>(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
const validModes = new Set<AgyPermissionMode>(['plan', 'accept-edits', 'auto'])
const ansiPattern = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/gu
const controlPattern = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu
const reasoningTagPattern = /<\/?(?:think(?:ing)?|analysis|system[-_]reminder)\b/iu
const maxPromptChars = 32_000
const maxLineBytes = 2 * 1024 * 1024

export function isValidAgyConversationId(value: unknown): value is string {
  return typeof value === 'string' && uuidPattern.test(value)
}

export function stripTerminalControl(text: string): string {
  return text.replace(ansiPattern, '').replace(controlPattern, '')
}

export function classifyAgyRejection(value: unknown): Exclude<AgyRejection, 'rejected'> | undefined {
  if (typeof value !== 'string') return undefined
  const message = stripTerminalControl(value)
  if (/^(?:error:\s*)?(?:not (?:signed in|logged into Antigravity|authenticated)|please (?:sign|log) in|authentication (?:required|failed)|unauthenticated)\b/imu.test(message)) {
    return 'authentication'
  }
  if (/^(?:error:\s*)?(?:(?:invalid|unknown|unsupported) (?:model|effort|conversation|flag)|failed to (?:resolve model|load conversation|parse settings)|(?:unknown flag|flag provided but not defined)|workspace (?:requires trust|is not trusted))\b/imu.test(message)) {
    return 'configuration'
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function normalizeText(value: unknown): string {
  if (typeof value !== 'string' || !value.isWellFormed()) return ''
  const cleaned = stripTerminalControl(value)
  if (reasoningTagPattern.test(cleaned)) return ''
  return cleaned
}

export function buildAgyModelsArgs(): string[] {
  return ['models']
}

/**
 * 构造 `agy` 无头流式执行参数。
 * 恢复已有会话时必须传入完整 UUID（`--conversation`），永不使用 `-c/--continue` 猜测最近会话，
 * 且永不自动附加 `--dangerously-skip-permissions`。
 */
export function buildAgyArgs(options: AgyRunOptions): string[] {
  if (typeof options.prompt !== 'string' || !options.prompt.isWellFormed() || options.prompt.includes('\0')) {
    throw new Error('提示词格式无效。')
  }
  const prompt = options.prompt.trim()
  if (!prompt || (options.inputFormat ? options.prompt.length : prompt.length) > maxPromptChars) {
    throw new Error(`提示词不能为空，且最多允许 ${maxPromptChars} 个字符。`)
  }

  const args: string[] = ['--output-format', 'stream-json']
  if (options.inputFormat === 'stream-json') args.push('--input-format', 'stream-json')

  if (options.conversationId !== undefined) {
    if (!isValidAgyConversationId(options.conversationId)) {
      throw new Error('Antigravity 会话编号必须是完整 UUID，不能按前缀或最近会话猜测。')
    }
    args.push('--conversation', options.conversationId.toLowerCase())
  }

  if (options.model !== undefined) {
    if (typeof options.model !== 'string' || !modelPattern.test(options.model)) {
      throw new Error('模型标识格式无效。')
    }
    args.push('--model', options.model)
  }

  if (options.effort !== undefined) {
    if (!validEfforts.has(options.effort)) {
      throw new Error('推理等级无效，仅支持 none、low、medium、high、xhigh、max。')
    }
    args.push('--effort', options.effort)
  }

  if (options.mode !== undefined) {
    if (!validModes.has(options.mode)) {
      throw new Error('权限模式无效，仅支持 plan、accept-edits、auto。')
    }
    args.push('--mode', options.mode)
  }

  if (options.sandbox === true) {
    args.push('--sandbox')
  }

  if (options.disableSlashCommands === true) {
    args.push('--disable-slash-commands')
  }

  if (!options.inputFormat) args.push('-p', prompt)
  return args
}

// 仅输出公开操作类别，不转发命令原文、文件路径或工具参数。
export function classifyAgyTool(name: unknown): {kind: AgyToolCategory; summary: string} {
  switch (name) {
    case 'read_file':
    case 'view_file':
    case 'view_file_outline':
    case 'Read':
      return {kind: 'files', summary: '读取文件'}
    case 'write_file':
    case 'write_to_file':
    case 'Write':
      return {kind: 'files', summary: '写入文件'}
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'Edit':
    case 'MultiEdit':
      return {kind: 'files', summary: '编辑文件'}
    case 'grep_search':
    case 'find_by_name':
    case 'list_dir':
    case 'search_files':
    case 'Grep':
    case 'Glob':
      return {kind: 'search', summary: '搜索项目'}
    case 'search_web':
    case 'WebSearch':
      return {kind: 'search', summary: '搜索网页'}
    case 'read_url_content':
    case 'WebFetch':
      return {kind: 'search', summary: '查看网页'}
    case 'run_command':
    case 'Bash':
    case 'PowerShell':
      return {kind: 'command', summary: '运行命令'}
    case 'invoke_subagent':
    case 'Agent':
    case 'Task':
      return {kind: 'agent', summary: '调用子会话'}
    case 'update_focus':
    case 'update_steps':
    case 'task_boundary':
    case 'TodoWrite':
      return {kind: 'plan', summary: '更新任务进度'}
    default:
      return {
        kind: 'tool',
        summary: typeof name === 'string' && (name.startsWith('mcp__') || name.startsWith('mcp_'))
          ? '调用 MCP 工具'
          : '调用工具',
      }
  }
}

function conversationIds(outer: Record<string, unknown>, payload: Record<string, unknown>) {
  return [outer.conversation_id, outer.conversationId, payload.conversation_id, payload.conversationId]
}

function readConversationId(outer: Record<string, unknown>, payload: Record<string, unknown>): {id?: string; conflict: boolean} {
  let id: string | undefined
  for (const raw of conversationIds(outer, payload)) {
    if (raw === undefined) continue
    if (!isValidAgyConversationId(raw)) return {conflict: true}
    const next = raw.toLowerCase()
    if (id && id !== next) return {conflict: true}
    id = next
  }
  return {id, conflict: false}
}

function readStepState(state: unknown): 'active' | 'done' {
  return state === 'DONE' || state === 'done' || state === 'COMPLETED' ? 'done' : 'active'
}

function readUsage(raw: unknown): AgyUsage | undefined {
  const u = asRecord(raw)
  if (!u) return undefined
  const counts = {
    inputTokens: tokenCount(u.input_tokens ?? u.inputTokens),
    outputTokens: tokenCount(u.output_tokens ?? u.outputTokens),
    totalTokens: tokenCount(u.total_tokens ?? u.totalTokens),
    cacheReadTokens: tokenCount(u.cache_read_tokens ?? u.cacheReadTokens),
    thinkingTokens: tokenCount(u.thinking_tokens ?? u.thinkingTokens),
  }
  const usage = Object.fromEntries(Object.entries(counts).filter(([,value]) => value !== undefined))
  if (Object.keys(usage).length) return usage
}

function readDurationMs(payload: Record<string, unknown>): number | undefined {
  if (typeof payload.duration_ms === 'number' && payload.duration_ms >= 0) return payload.duration_ms
  if (typeof payload.duration_seconds === 'number' && payload.duration_seconds >= 0) {
    return Math.round(payload.duration_seconds * 1000)
  }
  return undefined
}

function readToolName(payload: Record<string, unknown>): unknown {
  const toolInfo = asRecord(payload.tool_info)
  const toolObj = asRecord(payload.tool)
  return toolInfo?.name ?? toolInfo?.tool_name ?? payload.tool_name ?? toolObj?.name
}

export function createAgyStreamParser(expectedConversationId?: string, strictIdentity = false, expectedWorkspace?: string, preserveWhitespace = false) {
  let pinnedId: string | null = expectedConversationId && isValidAgyConversationId(expectedConversationId)
    ? expectedConversationId.toLowerCase()
    : null
  let model: string | null = null
  let effort: string | null = null
  let permissionMode: string | null = null
  let status: AgyStreamSnapshot['status'] = 'idle'
  let pendingApproval = false
  let usage: AgyUsage | null = null
  let invalidLines = 0
  let mismatchedConversation = false
  let initialized = false
  let resultReceived = false
  let buffer = ''

  const stepText = new Map<number, string>()
  const blockedTextSteps = new Set<number>()
  const steps = new Map<number, AgyTimelineStep>()
  let streamedText = ''
  let confirmedReply = ''

  function verifyIdentity(outer: Record<string, unknown>, payload: Record<string, unknown>, eventName: string): boolean {
    const {id: frameId, conflict} = readConversationId(outer, payload)
    if (strictIdentity && mismatchedConversation) return false
    if (conflict || (strictIdentity && (!frameId || resultReceived || (eventName === 'init' ? initialized : !initialized)))) {
      mismatchedConversation = true
      return false
    }
    if (!frameId) return true
    if (!pinnedId) {
      pinnedId = frameId
      return true
    }
    if (pinnedId !== frameId) {
      mismatchedConversation = true
      return false
    }
    return true
  }

  function processFrame(raw: unknown): AgyParsedEvent[] {
    const frame = asRecord(raw)
    if (!frame) {
      invalidLines++
      return []
    }
    if (resultReceived && !strictIdentity) return []

    // 官方格式为 {event: "init"|"step_update"|"result", <event>: {...}}
    const eventName = typeof frame.event === 'string' ? frame.event : ''
    if (eventName !== 'init' && eventName !== 'step_update' && eventName !== 'result') {
      invalidLines++
      return []
    }
    const payload = asRecord(frame[eventName])
    if (!payload) {
      invalidLines++
      return []
    }
    // Agy can report an authentication failure before creating or opening a session.
    if (strictIdentity && !initialized && !resultReceived && !mismatchedConversation &&
        eventName === 'result' && payload.status === 'ERROR' &&
        conversationIds(frame, payload).every(id => id === undefined || id === '')) {
      const rejection = classifyAgyRejection(payload.error)
      if (rejection) {
        resultReceived = true
        status = 'failed'
        return [{type: 'result', status: 'failed', deduplicated: false, rejection}]
      }
    }
    if (!verifyIdentity(frame, payload, eventName)) return []

    if (eventName === 'init') {
      initialized = true
      status = 'running'
      if (typeof payload.model === 'string' && payload.model.trim()) model = stripTerminalControl(payload.model).trim()
      if (typeof payload.effort === 'string' && payload.effort.trim()) effort = stripTerminalControl(payload.effort).trim()
      const rawMode = payload.permission_mode ?? payload.mode
      if (typeof rawMode === 'string' && rawMode.trim()) permissionMode = stripTerminalControl(rawMode).trim()
      return [{
        type: 'init',
        ...(pinnedId ? {conversationId: pinnedId} : {}),
        ...(model ? {model} : {}),
        ...(effort ? {effort} : {}),
        ...(permissionMode ? {permissionMode} : {}),
        ...(expectedWorkspace !== undefined ? {workspaceMatches: payload.cwd === expectedWorkspace} : {}),
      }]
    }

    if (eventName === 'step_update') {
      status = 'running'
      const stepIndex = typeof payload.step_index === 'number' && Number.isInteger(payload.step_index) && payload.step_index >= 0
        ? payload.step_index
        : steps.size
      const stepState = readStepState(payload.state)
      const stepType = typeof payload.step_type === 'string' ? payload.step_type : ''

      if (stepType === 'tool') {
        const tool = readToolName(payload)
        const {kind, summary} = classifyAgyTool(tool ?? (payload.subagent_info ? 'invoke_subagent' : undefined))
        steps.set(stepIndex, {stepIndex, kind, text: summary, state: stepState})
        return [{type: 'tool', stepIndex, kind, summary, state: stepState}]
      }

      if (stepType === 'approval' || stepType === 'permission_request') {
        pendingApproval = stepState !== 'done'
        return [{type: 'approval', stepIndex, message: '需在原工具处理'}]
      }

      if (stepType === 'agent_response') {
        if (blockedTextSteps.has(stepIndex)) return []
        const prev = stepText.get(stepIndex) ?? ''
        const deltaText = typeof payload.text_delta === 'string' ? stripTerminalControl(payload.text_delta) : ''
        const fullText = payload.text ?? payload.content
        if (reasoningTagPattern.test(prev + deltaText) ||
            (typeof fullText === 'string' && reasoningTagPattern.test(stripTerminalControl(fullText)))) {
          blockedTextSteps.add(stepIndex)
          return []
        }
        const deltaRaw = normalizeText(payload.text_delta)
        const fullRaw = normalizeText(fullText)
        let next = prev
        let delta = ''
        if (deltaRaw) {
          delta = deltaRaw
          next = prev + deltaRaw
        } else if (fullRaw) {
          if (fullRaw.startsWith(prev)) {
            delta = fullRaw.slice(prev.length)
            next = fullRaw
          } else if (fullRaw !== prev) {
            delta = fullRaw
            next = fullRaw
          }
        }
        stepText.set(stepIndex, next)
        if (next.trim()) {
          streamedText = next.trim()
        }
        if (!delta && stepState !== 'done') return []
        return [{type: 'text_delta', stepIndex, delta, fullText: next, state: stepState}]
      }

      // user_input / checkpoint / thinking 等步骤不透传正文
      return []
    }

    // eventName === 'result'
    resultReceived = true
    const rawStatus = typeof payload.status === 'string' ? payload.status.trim().toUpperCase() : ''
    const hasError = Boolean(payload.error) || payload.is_error === true
    const isSuccess = rawStatus === 'SUCCESS' && !hasError && !mismatchedConversation && Boolean(pinnedId)
    const isCancelled = rawStatus === 'CANCELLED' || rawStatus === 'CANCELED' || rawStatus === 'USER_CANCELED'
    const rejection = rawStatus === 'ERROR' || rawStatus === 'FAILED'
      ? classifyAgyRejection(payload.error) ?? 'rejected'
      : undefined
    const normalizedStatus: 'completed' | 'failed' | 'cancelled' = isSuccess
      ? 'completed'
      : isCancelled
        ? 'cancelled'
        : 'failed'

    const parsedUsage = readUsage(payload.usage)
    if (parsedUsage) usage = parsedUsage
    const durationMs = readDurationMs(payload)
    const numTurns = typeof payload.num_turns === 'number' && Number.isInteger(payload.num_turns) && payload.num_turns >= 0
      ? payload.num_turns
      : undefined
    pendingApproval = false

    const responseText = normalizedStatus === 'completed'
      ? normalizeText(payload.response)
      : ''

    // 状态虽为 SUCCESS 但缺少非空 response 时，不把半截输出或空结果当作正常完成。
    if (normalizedStatus === 'completed' && !responseText.trim()) {
      status = 'failed'
      confirmedReply = ''
      return [{
        type: 'result',
        ...(pinnedId ? {conversationId: pinnedId} : {}),
        status: 'failed',
        deduplicated: false,
        ...(durationMs !== undefined ? {durationMs} : {}),
        ...(numTurns !== undefined ? {numTurns} : {}),
        ...(parsedUsage ? {usage: parsedUsage} : {}),
        error: 'Antigravity CLI 未返回最终结果，请检查原会话详情。',
      }]
    }

    status = normalizedStatus
    const deduplicated = Boolean(responseText && streamedText && responseText.trim() === streamedText)
    confirmedReply = normalizedStatus === 'completed' ? (preserveWhitespace ? responseText : responseText.trim()) : ''
    const error = normalizedStatus === 'failed'
      ? 'Antigravity CLI 执行失败，请检查原会话详情。'
      : normalizedStatus === 'cancelled'
        ? 'Antigravity CLI 已取消执行。'
        : undefined

    return [{
      type: 'result',
      ...(pinnedId ? {conversationId: pinnedId} : {}),
      status: normalizedStatus,
      ...(confirmedReply ? {reply: confirmedReply} : {}),
      deduplicated,
      ...(durationMs !== undefined ? {durationMs} : {}),
      ...(numTurns !== undefined ? {numTurns} : {}),
      ...(parsedUsage ? {usage: parsedUsage} : {}),
      ...(rejection ? {rejection} : {}),
      ...(error ? {error} : {}),
    }]
  }

  function parseLine(line: string): AgyParsedEvent[] {
    const trimmed = line.trim()
    if (!trimmed) return []
    if (trimmed.length > maxLineBytes) {
      invalidLines++
      return []
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      invalidLines++
      return []
    }
    return processFrame(parsed)
  }

  return {
    get mismatchedConversation() { return mismatchedConversation },
    parseLine,
    push(chunk: string): AgyParsedEvent[] {
      buffer += chunk
      if (buffer.length > maxLineBytes) {
        buffer = ''
        invalidLines++
        return []
      }
      const events: AgyParsedEvent[] = []
      let nl = buffer.indexOf('\n')
      while (nl !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        events.push(...parseLine(line))
        nl = buffer.indexOf('\n')
      }
      return events
    },
    flush(): AgyParsedEvent[] {
      if (!buffer.trim()) {
        buffer = ''
        return []
      }
      const rest = buffer
      buffer = ''
      return parseLine(rest)
    },
    snapshot(): AgyStreamSnapshot {
      return {
        conversationId: pinnedId,
        model,
        effort,
        permissionMode,
        status,
        reply: confirmedReply,
        streamedText,
        steps: [...steps.values()].sort((a, b) => a.stepIndex - b.stepIndex),
        pendingApproval,
        usage,
        invalidLines,
        mismatchedConversation,
      }
    },
  }
}
