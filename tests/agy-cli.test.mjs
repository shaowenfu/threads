import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {
  buildAgyArgs,
  buildAgyModelsArgs,
  classifyAgyTool,
  createAgyStreamParser,
  stripTerminalControl,
} from '../packages/adapters/src/agy-cli.ts'

test('buildAgyArgs constructs safe headless args and enforces full UUID for resume', () => {
  const id = randomUUID()
  assert.deepEqual(buildAgyModelsArgs(), ['models'])
  assert.deepEqual(buildAgyArgs({
    prompt: '  检查事件解析  ',
    conversationId: id.toUpperCase(),
    model: 'gemini-4-neon',
    effort: 'medium',
    mode: 'plan',
    sandbox: true,
    disableSlashCommands: true,
  }), [
    '--output-format', 'stream-json',
    '--conversation', id.toLowerCase(),
    '--model', 'gemini-4-neon',
    '--effort', 'medium',
    '--mode', 'plan',
    '--sandbox',
    '--disable-slash-commands',
    '-p', '检查事件解析',
  ])

  // Never emits -c/--continue or --dangerously-skip-permissions
  const fresh = buildAgyArgs({prompt: '新建任务', effort: 'none'})
  assert.equal(fresh.includes('-c'), false)
  assert.equal(fresh.includes('--continue'), false)
  assert.equal(fresh.includes('--dangerously-skip-permissions'), false)

  // Rejects short prefixes, invalid models, invalid effort/mode, empty or NUL prompt
  assert.throws(() => buildAgyArgs({prompt: 'ok', conversationId: id.slice(0, 8)}))
  assert.throws(() => buildAgyArgs({prompt: 'ok', model: '--dangerously-skip-permissions'}))
  assert.throws(() => buildAgyArgs({prompt: 'ok', effort: 'ultra'}))
  assert.throws(() => buildAgyArgs({prompt: 'ok', mode: 'yolo'}))
  assert.throws(() => buildAgyArgs({prompt: '   '}))
  assert.throws(() => buildAgyArgs({prompt: 'a\0b'}))
})

test('createAgyStreamParser parses official nested init/step_update/result events and deduplicates final response', () => {
  const id = randomUUID()
  const parser = createAgyStreamParser()

  // Official nested format: outer conversation_id on init, nested conversation_id/text_delta/response/status
  const lines = [
    JSON.stringify({
      event: 'init',
      conversation_id: id,
      init: {cwd: '/private/path', tools: ['run_command', 'read_file'], permission_mode: 'request-review', model: 'gemini-4-neon', effort: 'medium'},
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {conversation_id: id, step_index: 0, state: 'DONE', step_type: 'user_input', text_delta: 'PRIVATE_PROMPT'},
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_info: {name: 'run_command', command: 'SECRET_CMD'}},
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {conversation_id: id, step_index: 1, state: 'DONE', step_type: 'tool', tool_info: {name: 'run_command', command: 'SECRET_CMD'}},
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {conversation_id: id, step_index: 2, state: 'ACTIVE', step_type: 'approval'},
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {conversation_id: id, step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: '\x1b[32m你好'},
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {conversation_id: id, step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: '，世界\n\x1b[0m'},
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {conversation_id: id, step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: '<thinking>PRIVATE_THOUGHT</thinking>'},
    }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: id,
        status: 'SUCCESS',
        response: '你好，世界\n',
        duration_seconds: 1.245,
        num_turns: 1,
        usage: {input_tokens: 150, output_tokens: 8, total_tokens: 158},
      },
    }),
  ]

  // Split across arbitrary chunk boundaries
  const payload = lines.join('\n') + '\n'
  const events = [
    ...parser.push(payload.slice(0, 130)),
    ...parser.push(payload.slice(130, 500)),
    ...parser.push(payload.slice(500)),
    ...parser.flush(),
  ]

  assert.equal(events.find(e => e.type === 'init')?.conversationId, id)
  const toolEvents = events.filter(e => e.type === 'tool')
  assert.equal(toolEvents.length, 2)
  assert.equal(toolEvents[0].summary, '运行命令')
  assert.equal(JSON.stringify(events).includes('SECRET_CMD'), false)
  assert.equal(JSON.stringify(events).includes('PRIVATE_PROMPT'), false)
  assert.equal(JSON.stringify(events).includes('PRIVATE_THOUGHT'), false)

  const approval = events.find(e => e.type === 'approval')
  assert.equal(approval?.message, '需在原工具处理')

  const result = events.find(e => e.type === 'result')
  assert.equal(result?.status, 'completed')
  assert.equal(result?.reply, '你好，世界')
  assert.equal(result?.deduplicated, true)
  assert.equal(result?.durationMs, 1245)
  assert.equal(result?.numTurns, 1)

  const snap = parser.snapshot()
  assert.equal(snap.conversationId, id)
  assert.equal(snap.model, 'gemini-4-neon')
  assert.equal(snap.effort, 'medium')
  assert.equal(snap.permissionMode, 'request-review')
  assert.equal(snap.status, 'completed')
  assert.equal(snap.reply, '你好，世界')
  assert.equal(snap.steps.length, 1)
  assert.deepEqual(snap.steps[0], {stepIndex: 1, kind: 'command', text: '运行命令', state: 'done'})
  assert.deepEqual(snap.usage, {inputTokens: 150, outputTokens: 8, totalTokens: 158})
  assert.equal(snap.pendingApproval, false)
  assert.equal(snap.invalidLines, 0)
  assert.equal(snap.mismatchedConversation, false)
})

