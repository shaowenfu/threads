// Private coordinator commands. Task text is read from stdin, never argv.
import {randomUUID} from 'node:crypto'
import {callBridgeRpc,defaultBridgeSocketPath} from '../../../packages/adapters/src/antigravity-session.ts'
import {readStdinText} from './child.ts'

type Brief = {
  tasks:{status:string}[]
  inbox:{delivery:string}[]
  changes:{kind:string}[]
  next:number
  seq:number
  more:boolean
}

// Keep the Coordinator's context focused on open work. Older items are still
// accessible on the board and by task ID. Fetch event history only on request.
function summary(brief:Brief,incremental:boolean) {
  const {tasks,inbox,changes,seq,next,more}=brief
  const counts:Record<string,number>={}
  for (const task of tasks) counts[task.status]=(counts[task.status] ?? 0)+1
  const open=tasks.filter(task=>task.status!=='accepted')
  const pending=inbox.filter(item=>item.delivery!=='answered')
  return {seq,counts,tasks:open,recentlyAccepted:tasks.filter(task=>task.status==='accepted').slice(0,3),
    inbox:pending,answeredNotices:inbox.length-pending.length,
    ...(incremental?{changes,next,more}:{})}
}

const [action,subject,...args] = process.argv.slice(2)
const agy = action==='start' && args[0]==='--agy'
if (agy) args.shift()
const [model=agy?'default':'sonnet',effort=agy?'default':'medium'] = args
const coordinatorId = process.env.CODEX_THREAD_ID
const requestId = process.env.THREADS_REQUEST_ID || randomUUID()
try {
  if (!coordinatorId) throw Error('请通过已绑定的 Coordinator 操作。')
  if (!['start','follow','result','archive','restore','resolve','list','brief','task','revise','review'].includes(action) ||
      !['list','brief'].includes(action) && !subject) {
    throw Error('team.ts start TITLE [--agy] [MODEL] [EFFORT] | follow THREAD [TASK VERSION] | result MESSAGE | archive THREAD | restore THREAD | resolve THREAD MESSAGE [account|interrupted] | list | brief [AFTER] | task TASK | revise TASK VERSION | review TASK VERSION MESSAGE accept|return')
  }
  const method = ['result','list','brief','task'].includes(action) ? 'threads/'+action : 'team/'+action
  const params:Record<string,unknown> = {coordinatorId,requestId}
  if (action==='resolve') Object.assign(params,{messageId:process.argv[4],reason:process.argv[5] || 'interrupted'})
  if (action==='brief') params.after=Number(subject ?? 0)
  else if (action==='task') params.taskId=subject
  else if (action==='revise' || action==='review') {
    Object.assign(params,{taskId:subject,version:Number(process.argv[4])})
    if (action==='review') Object.assign(params,{messageId:process.argv[5],verdict:process.argv[6]})
  }
  else if (action==='start') {
    if (args.length>2) throw Error('请检查模型和推理等级。')
    Object.assign(params,{title:subject,model,effort,provider:agy?'agy-cli':'claude-cli'})
  }
  else if (action==='result') params.messageId = subject
  else if (subject) params.threadId = subject
  if (action==='follow' && process.argv[4]) Object.assign(params,{taskId:process.argv[4],version:Number(process.argv[5])})
  if (['start','follow','revise','review'].includes(action)) params.text = await readStdinText()
  const data = await callBridgeRpc(process.env.THREADS_BRIDGE_SOCKET || defaultBridgeSocketPath(),method,params)
  if (!data) throw Error('没有找到这条派发记录。')
  console.log(JSON.stringify(action==='brief'?summary(data as Brief,subject!==undefined):data))
} catch (error) {
  console.error(error instanceof Error ? error.message : '无法联系工作台。')
  if (['start','follow','revise','review'].includes(action)) console.error('核对请求时请复用 THREADS_REQUEST_ID='+requestId)
  process.exitCode=1
}
