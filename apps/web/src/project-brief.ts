import {createHash,randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {installReview,deliveryReview} from './delivery-review.ts'
import {installPlanning,planning} from './work-plan.ts'
import {installContext,sharedContext,type ContextRef} from './shared-context.ts'
import {coordinatorUnbindHint,readId,readText,WorkbenchError} from './workbench-store.ts'

type Params = Record<string,unknown>
export type Retry = {taskId:string;version:number}
export const retryInstructions=(version:number,requirements:string,note:string)=>
  `当前任务要求（第 ${version} 版，以本版为准）\n${requirements}\n\n补充说明\n${note}`

function positive(value:unknown,label:string) {
  if (typeof value!=='number' || !Number.isSafeInteger(value) || value<1) {
    throw new WorkbenchError(400,label+'必须是正整数。')
  }
  return value
}

export function retrySpec(p:Params): Retry|undefined {
  if (p.taskId===undefined && p.version===undefined) return
  return {taskId:readId(p.taskId,'任务编号'),version:positive(p.version,'要求版本')}
}

// A task survives a change of requirements. Each attempt is pinned to exactly
// one delivery. Its reply, errors and native recipient remain on that delivery.
export function installBrief(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      coordinator_id TEXT NOT NULL,
      thread_id TEXT NOT NULL REFERENCES threads(id),
      title TEXT NOT NULL,
      owner TEXT NOT NULL,
      version INTEGER NOT NULL,
      attempt INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS tasks_by_owner ON project_tasks(project_id,coordinator_id);
    CREATE TABLE IF NOT EXISTS task_requirements (
      task_id TEXT NOT NULL REFERENCES project_tasks(id),
      version INTEGER NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY(task_id,version)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS task_attempts (
      task_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      version INTEGER NOT NULL,
      message_id TEXT NOT NULL UNIQUE REFERENCES coordinator_requests(message_id),
      verdict TEXT CHECK(verdict IN ('accepted','returned')),
      evidence TEXT,
      PRIMARY KEY(task_id,attempt),
      FOREIGN KEY(task_id,version) REFERENCES task_requirements(task_id,version)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS project_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      coordinator_id TEXT NOT NULL,
      task_id TEXT,
      version INTEGER,
      message_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS events_by_owner ON project_events(project_id,coordinator_id,seq);
    CREATE INDEX IF NOT EXISTS events_by_task ON project_events(task_id,seq);

  `)
  installContext(db)
  installPlanning(db)
  installReview(db)
  // Reinstall once when upgrading an existing pre-context workbench.
  db.exec(`
    DROP TRIGGER IF EXISTS record_project_delivery;
    -- Capture every provider's terminal transition in the same transaction as
    -- the reply, including crash recovery. No transcript or streaming text here.
    CREATE TRIGGER IF NOT EXISTS record_project_delivery_v2 AFTER UPDATE OF delivery ON deliveries
    WHEN OLD.delivery<>NEW.delivery
    BEGIN
      INSERT INTO project_events(project_id,coordinator_id,task_id,version,message_id,kind,created_at)
      SELECT t.project_id,t.coordinator_id,t.id,a.version,a.message_id,
        CASE WHEN a.version<>t.version OR a.attempt<>t.attempt OR ctx.version IS NOT ctx.latest THEN 'stale'
             WHEN NEW.delivery='answered' THEN 'review' ELSE NEW.delivery END,
        CAST(unixepoch('subsec')*1000 AS INTEGER)
      FROM task_attempts a JOIN project_tasks t ON t.id=a.task_id
        LEFT JOIN task_context ctx ON ctx.message_id=a.message_id WHERE a.message_id=NEW.message_id;
      INSERT INTO project_events(project_id,coordinator_id,message_id,kind,created_at)
      SELECT m.project_id,NEW.session_id,m.id,'notice.'||NEW.delivery,CAST(unixepoch('subsec')*1000 AS INTEGER)
      FROM child_reports r JOIN messages m ON m.id=r.message_id WHERE r.message_id=NEW.message_id;
    END;
    CREATE TRIGGER IF NOT EXISTS record_project_notice AFTER INSERT ON child_reports
    BEGIN
      INSERT INTO project_events(project_id,coordinator_id,message_id,kind,created_at)
      SELECT m.project_id,d.session_id,m.id,'notice.waiting',m.created_at
      FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE m.id=NEW.message_id;
    END;
  `)
}

const current = `FROM project_tasks t
  JOIN task_requirements q ON q.task_id=t.id AND q.version=t.version
  JOIN task_attempts a ON a.task_id=t.id AND a.attempt=t.attempt
  JOIN deliveries d ON d.message_id=a.message_id
  LEFT JOIN messages r ON r.id=d.reply_id
  LEFT JOIN task_context ctx ON ctx.message_id=a.message_id
  LEFT JOIN child_bindings b ON b.thread_id=t.thread_id`
const status = `CASE
  WHEN t.version<>a.version OR ctx.version IS NOT ctx.latest OR b.session_id IS NOT d.session_id OR b.provider IS NOT d.provider THEN 'stale'
  WHEN a.verdict IS NOT NULL THEN a.verdict
  WHEN EXISTS(SELECT 1 FROM delivery_grants g JOIN invalid_batches i ON i.batch_id=g.batch_id WHERE g.message_id=d.message_id) THEN 'stale'
  WHEN d.delivery='waiting_user' THEN 'waiting_user'
  WHEN d.delivery='answered' AND r.id IS NOT NULL THEN 'review'
  WHEN d.delivery IN ('sending','sent','running','queued','scheduled') THEN 'running'
  ELSE 'blocked' END`

const contextFields='ctx.name AS contextName,ctx.version AS inputVersion,ctx.latest AS latestVersion'
function withContext({contextName:name,inputVersion:version,latestVersion:latest,...row}:Record<string,unknown>) {
  return name ? {...row,context:{name,version,latest}} : row
}

// Keep the read-only briefing short. The task record and original delivery
// retain the full requirements, verification notes and reply separately.
const preview=(column:string)=>`CASE WHEN length(${column})>600 THEN substr(${column},1,600)||'…（节选）' ELSE ${column} END`

export function projectBrief(db:DatabaseSync, transaction:<T>(fn:()=>T,mode?:'BEGIN')=>T,home:string) {
  const contexts=sharedContext(db)
  const plans=planning(db)
  const delivery=deliveryReview(db,transaction,home)
  const projects = db.prepare('SELECT project_id AS id FROM coordinators WHERE session_id=?')
  function scope(value:unknown) {
    const coordinator=readId(value,'Coordinator')
    const rows=projects.all(coordinator)
    if (rows.length>1) throw new WorkbenchError(409,'此 Codex 会话绑定了多个项目。'+coordinatorUnbindHint)
    if (rows.length!==1) throw new WorkbenchError(403,'需要唯一、已绑定的项目。')
    return {projectId:String(rows[0].id),coordinator}
  }
  const task = db.prepare(`SELECT t.*,a.message_id,d.delivery,q.text,${contextFields},${status} AS status ${current}
    WHERE t.id=? AND t.project_id=? AND t.coordinator_id=?`)
  const event = db.prepare(`INSERT INTO project_events(project_id,coordinator_id,task_id,version,message_id,kind,created_at)
    VALUES (?,?,?,?,?,?,?)`)
  const list = db.prepare(`SELECT t.id,t.title,t.owner,t.thread_id AS threadId,t.version,t.attempt,
    a.message_id AS messageId,a.version AS runVersion,
    (SELECT batch_id FROM delivery_grants WHERE message_id=a.message_id) AS batch,${contextFields},${status} AS status,d.delivery,
    ${preview('q.text')} AS requirement,${preview("coalesce(r.text,d.error,'')")} AS summary,
    ${preview('a.evidence')} AS evidence,
    (SELECT created_at FROM project_events WHERE task_id=t.id ORDER BY seq DESC LIMIT 1) AS updatedAt
    ${current} WHERE t.project_id=? AND t.coordinator_id=? ORDER BY updatedAt DESC,t.rowid DESC`)
  const inbox = db.prepare(`SELECT m.id,a.thread_id AS threadId,t.title AS owner,${preview('m.text')} AS text,
    d.delivery,m.created_at AS createdAt FROM child_reports a JOIN messages m ON m.id=a.message_id
    JOIN deliveries d ON d.message_id=m.id JOIN threads t ON t.id=a.thread_id
    JOIN child_bindings b ON b.thread_id=t.id AND b.session_id=a.session_id AND b.provider=a.provider
    WHERE m.project_id=? AND d.session_id=? AND d.delivery NOT IN ('cancelled','withdrawn')
    ORDER BY m.rowid DESC`)
  const latest = db.prepare('SELECT coalesce(max(seq),0) AS seq FROM project_events WHERE project_id=? AND coordinator_id=?')
  const changes = db.prepare(`SELECT seq,task_id AS taskId,version,message_id AS messageId,kind,created_at AS createdAt
    FROM project_events WHERE project_id=? AND coordinator_id=? AND seq>? ORDER BY seq LIMIT 101`)
  function snapshot(projectId:string,coordinator:string) {
    const docs=contexts.list(projectId,coordinator)
    const plan=plans.read(projectId,coordinator)
    return {seq:Number(latest.get(projectId,coordinator)!.seq),tasks:list.all(projectId,coordinator).map(({batch,...row})=>({
      ...withContext(row),...(batch?delivery.summary(String(row.messageId)):{})
    })),
      ...(plan?{plan}:{}),...(docs.length?{contexts:docs}:{}),
      inbox:inbox.all(projectId,coordinator)}
  }
  function recordDecision(op:'revise'|'review',p:Params) {
    const {projectId,coordinator}=scope(p.coordinatorId)
    const id=readId(p.taskId,'任务编号')
    const request=readId(p.requestId,'请求编号')
    const version=positive(p.version,'要求版本')
    const revision=op==='revise'
    const text=readText(p.text,revision?'新要求':'核对依据',revision?30000:4000)
    const message=revision?null:readId(p.messageId,'派发编号')
    const verdict=revision?null:p.verdict==='accept'?'accepted':p.verdict==='return'?'returned':null
    if (!revision && !verdict) throw new WorkbenchError(400,'验收操作无效。')
    const row=task.get(id,projectId,coordinator)
    if (!row) throw new WorkbenchError(403,'任务不属于当前 Coordinator。')
    const fingerprint=createHash('sha256').update(JSON.stringify([op,coordinator,projectId,id,version,message,verdict,text])).digest('hex')
    const prior=db.prepare('SELECT fingerprint FROM receipts WHERE request_id=?').get(request)
    const receipt={taskId:id,version:revision?version+1:version}
    if (prior) {
      if (prior.fingerprint!==fingerprint) throw new WorkbenchError(409,'请求编号已使用。')
      return receipt
    }
    if (row.version!==version) throw new WorkbenchError(409,'要求版本已更新，请重新读取简报。')
    if (revision) {
      db.prepare('INSERT INTO task_requirements VALUES (?,?,?)').run(id,version+1,text)
      db.prepare('UPDATE project_tasks SET version=version+1 WHERE id=?').run(id)
    } else {
      if (message!==row.message_id || row.status!=='review') throw new WorkbenchError(409,'只能核对当前版本待验收的交付。')
      if (verdict==='accepted') {
        delivery.canAccept(String(message))
        const run=db.prepare(`SELECT json_extract(e.verification,'$.status') AS status FROM member_work w
          LEFT JOIN run_evidence e ON e.message_id=? WHERE w.thread_id=?`).get(message,row.thread_id)
        if(run && (!run.status || run.status==='failed')) throw new WorkbenchError(409,'请先取得变更记录并修正未通过的验收。')
      }
      db.prepare('UPDATE task_attempts SET verdict=?,evidence=? WHERE message_id=?').run(verdict,text,message)
    }
    event.run(projectId,coordinator,id,receipt.version,row.message_id,verdict ?? 'revised',Date.now())
    db.prepare('INSERT INTO receipts VALUES (?,?,?)').run(request,fingerprint,id)
    db.exec('UPDATE state SET version=version+1')
    return receipt
  }
  return {
    snapshot,plans,delivery,
    plan(p:Params) { return transaction(()=>plans.save(scope(p.coordinatorId),p)) },
    publish(p:Params) { return transaction(()=>contexts.publish(scope(p.coordinatorId),p)) },
    context(p:Params) { return transaction(()=>contexts.read(scope(p.coordinatorId),p),'BEGIN') },
    details(p:Params) {
      return transaction(()=>{
        const {projectId,coordinator}=scope(p.coordinatorId)
        const id=readId(p.taskId,'任务编号')
        const info=task.get(id,projectId,coordinator)
        if (!info) throw new WorkbenchError(403,'任务不属于当前 Coordinator。')
        const requirements=db.prepare('SELECT version,text FROM task_requirements WHERE task_id=? ORDER BY version').all(id)
        const attempts=db.prepare(`SELECT a.attempt,a.version,a.message_id AS messageId,d.delivery,
          a.verdict,a.evidence,m.created_at AS startedAt,${contextFields} FROM task_attempts a
          LEFT JOIN task_context ctx ON ctx.message_id=a.message_id
          JOIN deliveries d ON d.message_id=a.message_id JOIN messages m ON m.id=d.message_id
          WHERE task_id=? ORDER BY attempt`).all(id)
        return {id,title:info.title,owner:info.owner,threadId:info.thread_id,version:info.version,
          status:info.status,requirements,attempts:attempts.map(row=>({...withContext(row),...delivery.summary(String(row.messageId))})),
          ...(info.contextName?{context:{name:info.contextName,version:info.inputVersion,latest:info.latestVersion}}:{})}
      },'BEGIN')
    },
    // Called by binding changes within the same transaction. Historical
    // evidence stays with the original recipient, even across rebinds.
    bindingChanged(threadId:string) {
      db.prepare(`INSERT INTO project_events(project_id,coordinator_id,task_id,version,message_id,kind,created_at)
        SELECT t.project_id,t.coordinator_id,t.id,t.version,a.message_id,'binding',?
        FROM project_tasks t JOIN task_attempts a ON a.task_id=t.id AND a.attempt=t.attempt
        WHERE t.thread_id=?`).run(Date.now(),threadId)
    },
    read(p:Params) {
      return transaction(()=>{
        const {projectId,coordinator}=scope(p.coordinatorId)
        const after=p.after===undefined || p.after===0 ? 0 : positive(p.after,'变化编号')
        const brief=p.delta===true ? {seq:Number(latest.get(projectId,coordinator)!.seq)} : snapshot(projectId,coordinator)
        if (after>brief.seq) throw new WorkbenchError(409,'变化编号超出当前项目范围，请重新读取。')
        const rows=changes.all(projectId,coordinator,after)
        const more=rows.length>100
        return {...brief,mode:plans.mode(projectId),changes:rows.slice(0,100),more,next:more?rows[99].seq:brief.seq}
      },'BEGIN')
    },
    // Called inside the same write transaction as creation of the delivery.
    // Revisions never dispatch work. A deliberate retry includes the current
    // requirements even if the original conversation still contains old ones.
    attach(projectId:string,coordinator:string,threadId:string,messageId:string,text:string,retry?:Retry,title?:string,ref?:ContextRef,development=false) {
      const id=retry?.taskId ?? randomUUID()
      const version=retry?.version ?? 1
      let attempt=1
      if (retry) {
        const row=task.get(id,projectId,coordinator)
        if (!row || row.thread_id!==threadId || row.version!==version) throw new WorkbenchError(409,'请核对任务、负责人和最新版本。')
        if (!development && db.prepare('SELECT 1 FROM delivery_grants WHERE message_id=?').get(row.message_id)) {
          throw new WorkbenchError(409,'代码任务只能通过新的交付批次返工。')
        }
        if (row.contextName && row.contextName!==ref?.name) throw new WorkbenchError(409,'请沿用原共享资料并指定最新版本。')
        if (!['answered','failed','cancelled','withdrawn','waiting_user'].includes(String(row.delivery)) ||
            !['stale','returned','blocked'].includes(String(row.status))) {
          throw new WorkbenchError(409,'请先核对上次执行结果，退回或修订后再派。')
        }
        const same=db.prepare(`SELECT 1 FROM deliveries last JOIN deliveries next
          ON last.session_id=next.session_id AND last.provider=next.provider
          WHERE last.message_id=? AND next.message_id=?`).get(row.message_id,messageId)
        if (!same) throw new WorkbenchError(409,'原任务的会话绑定已变更。')
        attempt=Number(row.attempt)+1
        text=readText(retryInstructions(version,String(row.text),text),'任务',32000)
        db.prepare('UPDATE messages SET text=? WHERE id=?').run(text,messageId)
        db.prepare('UPDATE project_tasks SET attempt=? WHERE id=?').run(attempt,id)
      } else {
        db.prepare(`INSERT INTO project_tasks(id,project_id,coordinator_id,thread_id,title,owner,version,attempt)
          SELECT ?,?,?,t.id,?,CASE WHEN b.provider IN ('claude-cli','agy-cli','codex-cli') THEN b.session_name ELSE t.title END,1,1
          FROM threads t JOIN child_bindings b ON b.thread_id=t.id WHERE t.id=?`)
          .run(id,projectId,coordinator,title || text.split('\n',1)[0].slice(0,100).toWellFormed(),threadId)
        db.prepare('INSERT INTO task_requirements VALUES (?,?,?)').run(id,version,text)
      }
      db.prepare('INSERT INTO task_attempts(task_id,attempt,version,message_id) VALUES (?,?,?,?)')
        .run(id,attempt,version,messageId)
      event.run(projectId,coordinator,id,version,messageId,'assigned',Date.now())
      return ref ? contexts.attach({projectId,coordinator},messageId,ref,text) : text
    },
    decide(op:'revise'|'review',p:Params) {return transaction(()=>recordDecision(op,p))},
    acceptInTransaction(p:Params) {
      if(!db.isTransaction || p.verdict!=='accept') throw Error('Expected a scoped review transaction')
      return recordDecision('review',p)
    },
  }
}
