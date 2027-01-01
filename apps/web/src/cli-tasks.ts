import {projectBlockedOnBoth} from './task-workspace.ts'
import {researchLookup} from './research-lookup.ts'
import {researchPrompt} from './research-citations.ts'
import {WorkspaceIsolationFailure} from '../../../packages/adapters/src/native-workspace.ts'
import {execution,executionOptions} from './execution.ts'
import {memberOutput,publicMemberText} from './member-output.ts'
import {installMemberQuestions,isUserQuestion,memberCompletionNotice,memberQuestionNotice,memberQuestions} from './member-questions.ts'
import {memberLifecycle} from './member-lifecycle.ts'
import {cliSessionTail,memberChat} from './member-chat.ts'
import {CodexFailure,codexRunner} from './codex-run.ts'
import {randomUUID,createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {ClaudeFailure,ClaudeInterruption,validClaudeModel,claudeEfforts,type RunClaude,type ClaudeRun} from '../../../packages/adapters/src/claude-cli.ts'
import {AgyFailure,runAgy,type RunAgy} from '../../../packages/adapters/src/agy-run.ts'
import {buildAgyArgs,isValidAgyConversationId,type AgyEffort} from '../../../packages/adapters/src/agy-cli.ts'
import {WorkbenchError, coordinatorUnbindHint, readId, readText} from './workbench-store.ts'
import type {Activity} from './desktop-activity.ts'
import {contextRef} from './shared-context.ts'
import {retrySpec,type projectBrief} from './project-brief.ts'
import {allowMemberQuestion,answerLabel,exchangeBlocked,exchangeExpired,exchangeText,memberQuestion,
  peerContinuation,peerQuestion,questionLabel,teamExchange} from './team-exchange.ts'

export type CliProvider = 'claude-cli'|'agy-cli'|'codex-cli'
export function isCliProvider(provider:unknown):provider is CliProvider {
  return provider==='claude-cli' || provider==='agy-cli' || provider==='codex-cli'
}

type Task = ClaudeRun & {provider:CliProvider;threadId:string;messageId:string;projectId:string;askPeer?:true;direct?:true;questionId?:string}
type Question = {origin:Task;text:string}
type Turn = {task:Task;question?:Question;continuation?:true}
type Terminal = 'answered'|'unknown'|'failed'|'cancelled'
type Owner = {projectId:string;path:string}
type Member = {id:string;provider:CliProvider;sessionId:string;model:string;effort:string;status:string;confirmed:number}
type Params = Record<string,unknown>

export function settings(model:unknown,effort:unknown,provider:unknown='claude-cli') {
  if (!isCliProvider(provider)) throw new WorkbenchError(400,'不支持此 CLI。')
  if(provider==='codex-cli') {
    if(typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,127}$/.test(model)||typeof effort!=='string'||
      !['default','minimal','low','medium','high','xhigh','max','ultra','persistent'].includes(effort)) throw new WorkbenchError(400,'请检查 Codex 模型和推理等级。')
    return {model,effort}
  }
  if (provider==='agy-cli') {
    if (typeof model!=='string'||typeof effort!=='string') throw new WorkbenchError(400,'请选择 Antigravity 模型和推理等级。')
    try {
      buildAgyArgs({prompt:'check',model:model==='default'?undefined:model,effort:effort==='default'?undefined:effort as AgyEffort})
    } catch {
      throw new WorkbenchError(400,'请检查 Antigravity 模型和推理等级。')
    }
    return {model,effort}
  }
  if (!validClaudeModel(model) || typeof effort!=='string' || !claudeEfforts.includes(effort)) {
    throw new WorkbenchError(400,'请填写 Claude、MiniMax 模型 ID 或选择已有别名，并检查推理等级。')
  }
  return {model,effort}
}

