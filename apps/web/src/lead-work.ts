import {createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import type {Input,Lead} from './lead-store.ts'
import {WorkbenchError} from './workbench-store.ts'

export function installWork(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_work_pauses(
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      conversation TEXT UNIQUE NOT NULL, paused_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lead_inputs(
      order_id TEXT NOT NULL REFERENCES lead_orders(id) ON DELETE CASCADE,
      parent TEXT NOT NULL REFERENCES lead_orders(id) ON DELETE CASCADE,
      PRIMARY KEY(order_id,parent)
    ) STRICT;
  `)
}
const fail=(message:string):never=>{throw new WorkbenchError(409,message)}
type QueueChange={stamp:string;users:number;reports:number}

// This hold belongs to the project. Resolving an account hold, switching work
// styles or reconnecting a desktop does not grant permission to continue.
export function projectWork(db:DatabaseSync,queueChange:(lead:Lead)=>QueueChange|undefined) {
  const select=db.prepare('SELECT paused_at FROM lead_work_pauses WHERE project_id=? AND conversation=?')
  const paused=(lead:Lead)=>!!select.get(lead.projectId,lead.conversation)
  const waiting=db.prepare(`SELECT o.id,o.state,o.priority,d.message_id,d.delivery FROM lead_orders o
    LEFT JOIN receipts r ON r.request_id=o.id LEFT JOIN deliveries d ON d.message_id=r.result_id
    WHERE o.conversation=? AND (o.state IN ('queued','suggested','starting') OR d.delivery='scheduled') ORDER BY o.rowid`)
  const running=db.prepare("SELECT 1 FROM lead_turns WHERE project_id=? AND status='running'")
  function review(lead:Lead) {
    const row=select.get(lead.projectId,lead.conversation)
    if(!row) return
    const queue=queueChange(lead)
    const orders=waiting.all(lead.conversation)
    const settling=!!running.get(lead.projectId)
    const stamp=settling?null:createHash('sha256').update(JSON.stringify(
      [lead.projectId,lead.conversation,lead.version,row.paused_at,queue?.stamp,orders])).digest('hex')
    return {since:row.paused_at,stamp,settling,users:queue?.users??0,reports:queue?.reports??0,
      scheduled:orders.filter(o=>o.delivery==='scheduled').length,approved:orders.filter(o=>o.state==='queued').length,
      suggestions:orders.filter(o=>o.state==='suggested').length}
  }
  function change(lead:Lead,p:Input) {
    if(p.type==='holdProject') {
      if(paused(lead)) return fail('项目已暂停。')
      db.prepare('INSERT INTO lead_work_pauses VALUES(?,?,?)').run(lead.projectId,lead.conversation,Date.now())
    } else {
      const current=review(lead)
      if(p.confirm!==true || !current?.stamp || p.stamp!==current.stamp) return fail('待处理内容已更新，请重新核对后继续。')
      db.prepare('DELETE FROM lead_work_pauses WHERE project_id=? AND conversation=?').run(lead.projectId,lead.conversation)
    }
    // Invalidate stale browser tabs and any earlier, in-flight tool request,
    // even if the user resumes before a previous response arrives.
    const version=lead.version+1
    db.prepare('UPDATE lead_settings SET version=? WHERE project_id=?').run(version,lead.projectId)
    db.prepare('UPDATE lead_versions SET version=? WHERE project_id=?').run(version,lead.projectId)
    return {id:lead.conversation,version}
  }
  return {paused,review,change}
}
