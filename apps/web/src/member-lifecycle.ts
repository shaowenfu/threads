import type {DatabaseSync} from 'node:sqlite'
import {WorkbenchError,coordinatorUnbindHint,readText} from './workbench-store.ts'
import {memberQuestions} from './member-questions.ts'

export type LifecycleState='idle'|'working'|'waiting_user'|'waiting_peer'|'blocked'|'archived'
export type MemberLifecycle={lifecycle:LifecycleState;lifecycleReason?:string}
type ManualState=Exclude<LifecycleState,'working'|'archived'>
type ThreadRow={status:'open'|'done';projectId:string;owner:string|null;coordinator:string|null;confirmed:number|null;
  session:string|null;provider:string|null;uniqueOwner:number}
type DeliveryRow={delivery:string;verification:string|null}

const manualStates=new Set<unknown>(['idle','waiting_user','waiting_peer','blocked'])
const cliProviders=new Set(['claude-cli','agy-cli','codex-cli'])
const activeDeliveries=new Set(['scheduled','waiting','steering','steered','native','sending','sent','queued','running'])
const reasonLimit=240

export function installLifecycle(db:DatabaseSync):void {
  db.exec(`CREATE TABLE IF NOT EXISTS member_lifecycle (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    coordinator_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    lifecycle TEXT NOT NULL CHECK(lifecycle IN ('idle','waiting_user','waiting_peer','blocked')),
    reason TEXT,
    CHECK(lifecycle='idle' OR reason IS NOT NULL)
  ) STRICT`)
}

