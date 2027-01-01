// Private coordinator commands. Task text is read from stdin, never argv.
import {randomUUID} from 'node:crypto'
import {callBridgeRpc,defaultBridgeSocketPath} from '../../../packages/adapters/src/antigravity-session.ts'
import {readStdinText} from './child.ts'

type Brief = {
  mode:'create'|'work'
  plan?:unknown
  tasks:{status:string;requirement:string;summary:string;evidence?:string}[]
  contexts?:{name:string;version:number}[]
  inbox:{delivery:string}[]
  changes:{kind:string}[]
  next:number
  seq:number
  more:boolean
}

// Keep the Coordinator's context focused on open work. Older items are still
// accessible on the board and by task ID. Fetch event history only on request.
function summary(brief:Brief,incremental:boolean,offset:number) {
  const {tasks,inbox,changes,seq,next,more}=brief
  const counts:Record<string,number>={}
  for (const task of tasks) counts[task.status]=(counts[task.status] ?? 0)+1
  const open=tasks.filter(task=>task.status!=='accepted')
  const pending=inbox.filter(item=>item.delivery!=='answered')
  const size=12
  const preview=(s?:string)=>s && s.length>160?s.slice(0,160).toWellFormed()+'…':s
  const compact=({requirement,summary,evidence,...task}:Brief['tasks'][number])=>({
    ...task,requirement:preview(requirement),summary:preview(summary),evidence:preview(evidence)})
  const contexts=brief.contexts??[]
  const nextOffset=offset+size
  return {seq,mode:brief.mode,plan:brief.plan,counts,
    contexts:contexts.slice(offset,nextOffset).map(({name,version})=>({name,version})),
    tasks:open.slice(offset,nextOffset).map(compact),
    recentlyAccepted:tasks.filter(task=>task.status==='accepted').slice(0,3).map(compact),
    inbox:pending.slice(offset,nextOffset),answeredNotices:inbox.length-pending.length,
    ...(Math.max(open.length,pending.length,contexts.length)>nextOffset?{nextOffset}:{}),
    ...(incremental?{changes,next,more}:{})}
}

