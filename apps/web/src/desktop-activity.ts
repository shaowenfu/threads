import type {Call} from './codex-desktop.ts'

type Step = {
  kind:'commentary'|'command'|'files'|'tool'|'agent'|'context'|'image'|'search'|'plan'
  text:string
  imagePath?:string
}
export type Activity = {
  status:'running'|'completed'|'interrupted'|'failed'|'unconfirmed'
  startedAt:number
  completedAt:number|null
  steps:Step[]
}
export type TurnInfo = {
  id:string; status?:string; startedAt?:number; completedAt?:number|null; durationMs?:number|null
}
type Item = {
  type:string; id:string; phase?:string; text?:string; kind?:string; status?:string
  commandActions?:{type:string; path?:string; name?:string}[]
  changes?:{path:string}[]; path?:string; agentPath?:string; appContext?:{appName?:string}
}
type Page = {data:{turnId:string;item:Item}[]; nextCursor?:string|null}

// Only public commentary and typed operation summaries cross this boundary.
// Never copy arbitrary item fields, arguments, command output or reasoning.
function summarize() {
  const steps:Step[] = []
  const read = new Set<string>(), edited = new Set<string>(), apps = new Set<string>()
  let commands = 0, searches = 0, web = 0, tools = 0, failures = 0
  function flush() {
    const parts = []
    if (apps.size) parts.push('使用了 ' + [...apps].join('、'))
    if (tools) parts.push(`调用了 ${tools} 次工具`)
    if (edited.size) parts.push(`编辑了 ${edited.size} 个文件`)
    if (read.size) parts.push(`读取了 ${read.size} 个文件`)
    if (searches) parts.push(`搜索文件 ${searches} 次`)
    if (web) parts.push(`搜索网页 ${web} 次`)
    if (commands) parts.push(`运行了 ${commands} 条命令`)
    if (failures) parts.push(`${failures} 项操作失败`)
    if (parts.length) {
      const kind = apps.size || tools ? 'tool' : edited.size || read.size ? 'files' : searches || web ? 'search' : 'command'
      steps.push({kind,text:parts.join('，')})
    }
    read.clear()
    edited.clear()
    apps.clear()
    commands = searches = web = tools = failures = 0
  }
  function add(step:Step) {
    flush()
    steps.push(step)
  }
  function accept(item:Item) {
    switch (item.type) {
      case 'agentMessage':
        if (item.phase === 'commentary' && item.text?.trim()) add({kind:'commentary',text:item.text})
        break
      case 'commandExecution': {
        if (item.status === 'failed') failures++
        const actions = item.commandActions ?? []
        if (!actions.length || actions.some(a=>!['read','search','listFiles'].includes(a.type))) commands++
        for (const a of actions) {
          if (a.type === 'read') read.add(a.path || a.name || item.id)
          if (a.type === 'search' || a.type === 'listFiles') searches++
        }
        break
      }
      case 'fileChange':
        if (item.status === 'failed' || item.status === 'declined') failures++
        else for (const change of item.changes ?? []) edited.add(change.path)
        break
      case 'mcpToolCall':
      case 'dynamicToolCall': {
        const name = item.appContext?.appName
        if (name && /^[\p{L}\p{N} .&_-]{1,48}$/u.test(name)) apps.add(name)
        else tools++
        if (item.status === 'failed') failures++
        break
      }
      case 'webSearch': web++; break
      case 'imageView': add({kind:'image',text:'查看了图片',imagePath:item.path}); break
      case 'imageGeneration': add({kind:'image',text:'生成图片'}); break
      case 'contextCompaction': add({kind:'context',text:'已压缩对话上下文'}); break
      case 'plan': add({kind:'plan',text:'更新了计划'}); break
      case 'subAgentActivity': {
        const label = new Map([['started','已启动'],['completed','已完成'],['failed','执行失败'],
          ['interrupted','已停止'],['closed','已关闭']]).get(item.kind ?? '')
        const slug = item.agentPath?.split('/').at(-1)
        const name = slug && /^[\p{L}\p{N}_-]{1,48}$/u.test(slug) ? ' '+slug.replaceAll('_',' ')+' ' : ''
        if (label) add({kind:'agent',text:'子会话'+name+label})
        break
      }
    }
  }
  return {accept,finish(){ flush(); return steps }}
}

export async function readActivity(rpc:Call, threadId:string, turn:TurnInfo, latest:boolean, previous?:Activity) {
  if (!turn.status || !turn.startedAt) return
  // A second Desktop process can report the owner's active turn as interrupted.
  const running = turn.status === 'inProgress' ||
    (latest && turn.status === 'interrupted' && !turn.completedAt)
  const status = running ? 'running' : turn.status
  if (status !== 'running' && status !== 'completed' && status !== 'interrupted' && status !== 'failed') return
  if (status !== 'running' && previous?.status === status) return
  const startedAt = turn.startedAt * 1000
  const completedAt = running ? null : turn.durationMs != null ? startedAt + turn.durationMs :
    turn.completedAt ? turn.completedAt * 1000 : null
  const summary = summarize()
  const seen = new Set<string>()
  let cursor:string|null|undefined
  try {
    do {
      const page:Page = await rpc('thread/items/list',{
        threadId,turnId:turn.id,sortDirection:'asc',limit:100,cursor,
        deferImages:true,deferOutput:{commandExecution:true,mcpToolCall:true}
      })
      for (const {turnId,item} of page.data) {
        if (turnId !== turn.id || !item.id || seen.has(item.id)) continue
        seen.add(item.id)
        summary.accept(item)
      }
      if (page.nextCursor && page.nextCursor === cursor) throw Error('重复的分页位置')
      cursor = page.nextCursor
    } while (cursor)
  } catch {
    // Optional details must not block the message or leave a finished timer running.
    if (!previous || running) return
    return {status,startedAt,completedAt,steps:previous.steps} satisfies Activity
  }
  return {status,startedAt,completedAt,steps:summary.finish()} satisfies Activity
}