export function memberLifecycle(db:DatabaseSync,questions=memberQuestions(db)) {
  const thread=db.prepare(`SELECT t.status,t.project_id AS projectId,m.coordinator_id AS owner,c.session_id AS coordinator,
      m.confirmed,b.session_id AS session,b.provider,NOT EXISTS(SELECT 1 FROM coordinators other
        WHERE other.session_id=c.session_id AND other.project_id<>t.project_id) AS uniqueOwner
    FROM threads t LEFT JOIN cli_members m ON m.thread_id=t.id
    LEFT JOIN coordinators c ON c.project_id=t.project_id LEFT JOIN child_bindings b ON b.thread_id=t.id
    WHERE t.id=?`)
  const delivery=db.prepare(`SELECT CASE WHEN d.delivery='native' AND activity.status IS NOT 'running'
      THEN 'unknown' ELSE d.delivery END AS delivery,json_extract(e.verification,'$.status') AS verification
    FROM deliveries d LEFT JOIN run_evidence e ON e.message_id=d.message_id
    LEFT JOIN child_activity activity ON activity.message_id=d.message_id
    JOIN messages m ON m.id=d.message_id LEFT JOIN coordinator_requests r ON r.message_id=d.message_id
    WHERE m.thread_id=? AND m.project_id=? AND d.session_id=? AND d.provider=?
      AND (r.coordinator_id IS NULL OR r.coordinator_id=?)
      AND (d.source IS NOT 'member-chat' OR d.delivery NOT IN ('scheduled','withdrawn'))
    ORDER BY CASE WHEN d.delivery IN ('scheduled','waiting','steering','steered','sending','sent','queued','running')
      OR (d.delivery='native' AND activity.status='running') THEN 0
      WHEN d.delivery='held' THEN 1 ELSE 2 END,d.rowid DESC LIMIT 1`)
  const queue=db.prepare(`SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id
    WHERE m.thread_id=? AND d.session_id=? AND d.provider=? AND d.source='member-chat' AND d.delivery='scheduled' LIMIT 1`)
  const exchange=db.prepare(`SELECT a.thread_id AS source FROM team_exchanges e
    JOIN deliveries d ON d.message_id=e.message_id AND d.delivery='running'
    JOIN messages m ON m.id=d.message_id AND m.project_id=e.project_id
    JOIN task_attempts a1 ON a1.message_id=e.message_id
    JOIN project_tasks a ON a.id=a1.task_id AND a.thread_id=m.thread_id AND a.project_id=e.project_id
      AND a.version=a1.version AND a.attempt=a1.attempt
    JOIN threads source ON source.id=a.thread_id AND source.status='open'
    JOIN child_bindings sb ON sb.thread_id=source.id AND sb.session_id=d.session_id AND sb.provider=d.provider
    JOIN cli_members sm ON sm.thread_id=source.id AND sm.coordinator_id=a.coordinator_id
    JOIN threads peer ON peer.id=e.peer_thread_id AND peer.project_id=a.project_id AND peer.status='open'
    JOIN child_bindings pb ON pb.thread_id=peer.id AND pb.session_id=e.peer_session_id AND pb.provider=e.peer_provider
    JOIN cli_members pm ON pm.thread_id=peer.id AND pm.coordinator_id=a.coordinator_id
    LEFT JOIN task_context tc ON tc.message_id=e.message_id
    LEFT JOIN deliveries reply ON reply.message_id=e.peer_message_id
    WHERE e.invalidated=0 AND e.question_id IS NOT NULL AND e.project_id=? AND a.coordinator_id=?
      AND tc.version IS tc.latest AND (a.thread_id=? OR peer.id=?)
      AND (e.peer_message_id IS NULL OR reply.delivery='running') LIMIT 1`)
  const manual=db.prepare(`SELECT lifecycle,reason FROM member_lifecycle
    WHERE thread_id=? AND coordinator_id=? AND session_id=? AND provider=?`)
  const save=db.prepare(`INSERT INTO member_lifecycle(thread_id,coordinator_id,session_id,provider,lifecycle,reason)
    VALUES (?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET coordinator_id=excluded.coordinator_id,
      session_id=excluded.session_id,provider=excluded.provider,lifecycle=excluded.lifecycle,reason=excluded.reason`)
  const remove=db.prepare('DELETE FROM member_lifecycle WHERE thread_id=?')

  function isOwner(row:ThreadRow|undefined,coordinatorId:string|null) {
    return Boolean(row?.owner && row.owner===coordinatorId && row.coordinator===coordinatorId && row.uniqueOwner &&
      row.session && row.provider && cliProviders.has(row.provider))
  }
  function requireOwner(coordinatorId:string,threadId:string) {
    const row=thread.get(threadId) as ThreadRow|undefined
    if (row?.owner===coordinatorId && row.coordinator===coordinatorId && !row.uniqueOwner) {
      throw new WorkbenchError(409,'此 Codex 会话绑定了多个项目。'+coordinatorUnbindHint)
    }
    if (!row || !isOwner(row,coordinatorId)) throw new WorkbenchError(403,'此托管成员不属于当前 Coordinator。')
    return row
  }
  function observations(threadId:string,row:ThreadRow) {
    const current=row.session && row.provider
      ? delivery.get(threadId,row.projectId,row.session,row.provider,row.coordinator) as DeliveryRow|undefined : undefined
    const managed=isOwner(row,row.coordinator)
    const scheduled=managed && Boolean(queue.get(threadId,row.session,row.provider))
    const question=managed ? exchange.get(row.projectId,row.coordinator,threadId,threadId) as {source:string}|undefined : undefined
    const opinion=managed ? manual.get(threadId,row.coordinator,row.session,row.provider) as {lifecycle:ManualState;reason:string|null}|undefined : undefined
    return {current,question,opinion,scheduled,working:!!current && activeDeliveries.has(current.delivery)}
  }

  return {
    read(threadId:string):MemberLifecycle {
      const row=thread.get(threadId) as ThreadRow|undefined
      if (row?.status==='done') return {lifecycle:'archived'}
      if (!row || (row.owner && !isOwner(row,row.coordinator))) return {lifecycle:'idle'}
      const {current,question,opinion,working,scheduled}=observations(threadId,row)
      if (question?.source===threadId) return {lifecycle:'waiting_peer',lifecycleReason:'正在等待成员答复。'}
      if (working) return {lifecycle:'working'}
      if (current?.delivery==='held') return {lifecycle:'waiting_user',lifecycleReason:'请在原会话确认待处理操作。'}
      if (question) return {lifecycle:'waiting_peer',lifecycleReason:'有成员提问待答复。'}
      if (current?.delivery==='unknown') return {lifecycle:'blocked',lifecycleReason:'上次执行结果待核对。'}
      if (scheduled && row.confirmed) return {lifecycle:'working'}
      if (questions.byThread(threadId)) return {lifecycle:'waiting_user',lifecycleReason:'成员正在等你回复。'}
      if (opinion) return {lifecycle:opinion.lifecycle,...(opinion.reason?{lifecycleReason:opinion.reason}:{})}
      if (current?.verification==='failed') return {lifecycle:'blocked',lifecycleReason:'工作副本未通过检查，请查看文件变更。'}
      if (current?.delivery==='failed') return {lifecycle:'blocked',lifecycleReason:'上次执行失败，请查看派发结果。'}
      return {lifecycle:'idle'}
    },
    set(coordinatorId:string,threadId:string,state:unknown,reason:unknown):void {
      if (!manualStates.has(state)) throw new WorkbenchError(400,'请选择空闲、等待用户、等待成员或受阻。')
      const next=state as ManualState
      const note=next==='idle'?null:readText(reason,'成员状态原因',reasonLimit)
      const row=requireOwner(coordinatorId,threadId)
      if (row.status!=='open') throw new WorkbenchError(409,'请先恢复该成员。')
      const {current,question,working,scheduled}=observations(threadId,row)
      if (working || scheduled || question || current?.delivery==='held' || current?.delivery==='unknown') {
        throw new WorkbenchError(409,'请先确认进行中或待核对的派发。')
      }
      save.run(threadId,coordinatorId,row.session,row.provider,next,note)
    },
    clear(threadId:string):void { remove.run(threadId) },
    checkArchive(coordinatorId:string,threadId:string):void {
      const row=requireOwner(coordinatorId,threadId)
      if (row.status==='done') return
      const {current,question,opinion,working,scheduled}=observations(threadId,row)
      if (current?.delivery==='unknown') throw new WorkbenchError(409,'请先核对中断任务。')
      if (working || scheduled || question || questions.byThread(threadId) || current?.delivery==='held' || opinion?.lifecycle==='waiting_user' || opinion?.lifecycle==='waiting_peer') {
        throw new WorkbenchError(409,'成员仍有执行中或等待处理的任务。')
      }
    }
  }
}