test('createAgyStreamParser never promotes partial stream or error/cancelled result into a confirmed reply', () => {
  const id = randomUUID()

  // 1. Partial stream ending without result event keeps confirmed reply empty
  const partial = createAgyStreamParser(id)
  partial.parseLine(JSON.stringify({event: 'init', init: {permission_mode: 'auto'}}))
  partial.parseLine(JSON.stringify({
    event: 'step_update',
    step_update: {conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '半截输出'},
  }))
  assert.equal(partial.snapshot().status, 'running')
  assert.equal(partial.snapshot().streamedText, '半截输出')
  assert.equal(partial.snapshot().reply, '')

  // 2. ERROR result after streamed text must not report partial text as reply and must sanitize error
  const errored = createAgyStreamParser(id)
  errored.parseLine(JSON.stringify({
    event: 'step_update',
    step_update: {conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '出错前文字'},
  }))
  const errEvents = errored.parseLine(JSON.stringify({
    event: 'result',
    result: {conversation_id: id, status: 'ERROR', response: '出错前文字', error: 'SECRET_STACK_TRACE'},
  }))
  assert.equal(errEvents.length, 1)
  assert.equal(errEvents[0].status, 'failed')
  assert.equal(errEvents[0].reply, undefined)
  assert.equal(errEvents[0].error.includes('SECRET_STACK_TRACE'), false)
  assert.equal(errored.snapshot().reply, '')
  assert.equal(errored.snapshot().status, 'failed')

  // 3. SUCCESS with empty response must fail rather than promote streamed text
  const emptySuccess = createAgyStreamParser(id)
  emptySuccess.parseLine(JSON.stringify({
    event: 'step_update',
    step_update: {conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '仅流式半截'},
  }))
  const emptyRes = emptySuccess.parseLine(JSON.stringify({
    event: 'result',
    result: {conversation_id: id, status: 'SUCCESS', response: '   '},
  }))
  assert.equal(emptyRes[0].status, 'failed')
  assert.equal(emptySuccess.snapshot().reply, '')
})

test('createAgyStreamParser rejects mismatched conversation_id, flat legacy frames, and noise', () => {
  const expected = randomUUID()
  const foreign = randomUUID()
  const parser = createAgyStreamParser(expected)

  assert.deepEqual(parser.parseLine('not json at all'), [])
  // Flat legacy {type: ...} without official event wrapper is rejected as invalid
  assert.deepEqual(parser.parseLine(JSON.stringify({type: 'result', conversation_id: expected, status: 'SUCCESS', response: 'LEGACY'})), [])
  // Foreign conversation_id is ignored and marks mismatch
  assert.deepEqual(parser.parseLine(JSON.stringify({
    event: 'result',
    result: {conversation_id: foreign, status: 'SUCCESS', response: 'FOREIGN'},
  })), [])
  // Conflicting outer vs inner conversation_id is rejected
  assert.deepEqual(parser.parseLine(JSON.stringify({
    event: 'init',
    conversation_id: expected,
    init: {conversation_id: foreign},
  })), [])

  const snap = parser.snapshot()
  assert.equal(snap.conversationId, expected)
  assert.equal(snap.mismatchedConversation, true)
  assert.equal(snap.invalidLines, 2)
  assert.equal(snap.reply, '')
  assert.equal(stripTerminalControl('\x1b[31merr\x1b[0m\x07'), 'err')
  assert.deepEqual(classifyAgyTool('mcp_threads_whoami'), {kind: 'tool', summary: '调用 MCP 工具'})
})
