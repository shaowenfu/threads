import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import type {DatabaseSync} from 'node:sqlite'
import {readId,readText,WorkbenchError} from './workbench-store.ts'

type Params=Record<string,unknown>
const teamPath=fileURLToPath(new URL('../../client/src/team.ts',import.meta.url))
type Scope={projectId:string;coordinator:string}
export type Mode='work'|'create'
type Step={id:string; title:string; owner:string; status:string; critical:boolean; dependsOn:string[]; evidence?:string}
type Plan={version:number;goal:string;steps:Step[];ready:string[]}

export function installPlanning(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_modes (
      project_id TEXT PRIMARY KEY REFERENCES projects(id),
      mode TEXT NOT NULL CHECK(mode IN ('create','work'))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS work_plans (
      project_id TEXT NOT NULL REFERENCES projects(id),coordinator_id TEXT NOT NULL,
      version INTEGER NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(project_id,coordinator_id,version)
    ) STRICT;
  `)
}

function validate(input:unknown,version:number):Plan {
  function invalid(reason:string):never { throw new WorkbenchError(400,reason) }
  if (!input || typeof input!=='object') invalid('请提供计划。')
  const {goal,steps:items}=input as Params
  if (!Array.isArray(items) || !items.length || items.length>32) invalid('计划需要 1 到 32 步。')
  const byId=new Map<string,Step>()
  function key(value:unknown) {
    const id=readText(value,'步骤编号',40)
    if (!/^[\p{L}\p{N}_.-]+$/u.test(id)) invalid('步骤编号格式错误。')
    return id
  }
  for (const row of items) {
    if (!row || typeof row!=='object') invalid('请核对计划步骤。')
    const id=key(row.id),owner=readText(row.owner,'负责人',80)
    if (byId.has(id)) invalid('步骤编号重复。')
    if (typeof row.critical!=='boolean' || row.critical && owner!=='Coordinator') invalid('须明确是否关键，关键步骤由 Coordinator 负责。')
    const status=readText(row.status,'状态',12)
    if (!['pending','running','blocked','review','done'].includes(status)) invalid('步骤状态无效。')
    const deps=row.dependsOn===undefined?[]:row.dependsOn
    if (!Array.isArray(deps) || deps.length>31) invalid('请核对前置步骤。')
    const evidence=readText(row.evidence,'验收依据或受阻原因',480,true)
    if (!evidence && (status==='done'||status==='blocked')) invalid('完成或受阻时须附验收依据或原因。')
    byId.set(id,{id,title:readText(row.title,'步骤',160),owner,status,critical:row.critical,
      dependsOn:[...new Set<string>(deps.map(key))],...(evidence?{evidence}:{})})
  }
  const done=new Set<string>(),visiting=new Set<string>(),ready:string[]=[]
  function visit(id:string) {
    if (done.has(id)) return
    if (visiting.has(id)) invalid('计划存在循环依赖。')
    const step=byId.get(id)
    if (!step) invalid('前置步骤不存在。')
    visiting.add(id)
    step.dependsOn.forEach(visit)
    visiting.delete(id)
    done.add(id)
    if (step.dependsOn.some(ref=>byId.get(ref)!.status!=='done')) {
      if (!['pending','blocked'].includes(step.status)) invalid('前置步骤尚未完成。')
    } else if (step.status==='pending') ready.push(id)
  }
  byId.forEach(step=>visit(step.id))
  return {version,goal:readText(goal,'计划目标',400),steps:[...byId.values()],ready}
}

export function planning(db:DatabaseSync) {
  const modeQuery=db.prepare('SELECT mode FROM project_modes WHERE project_id=?')
  function mode(projectId:string):Mode {
    return modeQuery.get(projectId)?.mode==='work'?'work':'create'
  }
  const latest=db.prepare('SELECT body FROM work_plans WHERE project_id=? AND coordinator_id=? ORDER BY version DESC LIMIT 1')
  function read(projectId:string,coordinator:string):Plan|undefined {
    const data=latest.get(projectId,coordinator)
    if (data) return JSON.parse(String(data.body))
  }
  function record(projectId:string,coordinator:string,request:string,kind:string,version:number|null) {
    db.prepare(`INSERT INTO project_events(project_id,coordinator_id,version,message_id,kind,created_at)
      VALUES (?,?,?,?,?,?)`).run(projectId,coordinator,version,request,kind,Date.now())
  }
  return {
    mode,read,
    set(projectId:string,next:Mode,request:string) {
      if (mode(projectId)===next) return false
      db.prepare('INSERT OR REPLACE INTO project_modes VALUES (?,?)').run(projectId,next)
      const owner=db.prepare('SELECT session_id FROM coordinators WHERE project_id=?').get(projectId)
      if (owner) record(projectId,String(owner.session_id),request,'mode.'+next,null)
      return true
    },
    save({projectId,coordinator}:Scope,p:Params) {
      const request=readId(p.requestId,'请求编号')
      if (!Number.isSafeInteger(p.version) || Number(p.version)<0 || Number(p.version)>=Number.MAX_SAFE_INTEGER) {
        throw new WorkbenchError(400,'请指定当前计划版本。')
      }
      const plan=validate(p.plan,Number(p.version)+1)
      const fingerprint=createHash('sha256').update(JSON.stringify(['plan',projectId,coordinator,plan])).digest('hex')
      const prior=db.prepare('SELECT fingerprint FROM receipts WHERE request_id=?').get(request)
      if (prior) {
        if (prior.fingerprint!==fingerprint) throw new WorkbenchError(409,'请求编号已使用。')
        return plan
      }
      if ((read(projectId,coordinator)?.version ?? 0)!==p.version) throw new WorkbenchError(409,'计划已变化，请重新读取。')
      db.prepare('INSERT INTO work_plans VALUES (?,?,?,?)').run(projectId,coordinator,plan.version,JSON.stringify(plan))
      record(projectId,coordinator,request,'plan.saved',plan.version)
      db.prepare('INSERT INTO receipts VALUES (?,?,?)').run(request,fingerprint,projectId)
      db.exec('UPDATE state SET version=version+1')
      return plan
    },
    // No member text, plan prose, or transcript is copied into the next input.
    instruction(projectId:string,coordinator:string) {
      const current=mode(projectId)
      const plan=read(projectId,coordinator)
      const policy=current==='work'
        ? '工作模式。复杂任务先用 team.ts plan 保存目标和依赖，按步骤推进。关键步骤亲自处理，核验证据后更新计划。'
        : '创造模式。先回应新想法，已获授权的独立工作用 team.ts start 或 follow 并行派发，取得编号即可继续交流。'
      return '[Threads · '+policy+' 涉及项目任务时先读 node '+JSON.stringify(teamPath)+' brief'+
        (plan?'，当前计划 v'+plan.version:'')+'。先 list 查看成员，同一方向优先 follow 原成员。交付后保留空闲，等待决定或协作可用 state 标记，非明确要求不归档。新开发成员用 start 标题 --workspace，选择 --codex、--agy 或默认 Claude Code，任务由标准输入提供。仅评审文字时省略 --workspace。不改变授权范围。]\n'
    },
  }
}