const [action,subject,...args] = process.argv.slice(2)
function flag(name:string) {
  const i=args.indexOf(name)
  if(i<0) return false
  args.splice(i,1)
  return true
}
function option(name:string) {
  const i=args.indexOf(name)
  if(i<0) return
  if(!args[i+1] || args[i+1].startsWith('--')) throw Error('请为 '+name+' 指定值。')
  return args.splice(i,2)[1]
}
const coordinatorId = process.env.CODEX_THREAD_ID
const requestId = process.env.THREADS_REQUEST_ID || randomUUID()
try {
  if (!coordinatorId) throw Error('请通过已绑定的 Coordinator 操作。')
  if (!['start','follow','result','evidence','capabilities','cancel','archive','restore','state','resolve','list','brief','task','context','publish','revise','review','plan','develop','verify'].includes(action) ||
      !['list','brief','capabilities'].includes(action) && !subject) {
    throw Error('team.ts start TITLE [--agy|--codex] [--workspace|--research] [--acceptance PATH] [--test node|npm] [MODEL] [EFFORT] [--context NAME VERSION] [--ask THREAD] | follow THREAD [TASK VERSION] [--context NAME VERSION] [--ask THREAD] | publish NAME PREVIOUS_VERSION | context NAME [VERSION] | capabilities | evidence MESSAGE | cancel MESSAGE | result MESSAGE | state THREAD idle|waiting_user|waiting_peer|blocked | archive THREAD | restore THREAD | resolve THREAD MESSAGE [account|interrupted] | list | brief [AFTER] [OFFSET] | plan PREVIOUS_VERSION | develop BASE | verify BATCH | task TASK | revise TASK VERSION | review TASK VERSION MESSAGE accept|return')
  }
  const method = ['result','list','brief','task','context','evidence','capabilities'].includes(action) ? 'threads/'+action : 'team/'+action
  const params:Record<string,unknown> = {coordinatorId,requestId}
  if(action==='list') params.details=true
  if(action==='state') {
    if(args.length!==1) throw Error('team.ts state THREAD idle|waiting_user|waiting_peer|blocked，等待或受阻的原因从标准输入提供。')
    params.state=args[0]
    if(args[0]!=='idle') params.reason=await readStdinText()
  }
  if (action==='start'||action==='follow') {
    const ask=args.indexOf('--ask')
    if (ask>=0) {
      if (!args[ask+1] || args[ask+1].startsWith('--')) throw Error('请在 --ask 后指定另一位成员。')
      params.askPeer=args.splice(ask,2)[1]
    }
    const flag=args.indexOf('--context')
    if (flag>=0) {
      if (flag+3!==args.length) throw Error('请在命令末尾指定 --context 资料名 版本。')
      params.context={name:args[flag+1],version:Number(args[flag+2])}
      args.splice(flag)
    }
  }
  if (action==='resolve') Object.assign(params,{messageId:process.argv[4],reason:process.argv[5] || 'interrupted'})
  const offset=Number(args[0]??0)
  if (action==='brief') {
    if (!Number.isSafeInteger(offset)||offset<0||args.length>1) throw Error('请核对简报偏移量。')
    params.after=Number(subject ?? 0)
    if(subject!==undefined && !args.length) params.delta=true
  }
  else if (action==='develop') {
    const {members,context}=JSON.parse(await readStdinText())
    Object.assign(params,{base:subject,members,context})
  }
  else if (action==='verify') params.batchId=subject
  else if (action==='plan') {
    params.version=Number(subject)
    params.plan=JSON.parse(await readStdinText())
  }
  else if (action==='context'||action==='publish') {
    if (args.length>1 || action==='publish' && !args[0]) throw Error('请核对资料名与版本。')
    params.name=subject
    if (args.length) params.version=Number(args[0])
  }
  else if (action==='task') params.taskId=subject
  else if (action==='revise' || action==='review') {
    Object.assign(params,{taskId:subject,version:Number(process.argv[4])})
    if (action==='review') Object.assign(params,{messageId:process.argv[5],verdict:process.argv[6]})
  }
  else if (action==='start') {
    const agy=flag('--agy'),codex=flag('--codex')
    if(agy && codex) throw Error('请选择一个 Agent。')
    if(flag('--workspace')) params.execution='workspace'
    if(flag('--research')) {
      if(params.execution) throw Error('只读调研和开发只能选择一种。')
      params.execution='research'
    }
    params.acceptanceScript=option('--acceptance')
    params.projectTest=option('--test')
    const [model=agy||codex?'default':'sonnet',effort=agy||codex?'default':'medium'] = args
    if (args.length>2) throw Error('请检查模型和推理等级。')
    Object.assign(params,{title:subject,model,effort,provider:codex?'codex-cli':agy?'agy-cli':'claude-cli'})
  }
  else if (['result','cancel','evidence'].includes(action)) params.messageId = subject
  else if (subject) params.threadId = subject
  if (action==='follow' && args.length) {
    if (args.length!==2) throw Error('请同时指定重派任务编号和版本。')
    Object.assign(params,{taskId:args[0],version:Number(args[1])})
  }
  if (['start','follow','revise','review','publish'].includes(action)) params.text = await readStdinText()
  const data = await callBridgeRpc(process.env.THREADS_BRIDGE_SOCKET || defaultBridgeSocketPath(),method,params,action==='verify'?30000:undefined)
  if (!data) throw Error('没有找到这条派发记录。')
  console.log(JSON.stringify(action==='brief' && !params.delta?summary(data as Brief,subject!==undefined,offset):data))
} catch (error) {
  console.error(error instanceof Error ? error.message : '无法联系工作台。')
  if (['start','follow','state','revise','review','publish','plan','develop','verify'].includes(action)) console.error('核对请求时请复用 THREADS_REQUEST_ID='+requestId)
  process.exitCode=1
}