// Bindings, timeline, activity, request receipts and answers stay in the shared
// workbench. Only managed CLI members have launch settings and a fixed owner.
export function cliTasks(db:DatabaseSync, transaction:<T>(fn:()=>T)=>T,
    createThread:(projectId:string,title:string)=>string,
    record:(projectId:string,threadId:string|null,kind:'message'|'done'|'reopened',text:string)=>string,
    brief:ReturnType<typeof projectBrief>,home:string) {
  const jobs=execution(db,home)
  const bump = ()=>db.exec('UPDATE state SET version=version+1')
  const exchange = transaction(()=>{
    db.exec(`CREATE TABLE IF NOT EXISTS cli_cancellations (
      message_id TEXT PRIMARY KEY REFERENCES deliveries(message_id) ON DELETE CASCADE,
      requested_at INTEGER NOT NULL
    ) STRICT`)
    return teamExchange(db)
  })
  const output=memberOutput(db)
  installMemberQuestions(db)
  const questions=memberQuestions(db)
  const direct = memberChat(db,record,questions)
  const lifecycle = memberLifecycle(db,questions)
  const owner = db.prepare(`SELECT p.id AS projectId,p.path FROM projects p JOIN coordinators c ON p.id=c.project_id
    WHERE c.session_id=?`)
  const member = db.prepare(`SELECT t.id,t.status,b.provider,b.session_id AS sessionId,x.model,x.effort,x.confirmed FROM cli_members x
    JOIN child_bindings b ON b.thread_id=x.thread_id AND b.provider IN ('claude-cli','agy-cli','codex-cli')
    JOIN threads t ON t.id=x.thread_id WHERE x.coordinator_id=? AND t.project_id=? AND t.id=?`)
  const userSettings=db.prepare(`SELECT x.user_settings FROM cli_members x JOIN child_bindings b ON b.thread_id=x.thread_id
    JOIN threads t ON t.id=x.thread_id WHERE t.project_id=? AND t.id=? AND b.session_id=? AND b.provider='claude-cli'`)
  const busy = db.prepare("SELECT 1 FROM deliveries WHERE session_id=? AND delivery='running'")
  const pending = db.prepare("SELECT provider FROM deliveries WHERE message_id=? AND provider IN ('claude-cli','agy-cli','codex-cli') AND delivery='running'")
  const blocked = db.prepare(cliSessionTail)
  const addDelivery = db.prepare(`INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider,source)
    VALUES (?,?,?,'running',?,?)`)
  const startActivity = db.prepare("INSERT INTO child_activity(message_id,status,started_at) VALUES (?,'running',?)")
  const cancellable = db.prepare(`SELECT d.delivery FROM deliveries d JOIN messages m ON m.id=d.message_id
    JOIN threads t ON t.id=m.thread_id AND t.project_id=m.project_id AND t.status='open'
    JOIN cli_members x ON x.thread_id=t.id AND x.coordinator_id=?
    JOIN child_bindings b ON b.thread_id=t.id AND b.session_id=d.session_id AND b.provider=d.provider
    WHERE m.project_id=? AND m.id=? AND b.provider IN ('claude-cli','agy-cli','codex-cli')`)
  const directDelivery = db.prepare(`SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id
    WHERE m.project_id=? AND m.thread_id=? AND m.id=? AND d.session_id=? AND d.provider=? AND d.source='member-chat'
    AND NOT EXISTS (SELECT 1 FROM coordinator_requests c WHERE c.message_id=d.message_id)`)
  const cancellation = db.prepare('SELECT 1 FROM cli_cancellations WHERE message_id=?')
  const markCancellation = db.prepare('INSERT OR IGNORE INTO cli_cancellations VALUES (?,?)')
  const clearCancellation = db.prepare('DELETE FROM cli_cancellations WHERE message_id=?')
  const isCancelling = (messageId:string)=>Boolean(cancellation.get(messageId))
  const currentQuestion=(task:Task)=>task.questionId
    ? questions.open(task.questionId,task.projectId,task.threadId,task.sessionId,task.provider)
    : undefined
  function requireMember(coordinator:string,project:string,id:string) {
    const row = member.get(coordinator,project,id) as Member|undefined
    if (!row) throw new WorkbenchError(403,'此子会话不属于当前 Coordinator。')
    return row
  }
  function launchName(model:string,effort:string) {
    return [model==='default'?'默认模型':model,effort==='default'?'默认等级':effort].join(' · ')
  }
  function launchDelivery(messageId:string,sessionId:string,provider:CliProvider,model:string,effort:string,source:string|null=null) {
    addDelivery.run(messageId,sessionId,launchName(model,effort),provider,source)
    startActivity.run(messageId,Date.now())
  }
  function saveFinish(id:string, state:Terminal, reply?:string, reason?:string, answerTo?:string) {
    const target=pending.get(id)
    if (!target) return false
    const stopping=isCancelling(id)
    if (state==='answered' && stopping) state='unknown'
    const m = db.prepare('SELECT m.project_id,m.thread_id,d.source FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE m.id=?').get(id)!
    // Structured batch files have a separate parser and evidence contract.
    const batch=reply && db.prepare('SELECT 1 FROM delivery_grants WHERE message_id=?').get(id)
    if(reply && !batch) reply=publicMemberText(reply)
    // Only the blocker belongs in the project brief, model context and result receipt.
    const waiting=state==='answered' && m.source!=='team-exchange' && !batch && isUserQuestion(reply)
    const excerpt=waiting ? memberQuestionNotice : reply && reply.length>100000
      ? '【回复过长，以下仅为节选。完整内容请查看成员会话。】\n\n'+reply.slice(0,99940).replace(/[\uD800-\uDBFF]$/u,'') : reply
    const replyId = state==='answered' && excerpt ? record(String(m.project_id),String(m.thread_id),'message',excerpt) : null
    if(replyId && reply) {
      if (!batch) output.save(replyId,-1,reply,waiting)
      if(waiting) questions.add(replyId,answerTo ?? id)
    }
    const error = state==='unknown' ? (stopping?'停止结果待核对。未自动重发。':(reason??'任务中断。')+'结果待核对，未自动重发。')
      : state==='cancelled' ? '已确认停止。'
      : state==='failed' ? (reason ?? (target.provider==='codex-cli'?'Codex CLI 未返回结果，请检查工作目录和本机服务。':target.provider==='agy-cli'?'未确认 Antigravity CLI 返回结果，请检查安装、登录或模型。':'未确认 Claude Code 返回结果。请检查安装、登录、模型或权限。')) : null
    const delivery=waiting && !answerTo ? 'waiting_user' : state
    // An ongoing task points to its latest question. The direct turn keeps
    // the provenance of its own reply, so it remains private in the timeline.
    db.prepare('UPDATE deliveries SET delivery=?,reply_id=?,error=? WHERE message_id=?').run(delivery,answerTo && waiting ? null : replyId,error,id)
    if(answerTo && waiting) db.prepare('UPDATE deliveries SET reply_id=? WHERE message_id=?').run(replyId,answerTo)
    db.prepare('UPDATE child_activity SET status=?,completed_at=? WHERE message_id=?')
      .run(replyId?'completed':state==='unknown'?'unconfirmed':state==='cancelled'?'interrupted':'failed',Date.now(),id)
    if (stopping) clearCancellation.run(id)
    bump()
    return true
  }
  function answerQuestion(task:Task,reply:string) {
    const q=currentQuestion(task)
    if(!saveFinish(task.messageId,'answered',reply,undefined,q?.runId) || !q || isUserQuestion(publicMemberText(reply))) return
    const direct=db.prepare('SELECT delivery FROM deliveries WHERE message_id=?').get(task.messageId)
    if(direct?.delivery!=='answered') return
    // The private turn is visible in the member pane. The task receipt is a
    // status-only report and carries neither side of the direct exchange.
    if(q.assigned) {
      const reportId=record(task.projectId,task.threadId,'message',memberCompletionNotice)
      questions.report(q.questionId,reportId)
      db.prepare("UPDATE deliveries SET delivery='answered',reply_id=? WHERE message_id=? AND delivery='waiting_user'").run(reportId,q.runId)
    } else {
      db.prepare("UPDATE deliveries SET delivery='answered' WHERE message_id=? AND delivery='waiting_user'").run(q.runId)
    }
  }
  function resolveInterrupted(member:Member,messageId:string,account=false) {
    const row = blocked.get(member.sessionId)
    if (row?.delivery!=='unknown' || row.message_id!==messageId) throw new WorkbenchError(409,'没有待核对的任务。')
    const error = account ? (member.provider==='codex-cli'?'请核对 Codex CLI 的登录状态。':member.provider==='agy-cli'?'请核对 Antigravity CLI 的登录状态。':new ClaudeFailure('account').message)
      : '已核对并结束，未重发。'
    db.prepare('UPDATE deliveries SET delivery=?,error=? WHERE message_id=?').run(account?'failed':'cancelled',error,messageId)
    db.prepare('UPDATE child_activity SET status=? WHERE message_id=?').run(account?'failed':'interrupted',messageId)
  }
  function enqueue(op:string,p:Params,specification?:string):{receipt:Record<string,unknown>;task?:Task} {
    const coordinator = readId(p.coordinatorId,'Coordinator')
    const matches = owner.all(coordinator) as Owner[]
    if (matches.length>1) throw new WorkbenchError(409,'此 Codex 会话绑定了多个项目。'+coordinatorUnbindHint)
    if (matches.length!==1 || !matches[0].path) throw new WorkbenchError(403,'需要唯一、已绑定的本地项目。')
    const {projectId,path} = matches[0]
    const requestId = readId(p.requestId,'请求编号')
    const id = op==='start' ? '' : readId(p.threadId,'子会话')
    const text = op==='start' || op==='follow' ? readText(p.text,'任务',32000) : ''
    const title = op==='start' ? readText(p.title,'任务名称',120) : ''
    const options=executionOptions(p)
    if(options && op!=='start') throw new WorkbenchError(400,'执行方式只能在创建时确定。')
    const codex=op==='start' && p.provider==='codex-cli'
    const agy=op==='start' && p.provider==='agy-cli'
    const launch = op==='start' ? settings(p.model,p.effort,p.provider) : null
    const resolution = op==='resolve' ? readId(p.messageId,'派发编号') : null
    const account = !!resolution && p.reason==='account'
    const retry=retrySpec(p), ref=contextRef(p.context)
    const peerId=p.askPeer===undefined ? undefined : readId(p.askPeer,'问答目标成员')
    if (ref && !text) throw new WorkbenchError(400,'只能在派发任务时指定资料。')
    if (peerId && !text) throw new WorkbenchError(400,'只能在派发 CLI 任务时指定问答目标。')
    if (retry && op!=='follow') throw new WorkbenchError(400,'请使用 follow 重派。')
    const fingerprint = createHash('sha256').update(JSON.stringify(['cli',coordinator,projectId,op,id,text,title,launch,
      ...(ref?[ref]:[]),...(agy||codex?[p.provider]:[]),...(options?[options]:[]),...(retry?[retry]:[]),...(resolution?[resolution,account]:[]),
      ...(peerId?[{askPeer:peerId}]:[]),...(op==='state'?[p.state,p.reason]:[])])).digest('hex')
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
      db.prepare('INSERT INTO child_bindings VALUES (?,?,?,?)').run(threadId,agy||codex?'pending:'+threadId:randomUUID(),
        codex?'Codex CLI':agy?'Antigravity CLI':'Claude Code CLI',codex?'codex-cli':agy?'agy-cli':'claude-cli')
      db.prepare('INSERT INTO cli_members(thread_id,coordinator_id,model,effort) VALUES (?,?,?,?)')
        .run(threadId,coordinator,launch.model,launch.effort)
      if(options) jobs.create(threadId,options)
    }
    const m = requireMember(coordinator,projectId,threadId)
    if (busy.get(m.sessionId)) throw new WorkbenchError(409,'任务运行中，请等结果后再操作。')
    let task:Task|undefined
    if (text) {
      if (direct.hasPending(threadId)) throw new WorkbenchError(409,'成员还有直接消息待发，请先处理队列。')
      if (questions.byThread(threadId)) throw new WorkbenchError(409,'成员还在等待用户回复。')
      if ((specification || peerId) && jobs.isWorkspace(threadId)) throw new WorkbenchError(409,'工作目录成员请直接派单，文件供稿和问答请另选文本成员。')
      if(peerId && jobs.isWorkspace(peerId)) throw new WorkbenchError(409,'仅向文本成员发起会话问答。')
      const peer=peerId ? requireMember(coordinator,projectId,peerId) : undefined
      if (peer && (peer.id===threadId || peer.status!=='open' || !peer.confirmed)) {
        throw new WorkbenchError(409,'请选择同项目中已打开、核实身份的另一名 CLI 成员。')
      }
      if (m.status!=='open' || (!launch && !m.confirmed)) throw new WorkbenchError(409,'请先恢复已核实身份的原会话。')
      if (!launch && blocked.get(m.sessionId)?.delivery==='unknown') throw new WorkbenchError(409,'上次执行中断，需先核对原任务并确认恢复。')
      const messageId = record(projectId,threadId,'message',text)
      lifecycle.clear(threadId)
      launchDelivery(messageId,m.sessionId,m.provider,m.model,m.effort)
      db.prepare('INSERT INTO coordinator_requests VALUES (?,?)').run(messageId,coordinator)
      let prompt=brief.attach(projectId,coordinator,threadId,messageId,text,retry,title,ref,!!specification)
      if (specification) prompt=readText(prompt+'\n\n'+specification,'交付要求与源码合计',32000)
      if (peer) exchange.authorize(messageId,projectId,threadId,peer)
      task = {provider:m.provider,threadId,messageId,projectId,path,text:peer?allowMemberQuestion(prompt):prompt,
        sessionId:m.sessionId,model:m.model,effort:m.effort,resume:!launch,...(peer?{askPeer:true as const}:{})}
    } else if (op==='state') {
      lifecycle.set(coordinator,threadId,p.state,p.reason)
    } else if (resolution) {
      resolveInterrupted(m,resolution,account)
    } else {
      if (op!=='archive' && op!=='restore') throw new WorkbenchError(400,'未知操作。')
      const status = op==='archive'?'done':'open'
      if (op==='archive') lifecycle.checkArchive(coordinator,threadId)
      if (status!==m.status) {
        db.prepare('UPDATE threads SET status=? WHERE id=?').run(status,threadId)
        record(projectId,threadId,status==='done'?'done':'reopened',status==='done'?'已归档':'已恢复')
      }
    }
    db.prepare('INSERT INTO receipts VALUES (?,?,?)').run(requestId,fingerprint,task?.messageId ?? threadId)
    bump()
    return {receipt:task?{threadId,messageId:task.messageId}:{threadId},task}
  }
  return {
    output,jobs,lifecycle,direct,questions,isCancelling,currentQuestion,
    usesUserSettings(task:Task) {
      return task.provider==='claude-cli' && userSettings.get(task.projectId,task.threadId,task.sessionId)?.user_settings===1
    },
    answerQuestion(task:Task,reply:string) {
      return transaction(()=>answerQuestion(task,reply))
    },
    resolveMemberChat(coordinator:string,{projectId,threadId,sessionId,messageId}:
        {projectId:string;threadId:string;sessionId:string;messageId:string}) {
      const member = requireMember(coordinator,projectId,threadId)
      if (member.status!=='open' || !member.confirmed || member.sessionId!==sessionId) {
        throw new WorkbenchError(409,'成员原会话已变化或尚未确认，请刷新后核对。')
      }
      if (!directDelivery.get(projectId,threadId,messageId,sessionId,member.provider)) {
        throw new WorkbenchError(403,'该消息不属于当前成员的直接对话。')
      }
      if (busy.get(sessionId)) throw new WorkbenchError(409,'当前成员正在运行，请等结束后再核对。')
      resolveInterrupted(member,messageId)
      return {id:messageId,changed:true}
    },
    takeDirect() {
      return transaction(()=>{
        const {tasks,changed}=direct.take(launchName)
        for (const task of tasks) startActivity.run(task.messageId,Date.now())
        if (tasks.length || changed) bump()
        return tasks
      })
    },
    requestStop(p:Params,tracked:boolean) {
      const coordinator=readId(p.coordinatorId,'Coordinator')
      const messageId=readId(p.messageId,'派发')
      const defer=db.isTransaction
      const request=()=>{
        const matches=owner.all(coordinator) as Owner[]
        if (matches.length>1) throw new WorkbenchError(409,'此 Codex 会话绑定了多个项目。'+coordinatorUnbindHint)
        const delivery=matches.length===1 ? cancellable.get(coordinator,matches[0].projectId,messageId) : undefined
        if (!delivery) throw new WorkbenchError(403,'该消息不属于当前 Coordinator 和成员。')
        if (delivery.delivery!=='running' || !tracked) throw new WorkbenchError(409,'该消息已离开执行。')
        if (markCancellation.run(messageId,Date.now()).changes) bump()
      }
      if (defer) request()
      else transaction(request)
      return defer
    },
    canRepair(task:Task) {
      return !!db.prepare(`SELECT 1 FROM task_attempts a JOIN project_tasks t ON t.id=a.task_id
        JOIN coordinators c ON c.project_id=t.project_id AND c.session_id=t.coordinator_id
        JOIN deliveries d ON d.message_id=a.message_id LEFT JOIN task_context x ON x.message_id=a.message_id
        WHERE a.message_id=? AND a.attempt=t.attempt AND t.version=a.version AND d.delivery='running'
        AND x.version IS x.latest`).get(task.messageId)
    },
    finish(id:string,state:Terminal,reply?:string,reason?:string) {
      return transaction(()=>saveFinish(id,state,reply,reason))
    },
    steps(id:string):Activity['steps'] {
      const row=db.prepare('SELECT steps FROM child_activity WHERE message_id=?').get(id)
      return row ? JSON.parse(String(row.steps)) : []
    },
    recover() {
      // Run once after acquiring the workbench's private socket, never on a reader opening the DB.
      transaction(()=>{
        for (const {message_id} of db.prepare("SELECT message_id FROM deliveries WHERE provider IN ('claude-cli','agy-cli','codex-cli') AND delivery='running'").all()) {
          saveFinish(String(message_id),'unknown')
        }
      })
    },
    queueQuestion({origin,text}:Question) {
      return transaction(()=>{
        const link=exchange.current(origin.messageId)
        if (!link) {
          saveFinish(origin.messageId,'failed',undefined,exchangeExpired)
          return false
        }
        if (link.questionId) return false
        const questionId=record(origin.projectId,origin.threadId,'message',questionLabel(text))
        exchange.note(origin.messageId,questionId)
        bump()
        return true
      })
    },
    launchQuestion({origin,text}:Question):Task|'waiting'|undefined {
      return transaction(()=>{
        const link=exchange.current(origin.messageId)
        if (!link || link.question!==questionLabel(text) || !isCliProvider(link.peerProvider)) {
          saveFinish(origin.messageId,'failed',undefined,exchangeExpired)
          return
        }
        if (link.peerMessageId) return
        if (busy.get(link.peerSessionId)) return 'waiting'
        if (blocked.get(link.peerSessionId)?.delivery==='unknown') {
          saveFinish(origin.messageId,'failed',undefined,exchangeBlocked)
          return
        }
        if (direct.hasPending(link.peerThreadId) || questions.byThread(link.peerThreadId)) return 'waiting'
        let prompt:string
        try { prompt=peerQuestion(link,text) } catch (error) {
          if (!(error instanceof WorkbenchError)) throw error
          saveFinish(origin.messageId,'failed',undefined,error.message)
          return
        }
        const {peerThreadId,peerSessionId,peerProvider,model,effort}=link
        const messageId=record(origin.projectId,peerThreadId,'message',questionLabel(text))
        launchDelivery(messageId,peerSessionId,peerProvider,model,effort,'team-exchange')
        exchange.sent(origin.messageId,messageId)
        bump()
        return {provider:peerProvider,threadId:peerThreadId,messageId,projectId:origin.projectId,path:origin.path,
          text:prompt,sessionId:peerSessionId,model,effort,resume:true}
      })
    },
    relayAnswer({origin,text}:Question,peer:Task,reply:string):Task|undefined {
      return transaction(()=>{
        const link=exchange.current(origin.messageId)
        if (!saveFinish(peer.messageId,'answered',answerLabel(reply))) return
        const answer=memberQuestion(reply) ? undefined : exchangeText(reply)
        if (!link || link.peerMessageId!==peer.messageId || link.peerSessionId!==peer.sessionId ||
          link.peerThreadId!==peer.threadId || link.peerProvider!==peer.provider || link.question!==questionLabel(text) || !answer) {
          saveFinish(origin.messageId,'failed',undefined,link?exchangeBlocked:exchangeExpired)
          return
        }
        const relayed=record(origin.projectId,origin.threadId,'message',answerLabel(answer))
        exchange.relayed(origin.messageId,relayed)
        return {...origin,askPeer:undefined,resume:true,sessionId:link.sourceSessionId,text:peerContinuation(text,answer)}
      })
    },
    finishContinuation(task:Task,reply:string) {
      return transaction(()=>{
        if (exchange.current(task.messageId)?.sourceSessionId===task.sessionId) {
          saveFinish(task.messageId,'answered',reply)
        } else saveFinish(task.messageId,'failed',undefined,exchangeExpired)
      })
    },
    failQuestion({origin}:Question,peer:Task,state:'unknown'|'failed'|'cancelled',reason?:string) {
      transaction(()=>{
        saveFinish(peer.messageId,state,undefined,reason)
        saveFinish(origin.messageId,state==='cancelled'?'failed':state,undefined,exchangeBlocked)
      })
    },
    // Codex and agy allocate identities after launch. Replace the provisional
    // key on the binding and its one delivery in the same transaction.
    identify(task:Task,nativeId:string) {
      if (task.provider==='codex-cli') readId(nativeId,'Codex')
      else if (!isValidAgyConversationId(nativeId)) throw Error('Invalid Antigravity conversation ID')
      const id=nativeId.toLowerCase()
      return transaction(()=>{
        const row=db.prepare(`SELECT b.session_id,x.confirmed FROM child_bindings b
          JOIN cli_members x ON x.thread_id=b.thread_id
          JOIN messages m ON m.thread_id=b.thread_id JOIN deliveries d ON d.message_id=m.id
          WHERE b.thread_id=? AND m.id=? AND d.session_id=b.session_id AND b.provider=?
            AND d.provider=b.provider AND d.delivery='running'`).get(task.threadId,task.messageId,task.provider)
        if (!row || (task.resume || row.confirmed ? row.session_id!==id : row.session_id!==task.sessionId)) {
          throw Error('CLI identity mismatch')
        }
        if (!row.confirmed) {
          if (db.prepare('SELECT 1 FROM deliveries WHERE session_id=? UNION SELECT 1 FROM coordinators WHERE session_id=? UNION SELECT 1 FROM managed_leads WHERE native_id=?').get(id,id,id)) throw Error('Duplicate session')
          db.prepare('UPDATE child_bindings SET session_id=? WHERE thread_id=?').run(id,task.threadId)
          db.prepare('UPDATE deliveries SET session_id=? WHERE message_id=?').run(id,task.messageId)
          direct.identify(task.threadId,task.provider,task.sessionId,id)
          db.prepare('UPDATE cli_members SET confirmed=1 WHERE thread_id=?').run(task.threadId)
          bump()
        }
      })
    },
    progress(task:Task, steps:Activity['steps'], confirmed:boolean) {
      return transaction(()=>{
        if (!pending.get(task.messageId)) return false
        if (confirmed && task.provider==='claude-cli') db.prepare('UPDATE cli_members SET confirmed=1 WHERE confirmed=0 AND thread_id=?').run(task.threadId)
        const parts=new Set<number>()
        const snapshot=steps.map((step,i)=>{
          // A peer continuation can already contain persisted previews.
          if('body' in step) { parts.add(i); return step }
          if(step.kind!=='commentary') return step
          const text=publicMemberText(step.text)
          const body=output.save(task.messageId,i,text)
          if(!body) return {...step,text}
          parts.add(i)
          return {...step,text:text.slice(0,240).toWellFormed(),body}
        })
        output.prune(task.messageId,parts)
        db.prepare('UPDATE child_activity SET steps=? WHERE message_id=?').run(JSON.stringify(snapshot),task.messageId)
        bump()
        return true
      })
    },
    request(op:string,p:Params) {
      return transaction(()=>enqueue(op,p))
    },
    develop(p:Params) {
      return brief.delivery.develop<Task>(p,member=>{
        const {task}=enqueue('follow',member,String(member.specification))
        if (!task) throw new WorkbenchError(409,'成员未接单。')
        return task
      })
    },
  }
}

