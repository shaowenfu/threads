import type {DatabaseSync} from 'node:sqlite'
import type {CliProvider} from './cli-tasks.ts'
import {WorkbenchError,readId,readText} from './workbench-store.ts'
import type {memberQuestions} from './member-questions.ts'

type Target={projectId:unknown;threadId:unknown;sessionId:unknown;text:unknown;questionId?:unknown}
type Member={sessionId:string;provider:CliProvider;name:string;status:string;confirmed:number;path:string}
export type MemberChatTurn={threadId:string;messageId:string;projectId:string;sessionId:string;provider:CliProvider;
  model:string;effort:string;path:string;text:string;resume:true;direct:true;questionId?:string}

// CLI ownership is checked at both admission and launch. The scheduled row
// pins the binding, while the model settings are read only when it is taken.
const owner=`JOIN cli_members x ON x.thread_id=t.id
  JOIN child_bindings b ON b.thread_id=t.id AND b.provider IN ('claude-cli','agy-cli','codex-cli')
  JOIN projects p ON p.id=t.project_id
  JOIN coordinators c ON c.project_id=p.id AND c.session_id=x.coordinator_id`
const uniqueOwner=`NOT EXISTS (SELECT 1 FROM coordinators other WHERE other.session_id=c.session_id AND other.project_id<>p.id)`
const scope=`d.source='member-chat' AND d.delivery='scheduled'`
const hasActive=(session:string)=>`EXISTS (SELECT 1 FROM deliveries active WHERE active.session_id=${session} AND active.delivery='running')`
export const cliSessionTail=`SELECT message_id,delivery FROM deliveries WHERE session_id=?
  AND delivery NOT IN ('scheduled','withdrawn') ORDER BY rowid DESC LIMIT 1`

export function memberChat(db:DatabaseSync,record:(projectId:string,threadId:string,kind:'message',text:string)=>string,
    questions:ReturnType<typeof memberQuestions>) {
  const member=db.prepare(`SELECT b.session_id AS sessionId,b.provider,b.session_name AS name,t.status,x.confirmed,p.path
    FROM threads t ${owner} WHERE p.id=? AND t.id=? AND ${uniqueOwner}`)
  const active=db.prepare(`SELECT ${hasActive('?')} AS running`)
  const limit=db.prepare(`SELECT count(*) AS pending FROM deliveries d JOIN messages m ON m.id=d.message_id
    WHERE m.thread_id=? AND ${scope}`)
  const schedule=db.prepare(`INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider,source)
    VALUES (?,?,?,'scheduled',?,'member-chat')`)
  const withdraw=db.prepare(`UPDATE deliveries AS d SET delivery='withdrawn' WHERE d.message_id=? AND ${scope}
    AND EXISTS (SELECT 1 FROM messages m WHERE m.id=d.message_id AND m.project_id=?)`)
  const candidates=db.prepare(`SELECT d.message_id AS messageId,m.text,t.id AS threadId,p.id AS projectId,p.path,
      b.session_id AS sessionId,b.provider,x.model,x.effort,qa.question_id AS questionId
    FROM deliveries d JOIN messages m ON m.id=d.message_id
    JOIN threads t ON t.id=m.thread_id AND t.project_id=m.project_id ${owner}
    LEFT JOIN member_question_answers qa ON qa.message_id=d.message_id
    WHERE ${scope} AND t.status='open' AND x.confirmed=1 AND p.path<>'' AND ${uniqueOwner}
      AND b.session_id=d.session_id AND b.provider=d.provider AND NOT ${hasActive('d.session_id')}
      AND d.rowid=(SELECT min(q.rowid) FROM deliveries q WHERE q.session_id=d.session_id AND q.provider=d.provider
        AND q.source='member-chat' AND q.delivery='scheduled')
      AND (SELECT previous.delivery FROM deliveries previous WHERE previous.session_id=d.session_id
        AND previous.delivery NOT IN ('scheduled','withdrawn') ORDER BY previous.rowid DESC LIMIT 1) IS NOT 'unknown'
    ORDER BY d.rowid`)
  const claim=db.prepare(`UPDATE deliveries AS d SET delivery='running',session_name=?,dispatched_at=?
    WHERE d.message_id=? AND ${scope}`)
  const outdated=db.prepare(`UPDATE deliveries SET delivery='withdrawn',error='原问题已更新，请核对后回复。'
    WHERE message_id=? AND delivery='scheduled'`)
  const rekey=db.prepare(`UPDATE deliveries AS d SET session_id=? WHERE ${scope} AND d.session_id=? AND d.provider=?
    AND EXISTS (SELECT 1 FROM messages m WHERE m.id=d.message_id AND m.thread_id=?)`)

  return {
    // The workbench action owns the write transaction and the request receipt.
    send(target:Target,requestId:string) {
      readId(requestId,'请求编号')
      const projectId=readId(target.projectId,'项目编号')
      const threadId=readId(target.threadId,'成员编号')
      const provisional=`pending:${threadId}`
      const sessionId=target.sessionId===provisional ? provisional : readId(target.sessionId,'会话编号')
      const text=readText(target.text,'消息',32000)
      const row=member.get(projectId,threadId) as Member|undefined
      if (!row) throw new WorkbenchError(403,'未找到当前项目的托管成员。')
      if (row.status!=='open' || !row.path || row.sessionId!==sessionId) {
        throw new WorkbenchError(409,'成员已归档或原会话已变化，请核对后发送。')
      }
      if (!row.confirmed && !active.get(sessionId)?.running) throw new WorkbenchError(409,'原会话尚未确认。')
      if (Number(limit.get(threadId)?.pending)>=12) throw new WorkbenchError(409,'请先撤回部分排队消息。')
      const questionId=target.questionId===undefined ? undefined : readId(target.questionId,'问题编号')
      if(questionId && (!questions.open(questionId,projectId,threadId,sessionId,row.provider) || questions.pending(questionId))) {
        throw new WorkbenchError(409,'原问题已更新或正在处理，请刷新后核对。')
      }
      const id=record(projectId,threadId,'message',text)
      schedule.run(id,sessionId,row.name,row.provider)
      if(questionId) questions.link(id,questionId)
      return {id,changed:true}
    },
    withdraw(projectId:string,messageId:string) {
      const id=readId(messageId,'消息编号')
      if (!withdraw.run(id,readId(projectId,'项目编号')).changes) {
        throw new WorkbenchError(409,'消息已离开队列或不属于本项目。')
      }
      return {id,changed:true}
    },
    hasPending(threadId:string) {
      return Number(limit.get(threadId)?.pending)>0
    },
    take(name:(model:string,effort:string)=>string) {
      const tasks:MemberChatTurn[]=[]
      let withdrew=false
      let changed=false
      // A withdrawn head may expose the next valid message for that session.
      do {
        withdrew=false
        for(const row of candidates.all() as Omit<MemberChatTurn,'resume'|'direct'>[]) {
          if(row.questionId && !questions.open(row.questionId,row.projectId,row.threadId,row.sessionId,row.provider)) {
            outdated.run(row.messageId)
            withdrew=true
            changed=true
          } else if(claim.run(name(row.model,row.effort),Date.now(),row.messageId).changes) {
            tasks.push({...row,resume:true,direct:true})
          }
        }
      } while(withdrew)
      return {tasks,changed}
    },
    identify(threadId:string,provider:CliProvider,previous:string,nativeId:string) {
      rekey.run(nativeId,previous,provider,threadId)
    },
  }
}
