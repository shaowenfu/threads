import {randomUUID,createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {ClaudeFailure,claudeModels,claudeEfforts,type RunClaude,type ClaudeRun} from '../../../packages/adapters/src/claude-cli.ts'
import {AgyFailure,runAgy,type RunAgy} from '../../../packages/adapters/src/agy-run.ts'
import {buildAgyArgs,isValidAgyConversationId,type AgyEffort} from '../../../packages/adapters/src/agy-cli.ts'
import {WorkbenchError, readId, readText} from './workbench-store.ts'
import type {Activity} from './desktop-activity.ts'
import {contextRef} from './shared-context.ts'
import {retrySpec,type projectBrief} from './project-brief.ts'

export type CliProvider = 'claude-cli'|'agy-cli'
export function isCliProvider(provider:unknown):provider is CliProvider {
  return provider==='claude-cli' || provider==='agy-cli'
}

type Task = ClaudeRun & {provider:CliProvider;threadId:string;messageId:string;projectId:string}
type Owner = {projectId:string;path:string}
type Member = {id:string;provider:CliProvider;sessionId:string;model:string;effort:string;status:string;confirmed:number}
type Params = Record<string,unknown>

export function settings(model:unknown,effort:unknown,provider:unknown='claude-cli') {
  if (!isCliProvider(provider)) throw new WorkbenchError(400,'不支持此 CLI。')
  if (provider==='agy-cli') {
    if (typeof model!=='string'||typeof effort!=='string') throw new WorkbenchError(400,'请选择 Antigravity 模型和推理等级。')
    try {
      buildAgyArgs({prompt:'check',model:model==='default'?undefined:model,effort:effort==='default'?undefined:effort as AgyEffort})
    } catch {
      throw new WorkbenchError(400,'请检查 Antigravity 模型和推理等级。')
    }
    return {model,effort}
  }
  if (typeof model!=='string' || !claudeModels.includes(model) || typeof effort!=='string' || !claudeEfforts.includes(effort)) {
    throw new WorkbenchError(400,'请选择支持的 Claude 模型和推理等级。')
  }
  return {model,effort}
}

// Bindings, timeline, activity, request receipts and answers stay in the shared
// workbench. Only managed CLI members have launch settings and a fixed owner.
export function cliTasks(db:DatabaseSync, transaction:<T>(fn:()=>T)=>T,
    createThread:(projectId:string,title:string)=>string,
    record:(projectId:string,threadId:string|null,kind:'message'|'done'|'reopened',text:string)=>string,
    brief:ReturnType<typeof projectBrief>) {
  const bump = ()=>db.exec('UPDATE state SET version=version+1')
  const owner = db.prepare(`SELECT p.id AS projectId,p.path FROM projects p JOIN coordinators c ON p.id=c.project_id
    WHERE c.session_id=?`)
  const member = db.prepare(`SELECT t.id,t.status,b.provider,b.session_id AS sessionId,x.model,x.effort,x.confirmed FROM cli_members x
    JOIN child_bindings b ON b.thread_id=x.thread_id AND b.provider IN ('claude-cli','agy-cli')
    JOIN threads t ON t.id=x.thread_id WHERE x.coordinator_id=? AND t.project_id=? AND t.id=?`)
  const busy = db.prepare("SELECT 1 FROM deliveries WHERE session_id=? AND delivery='running'")
  const pending = db.prepare("SELECT provider FROM deliveries WHERE message_id=? AND provider IN ('claude-cli','agy-cli') AND delivery='running'")
  const blocked = db.prepare("SELECT delivery FROM deliveries WHERE session_id=? ORDER BY rowid DESC LIMIT 1")
  function requireMember(coordinator:string,project:string,id:string) {
    const row = member.get(coordinator,project,id) as Member|undefined
    if (!row) throw new WorkbenchError(403,'此子会话不属于当前 Coordinator。')
    return row
  }
  function finish(id:string, state:'answered'|'unknown'|'failed', reply?:string, failure?:ClaudeFailure|AgyFailure) {
    return transaction(()=>{
      const target=pending.get(id)
      if (!target) return false
      const m = db.prepare('SELECT project_id,thread_id FROM messages WHERE id=?').get(id)!
      const replyId = reply ? record(String(m.project_id),String(m.thread_id),'message',reply) : null
      const error = state==='unknown' ? '任务中断，结果待核对。未自动重发。'
        : state==='failed' ? (failure?.message ?? (target.provider==='agy-cli'?'未确认 Antigravity CLI 返回结果，请检查安装、登录或模型。':'未确认 Claude Code 返回结果。请检查安装、登录、模型或权限。')) : null
      db.prepare('UPDATE deliveries SET delivery=?,reply_id=?,error=? WHERE message_id=?').run(state,replyId,error,id)
      db.prepare('UPDATE child_activity SET status=?,completed_at=? WHERE message_id=?')
        .run(reply?'completed':state==='unknown'?'unconfirmed':'failed',Date.now(),id)
      bump()
      return true
    })
  }
  return {
    finish,
    recover() {
      // Run once after acquiring the workbench's private socket, never on a reader opening the DB.
      for (const {message_id} of db.prepare("SELECT message_id FROM deliveries WHERE provider IN ('claude-cli','agy-cli') AND delivery='running'").all()) {
        finish(String(message_id),'unknown')
      }
    },
    // agy allocates an identity only after launch. Replace the provisional
    // key on the binding and its one delivery in the same transaction.
    identify(task:Task,nativeId:string) {
      if (!isValidAgyConversationId(nativeId)) throw Error('Invalid Antigravity conversation ID')
      const id=nativeId.toLowerCase()
      return transaction(()=>{
        const row=db.prepare(`SELECT b.session_id,x.confirmed FROM child_bindings b
          JOIN cli_members x ON x.thread_id=b.thread_id
          JOIN messages m ON m.thread_id=b.thread_id JOIN deliveries d ON d.message_id=m.id
          WHERE b.thread_id=? AND m.id=? AND d.session_id=b.session_id AND b.provider='agy-cli'
            AND d.provider=b.provider AND d.delivery='running'`).get(task.threadId,task.messageId)
        if (!row || (task.resume || row.confirmed ? row.session_id!==id : row.session_id!==task.sessionId)) {
          throw Error('Antigravity identity mismatch')
        }
        if (!row.confirmed) {
          if (db.prepare('SELECT 1 FROM deliveries WHERE session_id=?').get(id)) throw Error('Duplicate session')
          db.prepare('UPDATE child_bindings SET session_id=? WHERE thread_id=?').run(id,task.threadId)
          db.prepare('UPDATE deliveries SET session_id=? WHERE message_id=?').run(id,task.messageId)
          db.prepare('UPDATE cli_members SET confirmed=1 WHERE thread_id=?').run(task.threadId)
          bump()
        }
      })
    },
    progress(task:Task, steps:Activity['steps'], confirmed:boolean) {
      return transaction(()=>{
        if (!pending.get(task.messageId)) return false
        if (confirmed && task.provider==='claude-cli') db.prepare('UPDATE cli_members SET confirmed=1 WHERE confirmed=0 AND thread_id=?').run(task.threadId)
        db.prepare('UPDATE child_activity SET steps=? WHERE message_id=?').run(JSON.stringify(steps),task.messageId)
        bump()
        return true
      })
    },
    request(op:string,p:Params):{receipt:Record<string,unknown>;task?:Task} {
      return transaction(()=>{
        const coordinator = readId(p.coordinatorId,'Coordinator')
        const matches = owner.all(coordinator) as Owner[]
        if (matches.length!==1 || !matches[0].path) throw new WorkbenchError(403,'需要唯一、已绑定的本地项目。')
        const {projectId,path} = matches[0]
        const requestId = readId(p.requestId,'请求编号')
        const id = op==='start' ? '' : readId(p.threadId,'子会话')
        const text = op==='start' || op==='follow' ? readText(p.text,'任务',32000) : ''
        const title = op==='start' ? readText(p.title,'任务名称',120) : ''
        const agy=op==='start' && p.provider==='agy-cli'
        const launch = op==='start' ? settings(p.model,p.effort,p.provider) : null
        const resolution = op==='resolve' ? readId(p.messageId,'派发编号') : null
        const account = !!resolution && p.reason==='account'
        const retry=retrySpec(p), ref=contextRef(p.context)
        if (ref && !text) throw new WorkbenchError(400,'只能在派发任务时指定资料。')
        if (retry && op!=='follow') throw new WorkbenchError(400,'请使用 follow 重派。')
        const fingerprint = createHash('sha256').update(JSON.stringify(['cli',coordinator,projectId,op,id,text,title,launch,
          ...(ref?[ref]:[]),...(agy?['agy-cli']:[]),...(retry?[retry]:[]),...(resolution?[resolution,account]:[])])).digest('hex')
        const prior = db.prepare('SELECT fingerprint,result_id FROM receipts WHERE request_id=?').get(requestId)
        if (prior) {
          if (prior.fingerprint!==fingerprint) throw new WorkbenchError(409,'请求编号已使用。')
          const priorId = String(prior.result_id)
          const threadId = text ? String(db.prepare('SELECT thread_id FROM messages WHERE id=?').get(priorId)?.thread_id) : priorId
          requireMember(coordinator,projectId,threadId)
          return {receipt:text?{threadId,messageId:priorId}:{threadId}}
        }
        const threadId = launch ? createThread(projectId,title) : id
        if (launch) {
          db.prepare('INSERT INTO child_bindings VALUES (?,?,?,?)').run(threadId,agy?'pending:'+threadId:randomUUID(),
            agy?'Antigravity CLI':'Claude Code CLI',agy?'agy-cli':'claude-cli')
          db.prepare('INSERT INTO cli_members(thread_id,coordinator_id,model,effort) VALUES (?,?,?,?)')
            .run(threadId,coordinator,launch.model,launch.effort)
        }
        const m = requireMember(coordinator,projectId,threadId)
        if (busy.get(m.sessionId)) throw new WorkbenchError(409,'任务运行中，请等结果后再操作。')
        let task:Task|undefined
        if (text) {
          if (m.status!=='open' || (!launch && !m.confirmed)) throw new WorkbenchError(409,'请先恢复已核实身份的原会话。')
          if (!launch && blocked.get(m.sessionId)?.delivery==='unknown') throw new WorkbenchError(409,'上次执行中断，需先核对原任务并确认恢复。')
          const messageId = record(projectId,threadId,'message',text)
          db.prepare(`INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider)
            VALUES (?,?,?,'running',?)`).run(messageId,m.sessionId,[m.model==='default'?'默认模型':m.model,m.effort==='default'?'默认等级':m.effort].join(' · '),m.provider)
          db.prepare('INSERT INTO coordinator_requests VALUES (?,?)').run(messageId,coordinator)
          const prompt=brief.attach(projectId,coordinator,threadId,messageId,text,retry,title,ref)
          db.prepare("INSERT INTO child_activity(message_id,status,started_at) VALUES (?,'running',?)").run(messageId,Date.now())
          task = {provider:m.provider,threadId,messageId,projectId,path,text:prompt,sessionId:m.sessionId,model:m.model,effort:m.effort,resume:!launch}
        } else if (op==='resolve') {
          const row = db.prepare("SELECT message_id,delivery FROM deliveries WHERE session_id=? ORDER BY rowid DESC LIMIT 1").get(m.sessionId)
          if (row?.delivery!=='unknown' || row.message_id!==resolution) throw new WorkbenchError(409,'没有待核对的任务。')
          db.prepare("UPDATE deliveries SET delivery=?,error=? WHERE message_id=?").run(account?'failed':'cancelled',
            account ? (m.provider==='agy-cli'?'请核对 Antigravity CLI 的登录状态。':new ClaudeFailure('account').message) : '已由 Coordinator 核对并结束，未重发。',row.message_id)
          db.prepare('UPDATE child_activity SET status=? WHERE message_id=?').run(account?'failed':'interrupted',row.message_id)
        } else {
          if (op!=='archive' && op!=='restore') throw new WorkbenchError(400,'未知操作。')
          const status = op==='archive'?'done':'open'
          if (op==='archive' && blocked.get(m.sessionId)?.delivery==='unknown') throw new WorkbenchError(409,'请先核对中断任务。')
          if (status!==m.status) {
            db.prepare('UPDATE threads SET status=? WHERE id=?').run(status,threadId)
            record(projectId,threadId,status==='done'?'done':'reopened',status==='done'?'已归档':'已恢复')
          }
        }
        db.prepare('INSERT INTO receipts VALUES (?,?,?)').run(requestId,fingerprint,task?.messageId ?? threadId)
        bump()
        return {receipt:task?{threadId,messageId:task.messageId}:{threadId},task}
      })
    },
  }
}

export function createCliRunner(store:ReturnType<typeof cliTasks>,run:RunClaude,changed:()=>void,agy:RunAgy=runAgy) {
  const active = new Map<string,AbortController>()
  async function execute(task:Task) {
    const controller = new AbortController()
    active.set(task.messageId,controller)
    const isAgy = task.provider==='agy-cli'
    const steps:Activity['steps'] = [{kind:'agent',text:task.resume?'正在恢复原会话':isAgy?'正在启动 Antigravity CLI':'正在启动 Claude Code CLI'}]
    let confirmed = false
    let timer:NodeJS.Timeout|undefined
    function flush() {
      clearTimeout(timer)
      timer = undefined
      if (active.has(task.messageId) && store.progress(task,steps,confirmed)) changed()
    }
    try {
      const progress:Parameters<RunClaude>[1]=(kind,text)=>{
        if (!active.has(task.messageId)) return
        if (kind==='agent' && !isAgy) confirmed = true
        const last = steps.at(-1)
        if (kind==='commentary' && last?.kind===kind) last.text=(last.text+text).slice(0,32000)
        else if (steps.length<100) steps.push({kind,text:text.slice(0,32000)})
        if (kind==='agent') flush()
        else timer ??= setTimeout(flush,90)
      }
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(300_000)])
      const answer = isAgy ? await agy(task,progress,signal,nativeId=>{
        if (!active.has(task.messageId)) throw Error('Inactive delivery')
        store.identify(task,nativeId)
        confirmed=true
        changed()
      }) : await run(task,progress,signal)
      if (!active.has(task.messageId)) return
      if (!confirmed) throw Error('Missing session confirmation')
      // The final answer has a dedicated bubble. Keep the operation summary only.
      if (steps.at(-1)?.kind==='commentary') steps.pop()
      flush()
      store.finish(task.messageId,'answered',answer)
    } catch (err) {
      const failure = err instanceof ClaudeFailure || err instanceof AgyFailure ? err : undefined
      if (active.has(task.messageId)) store.finish(task.messageId,confirmed && !failure?'unknown':'failed',undefined,failure)
    } finally {
      clearTimeout(timer)
      if (active.delete(task.messageId)) changed()
    }
  }
  return {
    request(op:string,p:Params) {
      const {receipt,task} = store.request(op,p)
      if (task) void execute(task)
      changed()
      return receipt
    },
    close() {
      for (const [id,controller] of active) {
        active.delete(id)
        controller.abort()
        store.finish(id,'unknown')
      }
    },
  }
}