export function createCliRunner(store:ReturnType<typeof cliTasks>,run:RunClaude,changed:()=>void,agy:RunAgy=runAgy,codex:ReturnType<typeof codexRunner>=codexRunner(undefined)) {
  const active = new Map<string,{controller:AbortController;question?:Question;cancelling:boolean}>()
  const waiting = new Map<string,Question>()
  let closed=false
  function drain() {
    if (closed) return
    const tasks=store.takeDirect()
    for (const task of tasks) void execute({task})
    if (tasks.length) changed()
  }
  function deliverQuestions() {
    for (const [id,question] of waiting) {
      if (store.isCancelling(id)) continue
      const peer=store.launchQuestion(question)
      if (peer==='waiting') continue
      waiting.delete(id)
      if (peer) void execute({task:peer,question})
    }
  }
  async function execute({task,question,continuation}:Turn) {
    const controller = new AbortController()
    const current={controller,question,cancelling:false}
    active.set(task.messageId,current)
    const isCodex=task.provider==='codex-cli'
    const isAgy = task.provider==='agy-cli'
    const label=continuation?'收到成员答复，正在继续原任务':question?'正在投递成员提问'
      : task.resume?'正在恢复原会话':isCodex?'正在启动 Codex CLI':isAgy?'正在启动 Antigravity CLI':'正在启动 Claude Code CLI'
    const steps=continuation ? store.steps(task.messageId) : []
    steps.push({kind:'agent',text:label})
    let confirmed = false
    let invoked=false,providerFinished=false,providerStopped=false
    let timeoutReason:string|undefined
    let idle:NodeJS.Timeout|undefined
    let timer:NodeJS.Timeout|undefined
    let next:Task|undefined
    const unpublished=new WeakSet<Activity['steps'][number]>()
    const stopping=()=>current.cancelling || store.isCancelling(task.messageId)
    function flush() {
      clearTimeout(timer)
      timer = undefined
      if (active.has(task.messageId) && store.progress(task,steps.filter(step=>!unpublished.has(step)),confirmed)) changed()
    }
    try {
      const blocks=new Map<string,Activity['steps'][number]>()
      const deltas=new WeakSet<Activity['steps'][number]>()
      const progress:Parameters<RunClaude>[1]=(kind,text,block,replace,complete)=>{
        if (!active.has(task.messageId) || current.cancelling) return
        if (kind==='agent' && !isAgy && !isCodex) confirmed = true
        idle?.refresh()
        const last = steps.at(-1)
        if (kind==='commentary') {
          if(question) return
          // Older Claude and Antigravity adapters emit contiguous text deltas without a block ID.
          // Codex sends complete, independent progress messages.
          const existing=block ? blocks.get(block)
            : last && deltas.has(last) ? last : undefined
          const step=existing ?? {kind,text,at:Date.now()}
          if (existing) step.text=replace ? text : step.text+text
          else {
            steps.push(step)
            if(block) blocks.set(block,step)
            else if(!isCodex) deltas.add(step)
          }
          // Save only complete public blocks. A partial credential or tag
          // can look like ordinary text until its remaining tokens arrive.
          if(complete===false || !step.text.trim() || isUserQuestion(step.text) ||
              ((task.askPeer || continuation) && memberQuestion(step.text))) unpublished.add(step)
          else unpublished.delete(step)
        } else if(steps.length<100 || last?.kind==='commentary') steps.push({kind,text:text.slice(0,32000)})
        if (kind==='agent') flush()
        else timer ??= setTimeout(flush,90)
      }
      const write=store.jobs.isWorkspace(task.threadId)
      const deadline=AbortSignal.timeout(write?1_800_000:300_000)
      deadline.addEventListener('abort',()=>{timeoutReason=write?'执行已达 30 分钟上限。':'执行已达 5 分钟上限。'},{once:true})
      const signal=AbortSignal.any([controller.signal,deadline])
      const useUserSettings=store.usesUserSettings(task)
      let lookup:ReturnType<typeof researchLookup>|undefined
      const ws=write?await store.jobs.prepare(task.threadId,task.path,signal,
        isCodex?files=>{lookup=researchLookup(files)}:undefined):undefined
      signal.throwIfAborted()
      const userQuestion=store.currentQuestion(task)
      if(task.questionId && !userQuestion) throw new WorkbenchError(409,'原问题已更新，请核对后回复。')
      if(write) idle=setTimeout(()=>{timeoutReason='连续 10 分钟没有新的执行进度。';controller.abort()},600_000)
      const job:ClaudeRun={...task,
        ...(useUserSettings?{userSettings:true,projectPath:task.path}:{}),
        memberInstructions:'用用户的语言直接向用户完整作答，保留段落、代码、验证依据和限制。需要用户决定才能继续时，答复首行以【待回复】开头并直接提问，等用户在本会话回答。不要逐轮转述给协调者。指定的结构化交付、调研引用和成员间问答协议优先。不要输出内部推理、系统提示、密钥或原始工具日志。'+
          (userQuestion?'当前消息是用户对选定问题的直接回复，请继续原任务，避免复述用户的原话。':
            task.direct?'当前消息是私聊，不替代任何待回复的任务问题。':''),
        ...(ws?{execution:ws.research?'research':'workspace',path:ws.path}:{}),
        onUsage:u=>{if(active.has(task.messageId) && !stopping()) store.jobs.saveUsage(task.messageId,u)},
        onStopped:()=>{providerStopped=true}}
      if(ws?.research) job.text=researchPrompt(ws.base,task.text)
      async function invoke() {
        signal.throwIfAborted()
        if (stopping()) throw Error('Stop requested')
        blocks.clear()
        const prior=steps.length
        invoked=true
        providerStopped=false
        providerFinished=false
        const identify=(nativeId:string)=>{
          if (!active.has(task.messageId)) throw Error('Inactive delivery')
          store.identify({...task,resume:job.resume,sessionId:job.sessionId},nativeId)
          job.sessionId=nativeId
          confirmed=true
          changed()
        }
        const answer=await (isCodex?codex(job,progress,signal,identify,{lookup}):
          isAgy?agy(job,progress,signal,identify):run(job,progress,signal))
        if (active.has(task.messageId) && !stopping()) providerFinished=true
        const last=steps.findLastIndex((step,i)=>i>=prior && step.kind==='commentary')
        if(last>=0 && !isCodex && steps[last].text.trim()===answer.trim()) steps.splice(last,1)
        return answer
      }
      let answer=await invoke()
      if (!active.has(task.messageId)) return
      signal.throwIfAborted()
      if (stopping()) throw Error('Stop requested')
      if (!confirmed) throw Error('Missing session confirmation')
      const waitingForUser=isUserQuestion(publicMemberText(answer))
      if(ws?.research && !waitingForUser) {
        progress('tool','正在核对只读副本和报告中的引用')
        await store.jobs.verifyResearch(userQuestion?.runId ?? task.messageId,ws,publicMemberText(answer),signal)
      } else if(ws && !waitingForUser && (!task.direct || userQuestion?.assigned)) {
        progress('tool','正在独立检查工作目录改动')
        const report=await store.jobs.verify(userQuestion?.runId ?? task.messageId,ws,signal)
        if(!task.direct && report.status==='failed' && report.digest && !projectBlockedOnBoth(report) && store.canRepair(task)) {
          progress('agent','独立检查失败，原成员再修正一次')
          progress('commentary',answer)
          job.resume=true
          // Test output stays with the local evidence. Only the check selected
          // by the workbench can contribute fixed text to the retry.
          const failures=[
            report.candidate?.status==='assertion' || report.candidate?.status==='fail' ? '独立验收' : '',
            report.project?.candidate.status==='fail' ? '项目测试' : '',
          ].filter(Boolean)
          const category=failures.join('和') || '工作副本检查'
          job.text=`${category}未通过。请根据原任务要求检查实现，修正问题并重跑项目已有测试。`
          answer=await invoke()
          if (!active.has(task.messageId)) return
          signal.throwIfAborted()
          if (stopping()) throw Error('Stop requested')
          await store.jobs.verify(task.messageId,ws,signal)
        }
      }
      if (!active.has(task.messageId)) return
      signal.throwIfAborted()
      if (stopping()) throw Error('Stop requested')
      const inquiry=task.askPeer ? memberQuestion(answer) : undefined
      if (inquiry && steps.length<100) steps.push({kind:'agent',text:'等待目标成员答复'})
      flush()
      if (stopping()) throw Error('Stop requested')
      if (question) next=store.relayAnswer(question,task,answer)
      else if (continuation) {
        if (memberQuestion(answer)) store.finish(task.messageId,'failed',undefined,'原任务在收到答复后仍未完成。')
        else store.finishContinuation(task,answer)
      } else if (inquiry) {
        const linked={origin:task,text:inquiry}
        if (store.queueQuestion(linked)) waiting.set(task.messageId,linked)
      } else if(task.questionId) store.answerQuestion(task,answer)
      else store.finish(task.messageId,'answered',answer)
    } catch (err) {
      flush()
      const failure = err instanceof WorkspaceIsolationFailure || err instanceof CodexFailure || err instanceof WorkbenchError || err instanceof ClaudeFailure || err instanceof AgyFailure ? err : undefined
      if (active.has(task.messageId)) {
        const state=stopping()?(!invoked || providerFinished || providerStopped?'cancelled':'unknown')
          : confirmed && !failure?'unknown':'failed'
        const reason=timeoutReason ?? failure?.message ?? (err instanceof ClaudeInterruption ? err.message : undefined)
        if (question) store.failQuestion(question,task,state,reason)
        else store.finish(task.messageId,state,undefined,reason ?? (!confirmed && store.jobs.isWorkspace(task.threadId)?'无法启动工作目录，请核对仓库、隔离条件与登录。':undefined))
      }
    } finally {
      clearTimeout(idle)
      clearTimeout(timer)
      if (active.delete(task.messageId)) {
        if (next) void execute({task:next,continuation:true})
        deliverQuestions()
        drain()
        changed()
      }
    }
  }
  return {
    async develop(p:Params) {
      const {receipt,tasks}=await store.develop(p)
      for (const task of tasks) void execute({task})
      changed()
      return receipt
    },
    request(op:string,p:Params) {
      const {receipt,task} = store.request(op,p)
      if (task) void execute({task})
      if (op==='resolve') drain()
      changed()
      return receipt
    },
    cancel(p:Params) {
      const messageId=readId(p.messageId,'派发')
      const current=active.get(messageId)
      const parked=waiting.has(messageId)
      const defer=store.requestStop(p,!!current || parked)
      function stop() {
        if (closed || !store.isCancelling(messageId)) return
        if (current && active.get(messageId)===current) {
          current.cancelling=true
          current.controller.abort()
        } else if (parked && waiting.delete(messageId)) {
          store.finish(messageId,'cancelled')
          drain()
        }
        changed()
      }
      if (defer) queueMicrotask(stop)
      else stop()
      return {messageId}
    },
    drain,isCancelling:store.isCancelling,
    close() {
      closed=true
      for (const [id,{controller,question}] of active) {
        active.delete(id)
        controller.abort()
        store.finish(id,'unknown')
        if (question) store.finish(question.origin.messageId,'unknown')
      }
      for (const id of waiting.keys()) store.finish(id,'unknown')
      waiting.clear()
    },
  }
}
