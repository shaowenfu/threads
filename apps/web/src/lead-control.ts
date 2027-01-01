import {createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import type {Input,Lead} from './lead-store.ts'
import {WorkbenchError} from './workbench-store.ts'

type Role='member'|'coordinator'
type Kind='legacy'|'local'|'desktop'|'managed'
type Route={owner:string;name:string;path:string;managed:number;nativeId:string|null;
  role:Role|null;kind:Kind|null;threadId:string|null;resumeAfter:string|null;version:number|null;local:number|null}
export type Handoff={role:Role;name:string;managed:boolean;threadId:string|null}
export type IdleProof={project:string;path:string;owner:string;version:number;lastTurn:string|null}

function conflict(message:string):never {throw new WorkbenchError(409,message)}

// A route is a role on the original project identity, not a second coordinator.
// Never accept the session, directory, or history boundary from the HTTP body.
export function leadControl(db:DatabaseSync,createThread:(project:string,title:string)=>string,
    busy:(project:string,allowReported:boolean)=>boolean) {
  const original=db.prepare(`SELECT c.session_id AS owner,c.name,p.path,l.project_id IS NOT NULL AS managed,
    l.native_id AS nativeId,k.role,k.kind,k.thread_id AS threadId,k.resume_after AS resumeAfter,s.version,s.local
    FROM coordinators c JOIN projects p ON p.id=c.project_id
    LEFT JOIN managed_leads l ON l.project_id=c.project_id AND l.session_id=c.session_id
    LEFT JOIN lead_settings s ON s.project_id=c.project_id AND s.owner=c.session_id
    LEFT JOIN lead_control k ON k.project_id=c.project_id WHERE c.project_id=?`)
  const route=(project:string)=>original.get(project) as Route|undefined
  const bound=db.prepare('SELECT thread_id,provider FROM child_bindings WHERE session_id=?')
  const insert=db.prepare("INSERT INTO child_bindings(thread_id,session_id,session_name,provider) VALUES (?,?,?,'codex-desktop')")
  const identity=db.prepare(`SELECT 1 FROM coordinators c LEFT JOIN managed_leads l ON l.project_id=c.project_id
    WHERE c.project_id<>? AND (c.session_id=? OR l.native_id=?)`)
  const privateTurns=db.prepare(`SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id
    WHERE m.project_id=? AND d.session_id=? AND m.thread_id=? AND d.delivery NOT IN ('withdrawn','failed')`)
  const cursor=db.prepare('SELECT last_turn FROM desktop_sync WHERE project_id=?')
  const unknown=db.prepare(`SELECT m.id,m.created_at AS createdAt,m.thread_id AS threadId
    FROM deliveries d JOIN messages m ON m.id=d.message_id
    LEFT JOIN lead_handoff_checks h ON h.message_id=m.id
    WHERE m.project_id=? AND d.session_id=? AND d.delivery='unknown' AND h.message_id IS NULL
    ORDER BY m.rowid`)
  function pendingCheck(project:string) {
    const r=route(project)
    if(!r || r.kind==='local') return
    const items=unknown.all(project,r.owner)
    if(!items.length) return
    return {items,stamp:createHash('sha256').update(JSON.stringify([project,r.owner,r.version,items])).digest('hex')}
  }
  const hasHistory=db.prepare('SELECT 1 FROM desktop_items WHERE project_id=?')
  const hasManaged=db.prepare('SELECT 1 FROM managed_leads WHERE project_id=?')
  function legacyDesktopMember(project:string,r:Route) {
    return r.kind==='legacy' && r.role==='member' && r.local===0 && r.version!==null &&
      !!r.owner && !!r.path && !r.threadId && !hasManaged.get(project)
  }
  const optional=(project:string,r:Route)=>r.kind==='desktop' || r.kind==='managed' && !!r.nativeId || legacyDesktopMember(project,r)
  function describe(project:string):Handoff|undefined {
    const row=route(project)
    if(row?.role && optional(project,row)) return {role:row.role,name:row.name,managed:!!row.managed,threadId:row.threadId}
  }
  function target(project:string,p:Input) {
    const r=route(project)
    if(!r || r.managed || r.kind==='local' || p.version!==(r.version??0)) return
    if(p.type==='configure' && p.consent===true && p.adopt===true && p.expectedOwner===r.owner &&
      (!r.kind || r.kind==='legacy')) return r
    if(p.type==='handoff' && p.confirm===true && (r.kind==='desktop' || legacyDesktopMember(project,r)) &&
      (p.role==='member' || p.role==='coordinator') && p.role!==r.role) return r
  }
  function check(project:string,r:Route,p:Input,proof?:IdleProof) {
    // A cached progress pill can outlive an interrupted sync. A fresh idle
    // proof clears that indication, but cannot resolve a delivery or review.
    if(!r.managed && proof && proof.owner===r.owner && proof.path===r.path && proof.project===project &&
        proof.version===(r.version??0)) {
      db.prepare(`UPDATE desktop_activity SET data=json_set(data,'$.status','unconfirmed')
        WHERE project_id=? AND json_extract(data,'$.status')='running'`).run(project)
    }
    if(busy(project,p.allowReported===true)) return conflict('请先处理执行中、排队或结果待核对的工作，再交接主会话。')
    const id=r.nativeId??r.owner
    if(identity.get(project,id,id) || identity.get(project,r.owner,r.owner)) return conflict('原会话的项目归属发生冲突。')
    const child=bound.get(id)
    if(child && (child.thread_id!==r.threadId || child.provider!=='codex-desktop' || r.role!=='member')) {
      return conflict('原会话已被其他成员占用。')
    }
    // Acknowledging an old unknown receipt permits this handoff only.
    // Never mark it successful, submit it again or unlock a dependent task.
    const pending=pendingCheck(project)
    if(pending?.stamp!==p.handoffStamp) return conflict('请先核对原 Codex 中结果不明的消息，再确认交接。')
    if(pending) {
      const save=db.prepare('INSERT INTO lead_handoff_checks VALUES (?,?)')
      for(const item of pending.items) save.run(item.id,Date.now())
    }
    if(r.managed) return
    if(!proof || proof.owner!==r.owner || proof.path!==r.path || proof.project!==project ||
        proof.version!==(r.version??0)) return conflict('无法确认原 Codex 已空闲，请打开原项目的会话并检查队列。')
    if(!proof.lastTurn && (cursor.get(project) || hasHistory.get(project) || r.threadId && privateTurns.get(project,r.owner,r.threadId))) {
      return conflict('未能核对原 Codex 的历史位置。已保留当前角色。')
    }
  }
  function configure(project:string,local:boolean,p:Input,proof?:IdleProof) {
    const r=route(project)!
    if(r.kind && r.kind!=='legacy') {
      if(r.role==='coordinator') return conflict('请先交回自建主会话，再调整模型设置。')
      return
    }
    const kind=r.managed?'managed':local?'local':'desktop'
    let threadId:string|null=null
    if(kind==='desktop') {
      if(p.adopt!==true) return conflict('请确认将原 Codex 主会话移到右栏。')
      check(project,r,p,proof)
      threadId=createThread(project,r.name)
      insert.run(threadId,r.owner,r.name)
    } else if(kind==='managed') check(project,r,p)
    db.prepare(`INSERT INTO lead_control(project_id,role,kind,thread_id) VALUES (?,'member',?,?)
      ON CONFLICT(project_id) DO UPDATE SET role='member',kind=excluded.kind,thread_id=excluded.thread_id`)
      .run(project,kind,threadId)
  }
  function transfer(lead:Lead,p:Input,proof:IdleProof|undefined,detach:(lead:Lead,threadId:string)=>void) {
    const {projectId:project,owner,version}=lead
    const r=route(project)
    if(!r || !optional(project,r) || !r.role || r.owner!==owner || p.version!==version || version!==r.version ||
      p.confirm!==true || p.role===r.role || p.role!=='coordinator' && p.role!=='member') {
      return conflict('请重新核对原会话、当前角色和交接确认。')
    }
    check(project,r,p,proof)
    let after:string|null=null
    const legacy=legacyDesktopMember(project,r)
    const kind=legacy?'desktop':r.kind
    let threadId=r.threadId
    if(kind==='desktop') {
      // Pre-upgrade projects retained the original owner without a right-pane
      // thread. Reserve one now so a later handoff can reuse the same identity.
      if(legacy) threadId=createThread(project,r.name)
      if(!threadId) return conflict('请核对原成员绑定。')
      if(p.role==='coordinator') {
        if(!legacy) {
          // Neither a queued grant nor its approval survives a role change.
          detach(lead,threadId)
          if(!db.prepare("DELETE FROM child_bindings WHERE thread_id=? AND session_id=? AND provider='codex-desktop'")
            .run(threadId,owner).changes) return conflict('原成员已改变。')
        }
        after=proof!.lastTurn
        db.prepare('DELETE FROM desktop_sync WHERE project_id=?').run(project)
        if(after) db.prepare('INSERT INTO desktop_sync VALUES (?,?)').run(project,after)
      } else {
        insert.run(threadId,owner,r.name)
      }
    }
    db.prepare('UPDATE lead_control SET role=?,kind=?,thread_id=?,resume_after=? WHERE project_id=?')
      .run(p.role,kind,threadId,after,project)
    // Detaching an existing grant may already have incremented this version.
    db.prepare('UPDATE lead_settings SET version=? WHERE project_id=?').run(version+1,project)
    db.prepare('UPDATE lead_versions SET version=? WHERE project_id=?').run(version+1,project)
    return {id:lead.conversation,version:version+1}
  }
  return {route,describe,target,configure,transfer,pendingCheck}
}
