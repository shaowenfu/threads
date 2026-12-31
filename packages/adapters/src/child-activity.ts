import {closeSync, constants, fstatSync, openSync, readSync, realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {threadsMessageId} from '../../protocol/src/antigravity.ts'

export type ChildTurn = {
  provider:'claude'|'antigravity'; path:string; sessionId:string; messageId:string; turnId:string|null
}
export type ActivityRoots = {claudeProjects:string; antigravityBrain:string}
export type ChildStep = {
  kind:'commentary'|'files'|'search'|'command'|'tool'|'agent'|'plan'
  text:string
}
type RecordLine = {
  type?:string; sessionId?:string; cwd?:string; promptId?:string; turnPromptId?:string
  entrypoint?:string; isSidechain?:boolean; isMeta?:boolean; isCompactSummary?:boolean
  message?:{content?:unknown; stop_reason?:string}
  content?:string; tool_calls?:unknown[]
}
const maxRead = 2*1024*1024

// Only public categories are exposed. Never forward command lines, parameters,
// response bodies, thinking blocks or arbitrary tool names from the transcript.
function tool(name:unknown):ChildStep {
  switch (name) {
    case 'Read': case 'read_file': case 'view_file': case 'view_file_outline': return {kind:'files',text:'读取文件'}
    case 'Write': case 'write_file': case 'write_to_file': return {kind:'files',text:'写入文件'}
    case 'Edit': case 'MultiEdit': case 'edit_file': case 'replace_file_content': case 'multi_replace_file_content':
      return {kind:'files',text:'编辑文件'}
    case 'Grep': case 'Glob': case 'find_by_name': case 'grep_search': case 'list_dir': case 'search_files':
      return {kind:'search',text:'搜索项目'}
    case 'WebSearch': case 'search_web': return {kind:'search',text:'搜索网页'}
    case 'WebFetch': case 'read_url_content': return {kind:'search',text:'查看网页'}
    case 'Bash': case 'PowerShell': case 'run_command': return {kind:'command',text:'运行命令'}
    case 'Agent': case 'Task': case 'invoke_subagent': return {kind:'agent',text:'调用子会话'}
    case 'TodoWrite': case 'update_focus': case 'update_steps': case 'task_boundary': return {kind:'plan',text:'更新任务进度'}
    default: return {kind:'tool',text:typeof name === 'string' && name.startsWith('mcp__') ? '调用 MCP 工具' : '调用工具'}
  }
}
function createReader(turn:ChildTurn,file:string) {
  let inode = 0, offset = 0, matched = false, ended = false
  let steps:ChildStep[] = []
  let lastTool = '', count = 0
  function add(step:ChildStep) {
    if (step.kind !== 'commentary' && lastTool === step.text && steps.length) {
      steps[steps.length-1] = {...step,text:step.text+' × '+ ++count}
      return
    }
    lastTool = step.kind === 'commentary' ? '' : step.text
    count = 1
    steps.push(step)
    if (steps.length > 100) steps.shift()
  }
  function note(value:unknown) {
    if (typeof value !== 'string' || !value.trim() || /<\/?(?:think(?:ing)?|analysis|system[-_]reminder)\b/iu.test(value)) return
    add({kind:'commentary',text:value.trim().slice(0,2000)})
  }
  function boundary(matches:boolean) {
    if (matched && !matches) ended = true
    if (matches) matched = true
  }
  function accept(entry:RecordLine) {
    if (turn.provider === 'antigravity') {
      if (entry.type === 'USER_INPUT' || entry.type === 'SYSTEM_MESSAGE') {
        const id = typeof entry.content === 'string' && threadsMessageId(entry.content)
        if (entry.type === 'USER_INPUT' || id) boundary(id === turn.messageId)
      } else if (matched && entry.type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls) && entry.tool_calls.length) {
        note(entry.content)
        for (const call of entry.tool_calls) add(tool((call as {name?:unknown})?.name))
      }
      return
    }
    if (entry.isSidechain) return
    if (entry.sessionId !== turn.sessionId || (entry.cwd && entry.cwd !== turn.path) ||
        (entry.entrypoint && entry.entrypoint !== 'claude-desktop-3p')) {
      if (matched && (entry.type === 'user' || entry.type === 'assistant')) ended = true
      return
    }
    const blocks = Array.isArray(entry.message?.content) ? entry.message.content : []
    if (entry.type === 'user') {
      if (blocks.length && blocks.every(block=>block?.type === 'tool_result')) return
      boundary(!!turn.turnId && (entry.promptId ?? entry.turnPromptId) === turn.turnId)
    } else if (matched && entry.type === 'assistant' && !entry.isMeta && !entry.isCompactSummary) {
      // The final response belongs to Stop. Only show text accompanying tool work.
      if (entry.turnPromptId && entry.turnPromptId !== turn.turnId) { ended = true; return }
      const working = entry.message?.stop_reason === 'tool_use' || blocks.some(block=>block?.type==='tool_use')
      for (const block of blocks) {
        if (working && block?.type === 'text') note(block.text)
        if (block?.type === 'tool_use') add(tool(block.name))
      }
    }
  }

  return function sample() {
    if (ended) return
    let fd
    try {
      fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      const info = fstatSync(fd)
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
          realpathSync('/proc/self/fd/'+fd) !== file) return
      if (info.ino !== inode || offset > info.size || info.size-offset > maxRead) {
        inode = info.ino
        offset = Math.max(0,info.size-maxRead)
        matched = false
        steps = []
      }
      if (offset === info.size) return
      const buffer = Buffer.alloc(info.size-offset)
      const length = readSync(fd,buffer,0,buffer.length,offset)
      // Process complete JSONL records only. An interrupted write stays on disk
      // for the next sample. Never carry a match over a damaged record.
      const end = buffer.subarray(0,length).lastIndexOf(10)
      if (end < 0) return
      offset += end+1
      for (const line of buffer.toString('utf8',0,end).split('\n')) {
        if (ended) break
        if (!line.trim()) continue
        try { accept(JSON.parse(line)) }
        catch { if (matched) ended = true }
      }
      if (matched && steps.length) return steps
    } catch {
      // Live logs are optional. Missing or rotating logs never block delivery.
    } finally { if (fd !== undefined) closeSync(fd) }
  }
}

export function createChildActivityReader(roots:ActivityRoots = {
  claudeProjects:join(process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude'),'projects'),
  antigravityBrain:join(homedir(),'.gemini','antigravity','brain'),
}) {
  const readers = new Map<string,ReturnType<typeof createReader>>()
  return (turns:ChildTurn[],save:(turn:ChildTurn,steps:ChildStep[])=>void) => {
    const active = new Set(turns.map(t=>t.messageId))
    for (const id of readers.keys()) if (!active.has(id)) readers.delete(id)
    for (const turn of turns) {
      if (!/^[a-f0-9-]{36}$/iu.test(turn.sessionId)) continue
      let sample = readers.get(turn.messageId)
      if (!sample) {
        const file = turn.provider === 'claude'
          ? join(roots.claudeProjects,turn.path.replace(/[^a-z0-9]/giu,'-'),turn.sessionId+'.jsonl')
          : join(roots.antigravityBrain,turn.sessionId,'.system_generated','logs','transcript.jsonl')
        sample = createReader(turn,file)
        readers.set(turn.messageId,sample)
      }
      const steps = sample()
      if (steps) save(turn,steps)
    }
  }
}
