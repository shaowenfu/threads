import type {DatabaseSync} from 'node:sqlite'

export type Exchange = {
  from:string; to:string; threadId:string; messageId:string; runId:string
  taskId?:string; version?:number; attempt?:number; status?:string
  kind:'assignment'|'report'|'peer'|'response'|'notice'
}

// The two panes are projections of the same receipt. Never use message text,
// timestamps or the presence of a provider to classify a user's direct chat.
export function exchangeIndex(db:DatabaseSync) {
  // A thread may have had several residents. Only the dispatch receipt
  // identifies the recipient at that time. CLI receipts store model settings
  // here and incoming notices store the Coordinator's name.
  const deliveries=db.prepare(`
    SELECT d.message_id,d.reply_id,d.delivery,t.id,t.title,c.coordinator_id,
           CASE WHEN c.message_id IS NOT NULL AND d.provider IN ('codex-desktop','antigravity')
             THEN CASE WHEN instr(d.session_name,d.session_id)=0 THEN d.session_name ELSE '' END
           END AS resident,
           a.task_id,a.version,a.attempt
    FROM deliveries d JOIN messages m ON m.id=d.message_id
    LEFT JOIN coordinator_requests c ON c.message_id=m.id
    LEFT JOIN child_reports r ON r.message_id=m.id
    JOIN threads t ON t.id=coalesce(r.thread_id,m.thread_id) AND t.project_id=m.project_id
    LEFT JOIN task_attempts a ON a.message_id=m.id
    WHERE c.message_id IS NOT NULL OR r.message_id IS NOT NULL`)
  const peers=db.prepare(`
    SELECT e.question_id,e.answer_id,e.message_id,e.peer_message_id,p.reply_id,p.delivery,
      s.title AS sender,s.id AS origin,r.title AS receiver,r.id AS destination,a.task_id,a.version,a.attempt
    FROM team_exchanges e JOIN messages m ON m.id=e.message_id
    JOIN threads s ON s.id=m.thread_id AND s.project_id=e.project_id
    JOIN threads r ON r.id=e.peer_thread_id AND r.project_id=e.project_id
    JOIN task_attempts a ON a.message_id=e.message_id
    LEFT JOIN deliveries p ON p.message_id=e.peer_message_id WHERE e.question_id IS NOT NULL`)
  return function read() {
    const index=new Map<string,Exchange>()
    for (const d of deliveries.all()) {
      const notice=!d.coordinator_id
      const runId=String(d.message_id)
      const member=d.resident==null?String(d.title):String(d.resident).trim() || '桌面成员'
      const [from,to]=notice?[member,'Coordinator']:['Coordinator',member]
      const link={threadId:String(d.id),runId,status:String(d.delivery),
        ...(d.task_id?{taskId:String(d.task_id),version:Number(d.version),attempt:Number(d.attempt)}:{})}
      index.set(runId,{...link,from,to,messageId:runId,kind:notice?'notice':'assignment'})
      const reply={...link,from:to,to:from,messageId:String(d.reply_id??runId),kind:notice?'response' as const:'report' as const}
      if (d.reply_id) index.set(String(d.reply_id),reply)
      if (!notice) index.set('report-'+runId,reply)
    }
    for (const p of peers.all()) {
      const put=(id:unknown,thread:unknown,answer:boolean)=>{
        if (!id) return
        index.set(String(id),{kind:'peer',messageId:String(id),threadId:String(thread),runId:String(p.message_id),
          from:String(answer?p.receiver:p.sender),to:String(answer?p.sender:p.receiver),
          taskId:String(p.task_id),version:Number(p.version),attempt:Number(p.attempt),status:String(p.delivery??'waiting')})
      }
      put(p.question_id,p.origin,false)
      put(p.peer_message_id,p.destination,false)
      put(p.reply_id,p.destination,true)
      put(p.answer_id,p.origin,true)
    }
    return index
  }
}
