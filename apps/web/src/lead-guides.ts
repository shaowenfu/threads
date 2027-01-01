import type {DatabaseSync} from 'node:sqlite'
import {readText,WorkbenchError} from './workbench-store.ts'
import {sharedContext} from './shared-context.ts'
import type {Input,Lead} from './lead-store.ts'

export type Guide={version:number;goal:string;constraints:string;acceptance:string;updated:number}
export function installGuides(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_guides(
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,conversation TEXT NOT NULL,
      version INTEGER NOT NULL,goal TEXT NOT NULL,constraints_text TEXT NOT NULL,acceptance TEXT NOT NULL,
      updated INTEGER NOT NULL,PRIMARY KEY(conversation,version)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lead_order_guides(
      order_id TEXT PRIMARY KEY REFERENCES lead_orders(id) ON DELETE CASCADE,
      original INTEGER NOT NULL, checked INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lead_turn_guides(
      turn_id TEXT PRIMARY KEY REFERENCES lead_turns(id) ON DELETE CASCADE,version INTEGER NOT NULL
    ) STRICT;
  `)
}

const empty:Guide={version:0,goal:'',constraints:'',acceptance:'',updated:0}
const conflict=(message:string):never=>{throw new WorkbenchError(409,message)}

export function projectGuides(db:DatabaseSync) {
  const read=db.prepare(`SELECT version,goal,constraints_text AS constraints,acceptance,updated FROM lead_guides
    WHERE conversation=? AND project_id=? ORDER BY version DESC LIMIT ?`)
  const current=(lead:Lead)=>(read.get(lead.conversation,lead.projectId,1) as Guide|undefined)??empty
  const record=db.prepare(`INSERT INTO lead_guides VALUES(?,?,?,?,?,?,?)`)
  const remember=db.prepare('INSERT INTO lead_turn_guides VALUES(?,?)')
  const receipt=db.prepare('INSERT INTO lead_order_guides VALUES(?,?,?)')
  const confirm=db.prepare(`INSERT INTO lead_order_guides VALUES(?,0,?)
    ON CONFLICT(order_id) DO UPDATE SET checked=excluded.checked`)
  const recheck=db.prepare(`UPDATE lead_orders SET state='suggested',reason='项目要求或背景已更新，请重新核对派单。',updated=?
    WHERE conversation=? AND state IN ('suggested','queued')`)
  // A Desktop assignment already in the local FIFO has a delivery receipt.
  // Preserve it as withdrawn instead of creating a second untracked request.
  const withdraw=db.prepare(`UPDATE deliveries SET delivery='withdrawn',error='项目要求或背景已更新。请检查原派单后决定是否重试。'
    WHERE delivery='scheduled' AND message_id IN (
      SELECT r.result_id FROM lead_orders o JOIN receipts r ON r.request_id=o.id
      JOIN coordinator_requests cr ON cr.message_id=r.result_id
      WHERE o.conversation=? AND cr.coordinator_id=?)`)
  const materials=sharedContext(db)
  const scope=(lead:Lead)=>({projectId:lead.projectId,coordinator:lead.owner})
  function save(lead:Lead,p:Input) {
    const old=current(lead)
    if(p.confirm!==true || p.guideVersion!==old.version) return conflict('项目要求已更新，请比较最新版本后再保存。')
    const field=(key:string,label:string,limit:number)=>{
      if(typeof p[key]!=='string') throw new WorkbenchError(400,'请提供完整的项目要求。')
      const value=readText(p[key],label,limit,true)
      if(/[\u0001-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)) throw new WorkbenchError(400,'请去掉不可见的控制字符。')
      return value
    }
    const goal=field('goal','目标',600),constraints=field('constraints','约束',1600),acceptance=field('acceptance','验收条件',800)
    if(goal===old.goal && constraints===old.constraints && acceptance===old.acceptance) {
      return {id:lead.conversation,guideVersion:old.version}
    }
    const version=old.version+1,now=Date.now()
    record.run(lead.projectId,lead.conversation,version,goal,constraints,acceptance,now)
    return {id:lead.conversation,guideVersion:version,version:reconsider(lead)}
  }
  function reconsider(lead:Lead) {
    recheck.run(Date.now(),lead.conversation)
    withdraw.run(lead.conversation,lead.owner)
    return invalidate(lead)
  }
  function invalidate(lead:Lead) {
    // A turn can be in flight during an edit. Old tool responses, consents
    // and prompts referring to the previous revision must not launch work.
    const next=lead.version+1
    if(!db.prepare(`UPDATE lead_settings SET version=?,config=json_set(config,'$.assistantSince',?)
       WHERE project_id=? AND version=? AND conversation=?`).run(next,next,lead.projectId,lead.version,lead.conversation).changes) {
      return conflict('模型设置已变化，请重新核对。')
    }
    db.prepare('UPDATE lead_versions SET version=? WHERE project_id=?').run(next,lead.projectId)
    return next
  }
  return {
    save,current,reconsider,
    readSource(lead:Lead,p:Input) {
      return materials.read(scope(lead),{name:p.name,version:p.sourceVersion})
    },
    saveSource(lead:Lead,p:Input) {
      if(p.confirm!==true) return conflict('请确认共享资料的可见范围和版本。')
      const saved=materials.publish(scope(lead),{name:p.name,version:p.sourceVersion,text:p.text,requestId:p.requestId})
      // Reuse the local library and dispatch links. Changing one source only
      // expires its own references. Never silently update submitted tasks.
      return {id:saved.name,sourceVersion:saved.version,version:invalidate(lead)}
    },
    history:(lead:Lead)=>read.all(lead.conversation,lead.projectId,10) as Guide[],
    trackTurn:(lead:Lead,id:string)=>remember.run(id,current(lead).version),
    trackOrder(lead:Lead,id:string) {
      const {version}=current(lead)
      receipt.run(id,version,version)
    },
    confirm:(lead:Lead,id:string)=>confirm.run(id,current(lead).version),
  }
}
