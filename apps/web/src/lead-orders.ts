import {createHash,randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {assignmentText,isResidentAgent,type AgentId,type Assignment,type InspectField} from '../../../packages/coordinator/src/commands.ts'
import type {ToolBatch} from '../../../packages/coordinator/src/index.ts'
import {ProviderError} from '../../../packages/adapters/src/model-provider.ts'
import {settings} from './cli-tasks.ts'
import {contextRef} from './shared-context.ts'
import {retryInstructions} from './project-brief.ts'
import {readText,WorkbenchError} from './workbench-store.ts'
import {workProgress} from './lead-progress.ts'
import {readRunEvidence,readSharedSource,referenceSummary} from './lead-evidence.ts'
import {memberLifecycle} from './member-lifecycle.ts'
import {autoCli,autoText,type ProjectInfo} from './lead-background.ts'
import type {projectGuides} from './lead-guides.ts'
import {bump,conflict,type Input,type Lead,type Tx} from './lead-store.ts'
import {residentAlias,residentBinding} from './lead-residents.ts'
import {resolveAssignment,modelResources,type leadResources} from './lead-resources.ts'
import {hasMemberQuestion} from './member-questions.ts'

type Order={
  id:string;key:string;turnId:string;conversation:string;projectId:string;owner:string;revision:number
  guideVersion:number;checkedGuide:number;basisChanged:boolean;backgroundRevoked:number;privateBasis:number;job:Assignment;state:string;priority:number;reason:string|null;created:number;updated:number
  messageId:string|null;threadId:string|null;taskId:string|null;attempt:number|null;version:number|null;replyId:string|null
  targetSession?:string;targetName?:string;researchBase?:string
  delivery:string|null;verdict:string|null;stale:number;archived:number;confirmed:number;cancelling:number;error:string|null
  currentVersion:number|null;currentAttempt:number|null;launchedModel:string|null;launchedEffort:string|null
  retry:{taskId?:string;version?:number;text:string}|null
}
export type Dispatch={id:string;projectId:string;method:'start'|'follow'|'desktop';params:Input}
const invalid=():never=>{throw new ProviderError('invalid_tool')}

// The canonical run and verdict live in the existing dispatch tables. A
// receipt joins the durable intent to its real run even across a process exit.
const select=`SELECT o.id,o.task_key AS key,o.turn_id AS turnId,o.conversation,o.revision,o.spec,o.state,o.priority,
    coalesce(json_extract(bg.receipt,'$.revoked'),0) AS backgroundRevoked,
    (coalesce(json_extract(bg.receipt,'$.note') OR json_array_length(bg.receipt,'$.sources')>0,0)
      OR EXISTS(SELECT 1 FROM lead_turn_images i WHERE i.turn_id=t.id)) AS privateBasis,
    coalesce(g.original,0) AS guideVersion,coalesce(g.checked,0) AS checkedGuide,
    CASE WHEN d.message_id IS NOT NULL AND json_array_length(o.spec,'$.after')>0 THEN
      NOT EXISTS(SELECT 1 FROM lead_inputs i WHERE i.order_id=o.id) OR
      EXISTS(SELECT 1 FROM lead_inputs i JOIN lead_orders base ON base.id=i.parent
        JOIN lead_orders newer ON newer.conversation=base.conversation AND newer.task_key=base.task_key
          AND newer.revision>base.revision WHERE i.order_id=o.id)
    ELSE 0 END AS basisChanged,
    o.reason,o.created,o.updated,o.retry,t.project_id AS projectId,t.owner,d.delivery,d.error,d.message_id AS messageId,d.reply_id AS replyId,
    a.task_id AS taskId,a.attempt,a.version,a.verdict,p.version AS currentVersion,p.attempt AS currentAttempt,
    ml.model AS launchedModel,ml.effort AS launchedEffort,m.thread_id AS threadId,
    coalesce(cm.confirmed,d.session_id IS NOT NULL AND d.session_id=b.session_id AND d.provider=b.provider) AS confirmed,th.status='done' AS archived,
    EXISTS(SELECT 1 FROM cli_cancellations stop WHERE stop.message_id=d.message_id) AS cancelling,
    (a.attempt<>p.attempt OR a.version<>p.version OR ctx.latest IS NOT ctx.version
      OR b.session_id IS NOT d.session_id OR b.provider IS NOT d.provider) AS stale
  FROM lead_orders o JOIN lead_turns t ON t.id=o.turn_id
  LEFT JOIN lead_order_guides g ON g.order_id=o.id
  LEFT JOIN lead_background_checks bg ON bg.turn_id=t.id
  LEFT JOIN receipts r ON r.request_id=o.id
  LEFT JOIN messages m ON m.id=r.result_id AND m.project_id=t.project_id
  LEFT JOIN coordinator_requests cr ON cr.message_id=m.id AND cr.coordinator_id=t.owner
  LEFT JOIN deliveries d ON d.message_id=cr.message_id
  LEFT JOIN member_launch ml ON ml.message_id=d.message_id
  LEFT JOIN task_attempts a ON a.message_id=d.message_id LEFT JOIN project_tasks p ON p.id=a.task_id
  LEFT JOIN task_context ctx ON ctx.message_id=d.message_id
  LEFT JOIN threads th ON th.id=m.thread_id LEFT JOIN child_bindings b ON b.thread_id=m.thread_id
  LEFT JOIN cli_members cm ON cm.thread_id=m.thread_id`
const latest=`o.revision=(SELECT max(z.revision) FROM lead_orders z WHERE z.conversation=o.conversation AND z.task_key=o.task_key)`
function unpack(row:Record<string,unknown>) {
  const {spec,retry,...fields}=row
  // The binding is local metadata, never a model-authored job field.
  const {targetSession,targetName,researchBase,...job}=JSON.parse(String(spec))
  return {...fields,basisChanged:!!fields.basisChanged,job,...(researchBase?{researchBase}:{}),...(targetSession?{targetSession,targetName}:{}),retry:retry?JSON.parse(String(retry)):null} as Order
}
function status(row:Order) {
  if(row.stale) return 'stale'
  if(row.cancelling) return 'cancelling'
  if(row.verdict) return row.verdict
  if(row.job.mode==='desktop' && row.delivery==='queued') return 'native-queued'
  return row.delivery==='answered'?'review':row.delivery??row.state
}
type ModelText=(text:string)=>string
function summary(row:Order,modelText:ModelText) {
  if(row.backgroundRevoked) return {key:row.key,status:'withheld',reason:'原背景已撤回，需按新要求另行安排。'}
  const reason=row.reason??row.error
  return {id:row.id,key:row.key,title:modelText(row.job.title),agent:row.job.agent,mode:row.job.mode,
    after:row.job.after,priority:row.priority,member:row.threadId??row.job.member,runId:row.messageId,
    taskId:row.taskId,version:row.version,attempt:row.attempt,status:status(row),
    guideVersion:row.guideVersion,checkedGuide:row.checkedGuide,...(row.basisChanged?{basisChanged:true}:{}),reason:reason===null?null:modelText(reason)}
}
function modelFor(job:Assignment) {
  if(isResidentAgent(job.agent)) return invalid()
  return settings(job.model??'default',job.effort??'default',job.agent)
}
export function leadOrders(db:DatabaseSync,tx:Tx,guides:ReturnType<typeof projectGuides>,resources:ReturnType<typeof leadResources>) {
  const one=db.prepare(select+' WHERE o.id=?')
  const last=db.prepare(select+' WHERE o.conversation=? AND o.task_key=? ORDER BY o.revision DESC LIMIT 1')
  const byId=(id:string)=>{const row=one.get(id);return row?unpack(row):undefined}
  const byKey=(lead:Pick<Lead,'conversation'>,key:string)=>{const row=last.get(lead.conversation,key);return row?unpack(row):undefined}
  const expecting=(lead:Lead,id:string)=>{
    const row=byId(id)
    if(!row || row.conversation!==lead.conversation || row.projectId!==lead.projectId ||
        row.owner!==lead.owner || byKey(lead,row.key)?.id!==id) return conflict('请核对当前项目和最新派发。')
    return row
  }
  const memberRows=db.prepare(`SELECT t.id,CASE WHEN EXISTS(
        SELECT 1 FROM messages m JOIN receipts r ON r.result_id=m.id JOIN lead_orders o ON o.id=r.request_id
        JOIN lead_background_checks bg ON bg.turn_id=o.turn_id
        WHERE m.thread_id=t.id AND json_extract(bg.receipt,'$.revoked')=1)
        THEN '已撤回背景的成员' ELSE t.title END AS title,t.status,b.provider AS agent,x.model,x.effort,x.confirmed,
      CASE WHEN w.thread_id IS NULL THEN 'review' WHEN json_extract(w.options,'$.research')=1 THEN 'research' ELSE 'workspace' END AS mode,
      CASE WHEN json_extract(w.options,'$.research')=1 THEN substr(json_extract(w.workspace,'$.base'),1,12) END AS researchBase,
      json_extract(w.options,'$.projectTest') AS projectTest,
      (SELECT d.delivery FROM deliveries d WHERE d.session_id=b.session_id AND d.delivery NOT IN ('scheduled','withdrawn')
         ORDER BY d.rowid DESC LIMIT 1) AS last,
      EXISTS(SELECT 1 FROM deliveries q WHERE q.session_id=b.session_id AND q.delivery IN ('running','scheduled')) AS busy,
      CASE WHEN ${hasMemberQuestion} THEN 'waiting_user' ELSE coalesce(l.lifecycle,'idle') END AS lifecycle
    FROM threads t JOIN child_bindings b ON b.thread_id=t.id JOIN cli_members x ON x.thread_id=t.id
    LEFT JOIN member_work w ON w.thread_id=t.id LEFT JOIN member_lifecycle l ON l.thread_id=t.id
    WHERE t.project_id=? AND x.coordinator_id=? AND (? OR EXISTS(
      SELECT 1 FROM lead_orders o JOIN receipts r ON r.request_id=o.id JOIN messages m ON m.id=r.result_id
      WHERE o.conversation=? AND m.thread_id=t.id)) ORDER BY t.rowid DESC`)
  const residents=db.prepare(`SELECT t.id,t.status,b.provider AS agent,
      'desktop' AS mode,1 AS confirmed, 'default' AS model, 'default' AS effort,
      (SELECT d.delivery FROM deliveries d JOIN messages m ON m.id=d.message_id
        JOIN coordinator_requests c ON c.message_id=d.message_id
        JOIN receipts r ON r.result_id=d.message_id JOIN lead_orders o ON o.id=r.request_id
        WHERE d.session_id=b.session_id AND d.provider=b.provider AND d.delivery<>'withdrawn'
          AND m.thread_id=t.id AND m.project_id=t.project_id AND o.conversation=?
        ORDER BY d.delivery='unknown' DESC,d.rowid DESC LIMIT 1) AS last,
      EXISTS(SELECT 1 FROM deliveries d WHERE d.session_id=b.session_id AND d.provider=b.provider AND
        d.delivery IN ('running','scheduled','sending','queued')) AS busy
    FROM json_each(?) g JOIN threads t ON t.id=json_extract(g.value,'$.threadId') AND t.project_id=?
    JOIN child_bindings b ON b.thread_id=t.id AND b.provider=json_extract(g.value,'$.provider')
      AND b.session_id=json_extract(g.value,'$.sessionId')
    WHERE t.status='open' AND b.provider IN ('codex-desktop','antigravity')`)
  const members=(lead:Lead)=>[
    ...memberRows.all(lead.projectId,lead.owner,lead.shareMembers?1:0,lead.conversation),
    ...(lead.residents?.length?residents.all(lead.conversation,JSON.stringify(lead.residents),lead.projectId):[])
  ]
  const attached=residentBinding(db)
  // Existing summaries and approved reports can repeat local metadata. Use
  // exact, project-scoped names from bindings and historic orders only.
  const residentIdentities=db.prepare(`SELECT b.session_id AS sessionId,b.session_name AS name,t.title AS threadTitle
    FROM child_bindings b JOIN threads t ON t.id=b.thread_id
    WHERE t.project_id=? AND b.provider IN ('codex-desktop','antigravity')
    UNION
    SELECT json_extract(o.spec,'$.targetSession'),json_extract(o.spec,'$.targetName'),NULL
    FROM lead_orders o JOIN lead_turns t ON t.id=o.turn_id
    WHERE t.project_id=? AND t.owner=? AND json_extract(o.spec,'$.mode')='desktop'`)
  const escape=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/gu,'\\$&')
  function modelFilter(lead:Lead):ModelText {
    const ids=new Set<string>(), titles=new Set<string>()
    for(const row of residentIdentities.all(lead.projectId,lead.projectId,lead.owner)) {
      if(typeof row.sessionId==='string' && row.sessionId) ids.add(row.sessionId)
      for(const name of [row.name,row.threadTitle]) {
        if(typeof name==='string' && [...name.trim()].length>=6) titles.add(name.trim())
      }
    }
    const anchors=[...ids].map(value=>({value,pattern:escape(value)}))
    for(const value of titles) if(!ids.has(value)) {
      anchors.push({value,pattern:`(?<![A-Za-z0-9])${escape(value)}(?![A-Za-z0-9])`})
    }
    if(!anchors.length) return value=>value
    const privateName=new RegExp(anchors.sort((a,b)=>b.value.length-a.value.length).map(x=>x.pattern).join('|'),'giu')
    return value=>value.replace(privateName,'[桌面会话]')
  }
  const modelText=(lead:Lead,value:string)=>modelFilter(lead)(value)
  const agents=(lead:Lead)=>[...new Set([...lead.agents,...(lead.residents??[]).map(r=>r.provider)])]
  const grant=(lead:Lead,job:Assignment)=>lead.residents?.find(g=>g.threadId===job.member && g.provider===job.agent)
  const allowed=(lead:Lead,job:Assignment,sessionId?:string)=>job.mode==='desktop'
    ? !!sessionId && grant(lead,job)?.sessionId===sessionId : lead.agents.includes(job.agent)
  const contexts=(lead:Lead)=>lead.shareMembers?db.prepare(`SELECT name,max(version) AS version FROM shared_context
    WHERE project_id=? AND coordinator_id=? GROUP BY name ORDER BY max(id) DESC LIMIT 20`).all(lead.projectId,lead.owner):[]
  const latestOrders=db.prepare(select+' WHERE o.conversation=? AND '+latest+' ORDER BY o.rowid DESC')
  const all=db.prepare(select+' WHERE t.project_id=? ORDER BY o.rowid')
  const update=db.prepare('UPDATE lead_orders SET state=?,reason=?,updated=? WHERE id=? AND (state<>? OR reason IS NOT ?)')
  const mark=(id:string,state:string,why:string|null=null)=>!!update.run(state,why,Date.now(),id,state,why).changes
  const add=db.prepare(`INSERT INTO lead_orders(id,turn_id,conversation,task_key,revision,spec,priority,state,retry,created,updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
  const queue=db.prepare(`SELECT count(*) AS n FROM lead_orders WHERE conversation=? AND state IN ('suggested','queued','starting')`)
  const usesImages=db.prepare('SELECT 1 FROM lead_turn_images WHERE turn_id=?')
  const create=(lead:Lead,turnId:string,job:Assignment,auto:boolean,prior?:Order,note?:string,replace=false)=>{
    // A pasted screenshot is for the selected Coordinator. Review the text a
    // model derived from it before it can leave for a different agent.
    if(auto && usesImages.get(turnId)) auto=false
    if(Number(queue.get(lead.conversation)?.n)>=96) throw new ProviderError('budget_exhausted')
    const id=randomUUID(),now=Date.now()
    // A withdrawn retry has no new delivery. Keep its existing task and
    // requirements version, and use only the latest explicitly approved note.
    const target=prior?.taskId?{taskId:prior.taskId,version:prior.currentVersion}:prior?.retry
    const retry=note?JSON.stringify({...(replace?{}:target),text:note}):null
    let spec:Assignment&{targetSession?:string;targetName?:string}=job
    if(job.mode==='desktop') {
      const binding=grant(lead,job)
      if(!binding || (prior && binding.sessionId!==prior.targetSession)) return invalid()
      const local=attached(lead.projectId,binding)
      if(!local) return invalid()
      const name=String(local.name).trim()
      const targetName=name && !name.toLowerCase().includes(binding.sessionId)?name:'桌面成员'
      spec={...job,targetSession:binding.sessionId,targetName}
    }
    add.run(id,turnId,lead.conversation,job.key,(prior?.revision??0)+1,JSON.stringify(spec),prior?.priority??job.priority,
      auto && job.mode!=='desktop' && (job.mode!=='research'||!prior)?'queued':'suggested',retry,now,now)
    guides.trackOrder(lead,id)
    return byId(id)!
  }
  function validate(lead:Lead,job:Assignment,sessionId?:string) {
    if(job.mode==='desktop') {
      if(!job.member || job.context || !grant(lead,job) || (sessionId && !allowed(lead,job,sessionId))) invalid()
    } else if(!lead.agents.includes(job.agent)) invalid()
    if(job.member) {
      const member=members(lead).find(m=>m.id===job.member)
      if(!member || !member.confirmed || member.agent!==job.agent || member.mode!==job.mode || member.status!=='open') invalid()
    } else modelFor(job)
    if(job.context) {
      const ref=contextRef(job.context)!
      if(!contexts(lead).some(c=>c.name===ref.name && c.version===ref.version)) invalid()
    }
  }
  const poolFor=(lead:Lead,redact:ModelText)=>members(lead)
    .filter(r=>r.status==='open' && (r.mode==='desktop'||lead.agents.includes(r.agent as AgentId)))
    .map(r=>({...r,id:r.id,title:isResidentAgent(r.agent)?residentAlias(r.agent,String(r.id)):redact(String(r.title))}))
  function inspect(lead:Lead,key?:string,expectedId?:string,scope:'tasks'|'members'='tasks',before?:string,
      field?:InspectField,offset=0) {
    const redact=modelFilter(lead)
    if(!key) {
      const rows=scope==='tasks'?latestOrders.all(lead.conversation).map(r=>summary(unpack(r),redact)):poolFor(lead,redact)
      const cursor=(row:Record<string,unknown>)=>String(scope==='tasks'?row.key:row.id)
      const start=before?rows.findIndex(r=>cursor(r)===before)+1:0
      if(before && !start) return {status:'missing'}
      // Keep the cursor outside the excerpt. Complete records are more useful
      // than an arbitrarily truncated string, especially when finding old work.
      const page=rows.slice(start,start+12)
      while(page.length>1 && JSON.stringify(page).length>5700) page.pop()
      return {...(scope==='tasks'?{tasks:page}:{members:page}),total:rows.length,nextBefore:start+page.length<rows.length?cursor(page.at(-1)!):undefined}
    }
    const row=byKey(lead,key)
    if(!row || row.projectId!==lead.projectId || row.owner!==lead.owner) return {key,status:'missing'}
    if(expectedId && row.id!==expectedId) return {key,status:'superseded'}
    if(row.backgroundRevoked) return {key,status:'withheld'}
    if(row.stale) return field?{key,status:'stale'}:summary(row,redact)
    if(!allowed(lead,row.job,row.targetSession) || (row.job.context && !lead.shareMembers)) {
      return field?{key,status:'withheld'}:summary(row,redact)
    }
    if(field && (!lead.shareDetails || !lead.active || !row.confirmed || !row.messageId || !db.prepare(`SELECT 1 FROM lead_settings s
      JOIN coordinators c ON c.project_id=s.project_id AND c.session_id=s.owner
      LEFT JOIN lead_control lc ON lc.project_id=s.project_id
      WHERE lc.role='member' AND s.project_id=? AND s.owner=? AND s.conversation=? AND s.version=?
      AND json_extract(s.config,'$.profileId')=? AND json_extract(s.config,'$.provider')=?
      AND json_extract(s.config,'$.shareDetails')=1`)
      .get(lead.projectId,lead.owner,lead.conversation,lead.version,lead.profileId,lead.provider))) {
      return {key,status:'withheld'}
    }
    if(field==='evidence') {
      const evidence=row.messageId && readRunEvidence(db,lead,row.messageId,redact)
      return evidence?{key,status:status(row),...evidence}:{key,status:'withheld'}
    }
    // Only this dispatch's answer is eligible. Never substitute a later
    // member chat or infer revised requirements from the original job.
    const data=row.messageId?db.prepare(`SELECT
        m.text AS report,
        json_extract(e.verification,'$.base') AS researchBase,json_extract(e.verification,'$.citations') AS citations,
        CASE WHEN a.version>1 THEN q.text END AS revised,
        json_extract(e.verification,'$.status') AS verification, json_extract(e.usage,'$.model') AS model,
        json_extract(e.verification,'$.project.baseline.status') AS baselineTest,
        json_extract(e.verification,'$.project.candidate.status') AS candidateTest
        FROM deliveries d JOIN task_attempts a ON a.message_id=d.message_id
        JOIN project_tasks p ON p.id=a.task_id AND p.attempt=a.attempt AND p.version=a.version
        JOIN task_requirements q ON q.task_id=p.id AND q.version=p.version
        LEFT JOIN messages m ON m.id=d.reply_id AND d.delivery='answered' AND m.project_id=p.project_id AND m.thread_id=p.thread_id
        LEFT JOIN run_evidence e ON e.message_id=d.message_id
        WHERE d.message_id=? AND p.project_id=? AND p.coordinator_id=? AND p.thread_id=?`)
      .get(row.messageId,lead.projectId,lead.owner,row.threadId):undefined
    if((row.messageId && !data) || (!row.messageId && row.retry?.taskId)) return field?{key,status:'withheld'}:summary(row,redact)
    const {report,revised,researchBase,citations,...evidence}=data??{}
    const research=row.job.mode==='research' && typeof report==='string' && referenceSummary({researchBase,citations},redact)
    const amended=typeof revised==='string'
    const goal=amended?revised:row.job.goal
    if(field) {
      const value=field==='context' && row.messageId?readSharedSource(db,lead,row.messageId)
        :field==='report'?report:field==='goal'?goal:amended?undefined:row.job[field]
      if(field==='context' && typeof value!=='string') return {key,status:'withheld'}
      if(typeof value!=='string') return {key,status:'unavailable',revised:amended}
      const source=redact(value)
      const head={key,field,offset,status:status(row),version:row.version,attempt:row.attempt,runId:row.messageId,revised:amended}
      // Reserve the entire JSON envelope including the longest possible
      // cursor, then count escaped code points. Never slice a surrogate pair.
      let room=5999-JSON.stringify({...head,text:'',truncated:false,nextOffset:source.length}).length
      let at=0,text=''
      for(const point of source) {
        if(at<offset) {at++;continue}
        room-=JSON.stringify(point).length-2
        if(room<0) return {...head,text,truncated:true,nextOffset:at}
        text+=point
        at++
      }
      if(!text) invalid()
      return {...head,text,truncated:false}
    }
    const base={...summary(row,redact),...evidence,...(research?{research}:{}),...(expectedId?{}:{context:row.job.context,projectTest:row.job.projectTest})}
    const truncatedFields:InspectField[]=[]
    let remaining=5800-JSON.stringify(base).length
    const excerpt=(name:InspectField,value:string,limit:number)=>{
      let text=''
      for(const point of redact(value)) {
        const cost=JSON.stringify(point).length-2
        if(!limit-- || cost>remaining) {truncatedFields.push(name);break}
        text+=point
        remaining-=cost
      }
      return text
    }
    const details=expectedId?{}:{goal:excerpt('goal',goal,480),
      ...(amended?{revised:true}:{acceptance:excerpt('acceptance',row.job.acceptance,300)})}
    return {...base,...details,
      ...(typeof report==='string'?{excerpt:excerpt('report',report,1500)}:{}),
      ...(truncatedFields.length?{truncatedFields}:{})}
  }
  const lifecycle=memberLifecycle(db)
  const currentGrant=db.prepare(`SELECT 1 FROM lead_settings s JOIN lead_control c ON c.project_id=s.project_id
    WHERE s.project_id=? AND s.owner=? AND s.conversation=? AND s.version=? AND c.role='member'`)
  const granted=(lead:Lead)=>!!currentGrant.get(lead.projectId,lead.owner,lead.conversation,lead.version)
  const held=db.prepare('SELECT 1 FROM lead_work_pauses WHERE conversation=?')
  const paused=db.prepare('SELECT 1 FROM lead_pauses WHERE conversation=?')
  // A report can finish an independent exchange without certifying the
  // result. Derive this from the original receipt and its completed summary,
  // never from a private follow-up, a model's prose or a client-supplied flag.
  const summarized=db.prepare(`SELECT json_extract(e.verification,'$.base') AS researchBase,
      json_extract(e.verification,'$.citations') AS citations
    FROM lead_inbox i JOIN lead_turns summary ON summary.id=i.turn_id AND summary.origin='reports'
    JOIN lead_orders o ON o.id=i.order_id AND o.conversation=i.conversation
    JOIN lead_turns origin ON origin.id=o.turn_id AND origin.status='completed' AND origin.origin='user'
      AND origin.conversation=i.conversation AND summary.conversation=i.conversation
    JOIN deliveries d ON d.message_id=i.message_id
    JOIN messages reply ON reply.id=d.reply_id AND reply.project_id=i.project_id AND reply.thread_id=?
      AND reply.kind='message' AND reply.id<>d.message_id AND length(trim(reply.text))>0
    LEFT JOIN run_evidence e ON e.message_id=i.message_id
    LEFT JOIN member_work w ON w.thread_id=reply.thread_id
    WHERE i.event_id=? AND i.kind='answered' AND i.order_id=? AND i.conversation=?
      AND ((json_extract(o.spec,'$.mode')='review' AND w.thread_id IS NULL AND e.verification IS NULL)
        OR (json_extract(o.spec,'$.mode')='research' AND json_extract(w.options,'$.research')=1
          AND json_extract(e.verification,'$.base')=json_extract(w.workspace,'$.base')
          AND json_array_length(e.verification,'$.paths')=0 AND json_extract(e.verification,'$.status')='unverified'))
      AND (summary.status='completed' OR EXISTS(SELECT 1 FROM lead_report_retries r
        JOIN lead_turns t ON t.id=r.turn_id AND t.status='completed' AND t.origin='reports'
        WHERE r.source_id=summary.id AND t.conversation=i.conversation))
      AND NOT EXISTS(SELECT 1 FROM lead_assessments WHERE message_id=i.message_id)
      AND NOT EXISTS(SELECT 1 FROM member_questions WHERE run_id=i.message_id)
      AND NOT EXISTS(SELECT 1 FROM delivery_grants WHERE message_id=i.message_id)
      AND NOT EXISTS(SELECT 1 FROM member_lifecycle WHERE thread_id=reply.thread_id AND lifecycle<>'idle')`)
  function reportedRuns(lead:Lead,rows=latestOrders.all(lead.conversation).map(unpack)) {
    // A suggestion or queued order withdrawn before dispatch never used its
    // prerequisites. A cancelled delivery or an interrupted launch still may
    // have consumed them, so keep the original checks for those records.
    const required=new Set(rows.flatMap(row=>row.job.after.length && row.state==='withdrawn' &&
      !row.messageId && !previousInputs.get(row.id) ? [] : row.job.after))
    const guide=guides.current(lead).version
    const runs=new Set<string|null>()
    for(const row of rows) {
      if(status(row)!=='review' || !row.messageId || !row.threadId || !row.confirmed || !row.replyId ||
          row.state!=='sent' || row.revision!==1 || row.version!==1 || row.attempt!==1 || row.retry ||
          row.job.after.length || required.has(row.key) || row.backgroundRevoked || row.job.context ||
          row.checkedGuide!==guide || row.guideVersion!==guide || row.basisChanged ||
          (row.job.mode!=='review' && row.job.mode!=='research')) continue
      const evidence=summarized.get(row.threadId,row.messageId+':answered',row.id,lead.conversation)
      if(!evidence) continue
      if(row.job.mode==='research') {
        const refs=referenceSummary(evidence,text=>text,32)
        if(!refs?.matched || refs.mismatched!==0 || refs.truncated!==false || refs.more) continue
      }
      runs.add(row.messageId)
    }
    return runs
  }
  function canArchive(lead:Lead,row:Order,manual=false,allowReported=false) {
    const reports=manual && allowReported?reportedRuns(lead):new Set<string|null>()
    if(!row.threadId || row.archived || row.job.mode==='desktop' || !row.confirmed || row.stale ||
        row.delivery!=='answered' || (row.verdict!=='accepted' && !reports.has(row.messageId)) || !basisCurrent(row) || row.cancelling ||
        row.checkedGuide!==guides.current(lead).version || lifecycle.read(row.threadId).lifecycle!=='idle') return false
    // Include work started outside lead_orders, including a revised task
    // whose previous attempt was accepted under an older version.
    if(db.prepare(`SELECT a.message_id FROM project_tasks t LEFT JOIN task_attempts a
        ON a.task_id=t.id AND a.attempt=t.attempt AND a.version=t.version
      WHERE t.thread_id=? AND a.verdict IS NOT 'accepted'`).all(row.threadId)
      .some(a=>!reports.has(String(a.message_id)))) return false
    const related=all.all(lead.projectId).map(unpack).filter(r=>r.threadId===row.threadId || r.job.member===row.threadId)
    if(related.some(r=>r.id!==row.id && !reports.has(r.messageId) && !['accepted','withdrawn','cancelled'].includes(status(r)))) return false
    const keys=new Set(related.filter(r=>r.conversation===lead.conversation).map(r=>r.key))
    if(latestOrders.all(lead.conversation).map(unpack).some(r=>r.job.after.some(k=>keys.has(k)) &&
        (!['accepted','withdrawn','cancelled'].includes(status(r)) || r.basisChanged))) return false
    // Only a person can decide that a completed private exchange is no
    // longer useful. Pending and active chats still block via lifecycle.
    const last=db.prepare(`SELECT m.id FROM messages m JOIN deliveries d ON d.message_id=m.id
      WHERE m.thread_id=? AND m.project_id=?
        AND NOT (? AND d.source IS 'member-chat' AND d.delivery IN ('answered','withdrawn'))
      ORDER BY m.rowid DESC LIMIT 1`).get(row.threadId,lead.projectId,manual?1:0)
    return last?.id===row.messageId
  }
  // Run inside the same write transaction as tool validation or cleanup.
  function retire(lead:Lead,row:Order,turn:string,reason:string) {
    if(lead.policy!=='cli' || !row.threadId || row.backgroundRevoked || !allowed(lead,row.job) ||
        !granted(lead) ||
        held.get(lead.conversation) || paused.get(lead.conversation) ||
        !canArchive(lead,row)) return false
    lifecycle.checkArchive(lead.owner,row.threadId)
    if(!db.prepare(`INSERT OR IGNORE INTO lead_proposals(id,turn_id,order_id,action,reason,status) VALUES (?,?,?,'archive',?,'executed')`)
        .run(randomUUID(),turn,row.id,reason).changes) return false
    db.prepare("UPDATE threads SET status='done' WHERE id=?").run(row.threadId)
    db.prepare("INSERT INTO messages VALUES (?,?,?,'done',?,?)")
      .run(randomUUID(),lead.projectId,row.threadId,'已归档 · '+reason,Date.now())
    effect.run(turn,row.id,'archive')
    return true
  }
  const effect=db.prepare('INSERT OR IGNORE INTO lead_effects VALUES(?,?,?)')
  function execute(lead:Lead,turn:string,batch:ToolBatch) {
    return tx(()=>{
      const state=db.prepare(`SELECT t.origin FROM lead_turns t JOIN lead_settings s ON s.project_id=t.project_id
        AND t.conversation=s.conversation AND t.owner=s.owner WHERE t.id=? AND t.status='running' AND t.conversation=?
        AND s.version=? AND NOT EXISTS(SELECT 1 FROM lead_clarifications c WHERE c.turn_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM lead_work_pauses h WHERE h.conversation=t.conversation)`).get(turn,lead.conversation,lead.version)
      if(!state || !granted(lead) || paused.get(lead.conversation) || (state.origin!=='user' && batch.some(c=>c.command.type!=='inspect'))) invalid()
      const pending=new Map<string,Assignment>()
      for(const {command:c} of batch) if(c.type==='dispatch') {
        const prior=pending.get(c.job.key)??byKey(lead,c.job.key)?.job
        const job=resolveAssignment(lead,c.job,prior,()=>resources.view(lead))
        try {validate(lead,job)} catch {invalid()}
        pending.set(job.key,job)
      }
      // Entire tool response is atomic including forward dependencies.
      const seen=new Set<string>()
      function visit(key:string,path:Set<string>) {
        if(path.has(key)) invalid()
        if(seen.has(key)) return
        const job=pending.get(key)
        if(!job) {if(!byKey(lead,key)) invalid();return}
        path.add(key)
        for(const dep of job.after) visit(dep,path)
        path.delete(key)
        seen.add(key)
      }
      for(const key of pending.keys()) visit(key,new Set())
      const redact=modelFilter(lead)
      const result=batch.map(({command:c})=>{
        if(c.type==='inspect') return inspect(lead,c.key,undefined,c.scope,c.before,c.field,c.offset)
        if(c.type==='dispatch') {
          const job=pending.get(c.job.key)!
          const inheritedTest=job.mode==='workspace' && job.member &&
            members(lead).find(m=>m.id===job.member)?.projectTest
          const test=job.projectTest || inheritedTest
          const auto=!job.context && !job.requireApproval && (!test || lead.autoTest===test) &&
            (job.mode==='review'?autoText(lead):autoCli(lead) && job.mode!=='desktop')
          const row=byKey(lead,job.key)??create(lead,turn,job,auto)
          effect.run(turn,row.id,c.type)
          return summary(row,redact)
        }
        const row=byKey(lead,c.key)??invalid()
        if(row.job.mode==='desktop' && (c.type==='archive' ||
            !['suggested','queued','scheduled'].includes(status(row)))) return invalid()
        if(c.type==='archive' && lead.policy==='cli' &&
            !batch.some(({command:a})=>a.type==='archive' && a.key===c.key && a.requireApproval)) {
          if(row.archived) return {key:c.key,action:c.type,status:'archived'}
          if(db.prepare("SELECT 1 FROM lead_proposals WHERE order_id=? AND action='archive' AND status='suggested'").get(row.id))
            return {key:c.key,action:c.type,status:'suggested'}
          if([...pending.values()].some(j=>j.member===row.threadId || j.after.includes(row.key)) ||
              !retire(lead,row,turn,c.reason)) return {key:c.key,action:c.type,status:'blocked',reason:'请检查验收、权限、依赖和成员状态。'}
          return {key:c.key,action:c.type,status:'archived'}
        }
        db.prepare(`INSERT OR IGNORE INTO lead_proposals(id,turn_id,order_id,action,reason) VALUES (?,?,?,?,?)`)
          .run(randomUUID(),turn,row.id,c.type,c.reason)
        effect.run(turn,row.id,c.type)
        return {key:c.key,action:c.type,status:'suggested'}
      })
      if(batch.some(c=>c.command.type!=='inspect')) bump(db)
      return result
    })
  }
  function snapshot(lead:Lead,project:ProjectInfo={sources:[],stale:0},includeResources=false) {
    const tasks=latestOrders.all(lead.conversation).map(unpack)
    const redact=modelFilter(lead)
    const pool=poolFor(lead,redact)
    const visibleMembers=new Set(pool.map(m=>m.id))
    const pinned=guides.current(lead)
    const reported=reportedRuns(lead,tasks)
    const display=(row:Order)=>reported.has(row.messageId)?'reported':status(row)
    const progress=workProgress(tasks.map(row=>({...row,status:status(row),reported:reported.has(row.messageId)})),pinned.version)
    // Carry a small, versioned index beyond the dialogue window. Reuse
    // inspect's permission and current-attempt checks, never member chat.
    const findings=[]
    for(const row of tasks) {
      if(row.job.mode!=='research' || !row.confirmed || row.archived || row.basisChanged || row.backgroundRevoked ||
         row.checkedGuide!==pinned.version || status(row)!=='accepted' || row.delivery!=='answered') continue
      const result=inspect(lead,row.key,row.id)
      if(!('research' in result) || !result.research?.matched || result.research.truncated || result.research.mismatched ||
         !('excerpt' in result) || typeof result.excerpt!=='string' || !result.excerpt) continue
      const {base,references,matched}=result.research
      findings.push({key:row.key,member:row.threadId,base,matched,references:references.slice(0,2),
        excerpt:result.excerpt.slice(0,280).toWellFormed()})
      if(findings.length>=3) break
    }
    const counts:Record<string,number>={}
    for(const row of tasks) counts[display(row)]=(counts[display(row)]??0)+1
    const catalog=includeResources?resources.view(lead):undefined
    const result={
      ...(catalog?{resources:modelResources(catalog)}:{}),
      project,...(findings.length?{findings}:{}),
      ...(pinned.version?{pinned:{...pinned,source:'user'}}:{}),
      work:{total:progress.total,accepted:progress.accepted,reported:progress.reported,attention:progress.attention,active:progress.active,
        waiting:progress.waiting,closed:progress.closed,next:progress.next},
      ...(lead.autoTest?{authorizedProjectTest:lead.autoTest}:{}),
      ...(lead.autoReview?{deliveryReview:'按证据自动核对，只有本次事件中可用的 assessment 能提交结论'}:{}),
      dispatch:autoCli(lead)
        ?'CLI 自动排队，可直接归档。附件、未授权的测试和桌面须确认'
        :autoText(lead)?'文本自动，调研、资料及工作区须确认':'等待逐项或一键确认',
      archive:lead.policy==='cli'?'已验收且空闲可归档':'仅提议',
      agents:agents(lead),limits:{maxParallel:lead.maxParallel,capacity:96},
      capabilities:'CLI 支持独立会话，区分文本评审、已提交快照的只读调研与开发副本。默认沿用各 CLI 本机配置，已有成员保持设置。仅用户明确指定时才覆盖 Claude 模型或推理，支持本机已配置的 MiniMax 网关。目录和预设不保证可调用，实际模型以回执为准。',
      shared:contexts(lead),totalMembers:pool.length,totalTasks:tasks.length,counts,
      query:'此页只列近期条目。用 inspect 分页查看任务和成员，用 key 核对要求和交付摘录。'+
        (lead.shareDetails?'可按需用 field 分页核对当前派单的要求、回报原文和 evidence 执行依据。':'只允许使用摘录，不可用 field 读取原文。')+
        (lead.shareSources?'可用 context 查已授权且版本有效的派单资料。':''),
      tasks:tasks.slice(0,32).map(r=>({key:r.key,title:r.backgroundRevoked?'[原背景已撤回]':redact(r.job.title).slice(0,80),status:display(r),after:r.job.after,
        member:r.threadId??(!r.backgroundRevoked && r.job.member && visibleMembers.has(r.job.member)?r.job.member:undefined),
        ...(!r.backgroundRevoked && allowed(lead,r.job,r.targetSession)?{agent:r.job.agent,mode:r.job.mode}:{}),
        ...(r.basisChanged?{basisChanged:true}:{}),
        ...(r.checkedGuide!==pinned.version?{checkAgainst:pinned.version,basedOn:r.checkedGuide}:{})})),
      members:pool.slice(0,32).map(m=>({...m,title:String(m.title).slice(0,64)}))
    }
    // Preserve valid JSON, field names, totals and permission boundaries when
    // long titles, model names or a wide dependency graph exhaust the budget.
    while(JSON.stringify(result).length>15800 && (result.members.length || result.tasks.length)) {
      if(result.members.length>result.tasks.length) result.members.pop()
      else result.tasks.pop()
    }
    while(JSON.stringify(result).length>15800 && result.shared.length) result.shared.pop()
    while(JSON.stringify(result).length>15800 && findings.length) findings.pop()
    if(JSON.stringify(result).length>15800) delete result.resources
    return result
  }
  function approve(lead:Lead,ids:string[],confirmed=false,researchBase?:unknown) {
    if(!ids.length || ids.length>96) return conflict('请检查待确认任务。')
    for(const id of ids) {
      const row=expecting(lead,id)
      if(row.backgroundRevoked || row.state!=='suggested') return conflict('建议已更新，请刷新。')
      if((row.privateBasis || row.job.mode==='research') && !confirmed) return conflict('请先核对将发给成员的任务正文。')
      if(row.job.mode==='research' && !row.job.member) {
        if(typeof researchBase!=='string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(researchBase)) {
          return conflict('请先核对要调研的提交。')
        }
        db.prepare("UPDATE lead_orders SET spec=json_set(spec,'$.researchBase',?) WHERE id=?").run(researchBase,row.id)
      }
      if((row.job.mode==='desktop' || row.job.mode==='research') && !preview(row)) return conflict('派发依据已变化，请重新核对。')
      try {validate(lead,row.job,row.targetSession)} catch {return conflict('成员范围、模型或资料版本已变化，请重新核对。')}
      guides.confirm(lead,row.id)
      mark(id,'queued')
    }
    return {id:ids[0]}
  }
  function retry(lead:Lead,id:string,note:string,messageId:unknown,version:unknown,replace=false) {
    const row=expecting(lead,id)
    if(row.backgroundRevoked) return conflict('原背景已撤回，请按新资料重新安排。')
    if(row.messageId && (messageId!==row.messageId || version!==row.currentVersion || row.currentAttempt!==row.attempt)) {
      return conflict('要求或派发已经更新，请先核对。')
    }
    const revised=row.stale && row.currentVersion!==row.version &&
      ['answered','failed','cancelled','withdrawn','waiting_user'].includes(String(row.delivery))
    if(!revised && !['returned','failed','cancelled','withdrawn'].includes(status(row))) return conflict('需先退回或核对本次结果。')
    if(replace && (!row.threadId || row.confirmed || row.job.member || row.stale || !['failed','cancelled'].includes(status(row)))) {
      return conflict('只能为尚未确认身份且已结束的首次派发显式新建成员。')
    }
    if(row.threadId && !row.confirmed && !replace) return conflict('原生会话身份尚未确认，不能自动切换到新会话。')
    const job=row.threadId && !replace?{...row.job,member:row.threadId,model:undefined,effort:undefined}:row.job
    try {validate(lead,job,row.targetSession)} catch {return conflict('请核对原会话的状态、权限和资料版本。')}
    const next=create(lead,row.turnId,job,!row.privateBasis,row,note,replace)
    // Preview and delivery use the same composed text. Roll back the card
    // before asking for approval if the full retry would exceed the limit.
    readText(preview(next),'当前要求和补充说明合计',32000)
    return {id:next.id}
  }
  function instructions(row:Order) {
    return row.retry?.taskId?row.retry.text:assignmentText(row.job)+(row.retry?'\n\n补充说明\n'+row.retry.text:'')
  }
  function preview(row:Order) {
    if(row.messageId) return db.prepare('SELECT text FROM messages WHERE id=?').get(row.messageId)?.text
    if(!row.retry?.taskId) return instructions(row)
    const req=db.prepare(`SELECT q.text FROM task_requirements q JOIN project_tasks p ON p.id=q.task_id AND p.version=q.version
      WHERE p.id=? AND p.version=? AND p.project_id=? AND p.thread_id=?`)
      .get(row.retry.taskId,row.retry.version!,row.projectId,row.job.member!)
    return req?retryInstructions(row.retry.version!,String(req.text),row.retry.text):undefined
  }
  const activeUsage=db.prepare(`SELECT m.project_id AS project,b.provider AS agent,coalesce(l.model,x.model,'default') AS model,count(*) AS n
     FROM deliveries d JOIN messages m ON m.id=d.message_id LEFT JOIN cli_members x ON x.thread_id=m.thread_id
     JOIN child_bindings b ON b.thread_id=m.thread_id LEFT JOIN member_launch l ON l.message_id=d.message_id
     WHERE (x.thread_id IS NOT NULL AND d.delivery='running') OR
       (b.provider IN ('codex-desktop','antigravity') AND d.delivery IN ('sending','queued','running')
         AND EXISTS(SELECT 1 FROM coordinator_requests c WHERE c.message_id=d.message_id))
     GROUP BY m.project_id,b.provider,coalesce(l.model,x.model,'default')`)
  function capacity() {
    const usage=activeUsage.all()
    const used=(filter:(x:typeof usage[number])=>boolean)=>usage.filter(filter).reduce((n,x)=>n+Number(x.n),0)
    return (lead:Lead,agent:string,model:unknown)=>used(()=>true)<32 &&
      used(x=>x.project===lead.projectId)<Math.max(1,Math.min(24,lead.maxParallel)) &&
      used(x=>x.agent===agent)<16 && used(x=>x.agent===agent && x.model===model)<12
  }
  const scheduled=db.prepare(`SELECT o.id FROM lead_orders o JOIN receipts r ON r.request_id=o.id WHERE r.result_id=?`)
  // Record the exact accepted runs used at launch, including indirect inputs.
  // Retrying a prerequisite under the same key cannot validate earlier work.
  const attach=db.prepare('INSERT INTO lead_inputs VALUES(?,?)')
  const clearInputs=db.prepare('DELETE FROM lead_inputs WHERE order_id=?')
  function inputs(lead:Pick<Lead,'conversation'>,spec:Assignment,version:number) {
    const pending=[...spec.after],seen=new Set<string>()
    const records:{key:string;id:string;messageId:string;version:number|null}[]=[]
    for(const key of pending) {
      if(seen.has(key)) continue
      seen.add(key)
      const dep=byKey(lead,key)
      if(!dep || !dep.messageId || dep.delivery!=='answered' || dep.verdict!=='accepted' || dep.stale ||
          dep.basisChanged || dep.checkedGuide!==version) return {blocked:key,records}
      records.push({key,id:dep.id,messageId:dep.messageId,version:dep.version})
      pending.push(...dep.job.after)
    }
    const stamp=createHash('sha256').update(JSON.stringify(records)).digest('hex')
    return {records,stamp}
  }
  const previousInputs=db.prepare('SELECT parent FROM lead_inputs WHERE order_id=?')
  function basisCurrent(row:Order) {
    if(row.basisChanged) return false
    if(!row.job.after.length) return true
    // A requirements edit can supersede a prerequisite without issuing a
    // new key. Re-evaluate the entire graph, matching the runs used at launch.
    const graph=inputs(row,row.job,row.checkedGuide)
    if(graph.blocked) return false
    const exact=new Set(previousInputs.all(row.id).map(r=>String(r.parent)))
    return exact.size===graph.records.length && graph.records.every(r=>exact.has(r.id))
  }
  function recordInputs(id:string,graph:ReturnType<typeof inputs>) {
    clearInputs.run(id)
    for(const entry of graph.records) attach.run(id,entry.id)
  }
  function canDeliver(lead:Lead|undefined,messageId:string,online?:(lead:Lead)=>boolean) {
    const id=scheduled.get(messageId)?.id
    if(!id) return true
    const row=byId(String(id))
    return !!(lead?.active && online?.(lead) && row && row.conversation===lead.conversation && row.owner===lead.owner &&
      row.delivery==='scheduled' && !row.stale && row.checkedGuide===guides.current(lead).version && allowed(lead,row.job,row.targetSession) &&
      !held.get(lead.conversation) && !row.basisChanged && !inputs(lead,row.job,row.checkedGuide).blocked &&
      !paused.get(lead.conversation) &&
      capacity()(lead,row.job.agent,'default'))
  }
  function failed(row:Order,reason:string) {
    mark(row.id,'failed',reason)
    db.prepare(`INSERT OR IGNORE INTO lead_inbox(event_id,project_id,conversation,message_id,kind,order_id,created)
      VALUES (?,?,?,?,'failed',?,?)`).run(row.id,row.projectId,row.conversation,row.id,row.id,Date.now())
  }
  const ready=db.prepare(select+` WHERE o.state='queued' ORDER BY o.priority+min(4,CAST((?-o.created)/60000 AS INTEGER)) DESC,o.rowid`)
  function take(leads:Lead[]):{job?:Dispatch;changed:boolean} {
    if(!db.prepare("SELECT 1 FROM lead_orders WHERE state='queued'").get()) return {changed:false}
    return tx(()=>{
      const available=capacity()
      let changed=false
      for(const item of ready.all(Date.now())) {
        const row=unpack(item)
        const lead=leads.find(l=>l.conversation===row.conversation && l.projectId===row.projectId && l.owner===row.owner)
        const defer=(reason:string)=>{if(mark(row.id,'queued',reason)) changed=true}
        if(held.get(row.conversation) || paused.get(row.conversation)) {defer('项目已暂停');continue}
        if(!lead?.active) {defer('等待主会话和账号恢复可用');continue}
        if(!granted(lead)) {defer('等待重新核对派发权限');continue}
        if(row.checkedGuide!==guides.current(lead).version) {
          mark(row.id,'suggested','项目要求已更新，请重新确认。')
          changed=true
          continue
        }
        const spec=row.job
        if(!allowed(lead,spec,row.targetSession)) {
          failed(row,'此类成员的派发权限已收回。')
          changed=true
          continue
        }
        const member=spec.member?members(lead).find(m=>m.id===spec.member):undefined
        if(member?.busy) {defer('等待原成员完成当前轮次');continue}
        if(member && (member.last==='unknown'||['blocked','waiting_user','waiting_peer'].includes(String(member.lifecycle)))) {
          defer('等待核对原成员状态'); continue
        }
        const graph=inputs(lead,spec,row.checkedGuide)
        if(graph.blocked) {defer('等待验收 '+graph.blocked);continue}
        try {validate(lead,spec,row.targetSession)} catch {
          failed(row,'成员、权限或资料版本已变化，请重新核对。')
          changed=true
          continue
        }
        const launch=member?{model:member.model,effort:member.effort}:modelFor(spec)
        if(!available(lead,spec.agent,launch.model)) {
          defer('等待并行名额');continue
        }
        const params={requestId:row.id,coordinatorId:lead.owner,
          ...(member?{threadId:spec.member}:{title:spec.title,execution:spec.mode,provider:spec.agent,...launch}),
          ...(!member && spec.mode==='research'?{researchBase:row.researchBase}:{}),
          ...(!member && spec.projectTest?{projectTest:spec.projectTest}:{}),
          ...(spec.context?{context:spec.context}:{}),
          ...(row.retry?.taskId?{taskId:row.retry.taskId,version:row.retry.version}:{}),
          text:instructions(row)}
        recordInputs(row.id,graph)
        mark(row.id,'starting')
        bump(db)
        if(spec.mode==='desktop') return {changed:true,job:{id:row.id,projectId:lead.projectId,method:'desktop' as const,
          params:{...params,provider:spec.agent,sessionId:row.targetSession}}}
        return {changed:true,job:{id:row.id,projectId:lead.projectId,method:member?'follow' as const:'start' as const,params}}
      }
      if(changed) bump(db)
      return {changed}
    })
  }
  function settled(id:string,reason?:string) {
    tx(()=>{
      const row=byId(id)
      if(!row || row.state!=='starting') return
      if(row.messageId) mark(id,'sent')
      else failed(row,reason??'派发未得到成员回执，请检查后再试。')
      bump(db)
    })
  }
  return {
    execute,inspect,snapshot,take,settled,expecting,approve,retry,agents,canDeliver,modelText,
    effects(lead:Lead,turn:string) {
      const entries=db.prepare(`SELECT e.action,e.order_id AS id FROM lead_effects e
        JOIN lead_turns t ON t.id=e.turn_id WHERE e.turn_id=? AND t.project_id=? AND t.conversation=? AND t.owner=?
        ORDER BY e.rowid LIMIT 24`).all(turn,lead.projectId,lead.conversation,lead.owner)
      return entries.map(entry=>{
        const row=byId(String(entry.id))
        if(!row || row.conversation!==lead.conversation || row.projectId!==lead.projectId || row.owner!==lead.owner) {
          return {status:'missing'}
        }
        const proposal=entry.action!=='dispatch' && db.prepare(`SELECT status FROM lead_proposals
          WHERE turn_id=? AND order_id=? AND action=?`).get(turn,row.id,entry.action)
        return {key:row.key,orderId:row.id,action:entry.action,runId:row.messageId,
          status:byKey(lead,row.key)?.id===row.id?status(row):'superseded',
          ...(proposal?{proposalStatus:proposal.status}:{})}
      })
    },
    confirmBasis(lead:Lead,p:Input) {
      const row=expecting(lead,String(p.id))
      const version=guides.current(lead).version
      if(p.confirm!==true || p.guideVersion!==version || (!row.basisChanged && row.checkedGuide>=version) ||
        row.stale || !row.messageId || row.messageId!==p.messageId || p.taskVersion!==row.version ||
        row.verdict!=='accepted' || row.delivery!=='answered') return conflict('请核对本次交付和当前项目要求。')
      const graph=inputs(lead,row.job,version)
      if(graph.blocked || (row.basisChanged && p.basisStamp!==graph.stamp)) return conflict('前置交付已变化，请逐项核对后再继续。')
      recordInputs(row.id,graph)
      guides.confirm(lead,row.id)
      return {id:row.id}
    },
    closeResident(row:Order,resolve:boolean) {
      if(row.job.mode!=='desktop' || !row.messageId) return conflict('请核对原桌面派发。')
      // Delivery may have left the local queue after the dialog opened.
      const {changes}=db.prepare(`UPDATE deliveries SET delivery=?,error=? WHERE message_id=? AND delivery=?`).run(
        resolve?'cancelled':'withdrawn',resolve?'已人工核对并结束等待，未停止原会话或重发。':null,
        row.messageId,resolve?'unknown':'scheduled')
      if(!changes) return conflict('投递状态已改变，请在原软件核对。')
      return {id:row.messageId}
    },
    confirmQueued(lead:Lead) {
      db.prepare(`UPDATE lead_orders SET state='suggested',reason='派发策略已更改，请确认后再启动。',updated=?
        WHERE conversation=? AND state='queued'`).run(Date.now(),lead.conversation)
    },
    checkContinuation(lead:Lead,row:Order,p:Input) {
      if(status(row)!=='review' || !row.messageId || !row.replyId || row.backgroundRevoked ||
          row.checkedGuide!==guides.current(lead).version || !basisCurrent(row)) {
        return conflict('回复或依据已变化，请刷新后重新核对。')
      }
      // Order IDs change on a retry. Compare the entire set the user saw,
      // inside the transaction that records the decision on the parent.
      const rows=latestOrders.all(lead.conversation).map(unpack)
      const waiting=rows.filter(next=>status(next)==='queued' && next.job.after.includes(row.key))
        .map(next=>next.id).sort()
      const expected=p.continueWith,finish=p.finishReply===true
      if(finish!==(waiting.length===0) || !Array.isArray(expected) ||
          expected.length!==waiting.length || waiting.some((id,i)=>id!==expected[i])) {
        return conflict('后续任务已变化，请刷新。')
      }
      if(finish && reportedRuns(lead,rows).has(row.messageId)) return conflict('这条回复已经汇总，无需再次确认。')
      if(row.job.mode==='workspace') {
        // A later assignment or a private follow-up can change the member's
        // latest summary. Only the verification attached to this run counts.
        const proof=db.prepare(`SELECT CASE WHEN json_valid(verification) THEN json_extract(verification,'$.status') END AS status
          FROM run_evidence WHERE message_id=?`).get(row.messageId)
        if(proof?.status!=='passed' && proof?.status!=='unverified') return conflict('本次文件检查未通过或缺少记录，请先处理。')
        if(p.workspaceChecked!==true) return conflict('请先检查本次文件变更和测试结果，再确认采用。')
      }
    },
    unreviewed(lead:Lead,allowReported=false) {
      const rows=latestOrders.all(lead.conversation).map(unpack)
      const reports=allowReported?reportedRuns(lead,rows):new Set<string|null>()
      return rows.some(row=>status(row)==='waiting_user' || (status(row)==='review' && !reports.has(row.messageId)))
    },
    canArchive,basisCurrent,
    cleanup(lead:Lead,id:string) {
      if(lead.policy!=='cli') return
      tx(()=>{
        const row=byId(id)
        if(!row?.job.oneShot || row.job.requireApproval || row.retry || row.job.member ||
            row.job.context || row.job.projectTest || row.privateBasis || row.conversation!==lead.conversation ||
            db.prepare("SELECT 1 FROM lead_turns WHERE conversation=? AND origin='user' AND status IN ('queued','running')").get(lead.conversation) ||
            db.prepare("SELECT 1 FROM lead_proposals WHERE order_id=? AND action='archive'").get(id)) return
        if(retire(lead,row,row.turnId,'一次性任务已验收，无后续派单或待答问题。')) bump(db)
      })
    },
    updatePriority(lead:Lead,id:string,priority:number) {
      const row=expecting(lead,id)
      if(!['queued','suggested'].includes(row.state) || !Number.isInteger(priority) || priority<0 || priority>3) return conflict('请检查优先级和派发状态。')
      db.prepare('UPDATE lead_orders SET priority=? WHERE id=?').run(priority,id)
      return {id}
    },
    withdraw(lead:Lead,id:string) {
      const row=expecting(lead,id)
      if(!['queued','suggested'].includes(row.state)) return conflict('该任务已进入执行，请核对状态。')
      mark(id,'withdrawn')
      return {id}
    },
    busy(project:string) {
      return !!db.prepare(`SELECT 1 FROM lead_orders o JOIN lead_turns t ON t.id=o.turn_id LEFT JOIN receipts r ON r.request_id=o.id
      LEFT JOIN deliveries d ON d.message_id=r.result_id WHERE t.project_id=? AND
      (o.state IN ('suggested','queued','starting','unknown') OR d.delivery IN ('scheduled','sending','queued','running','unknown'))`).get(project)
    },
    recover() {
      let changed=false
      for(const row of db.prepare(select+" WHERE o.state='starting'").all().map(unpack)) {
        if(mark(row.id,row.messageId?'sent':'unknown',row.messageId?null:'派发期间中断，需核对是否已启动。')) changed=true
      }
      return changed
    },
    resolve(lead:Lead,id:string) {
      const row=expecting(lead,id)
      if(row.state!=='unknown' || row.messageId) return conflict('请核对待确认的任务。')
      mark(id,'withdrawn','已核对中断记录，未自动重派。')
      return {id}
    },
    view(project:string,lead?:Lead) {
      const guideVersion=lead?guides.current(lead).version:0
      const rows=all.all(project).map(unpack)
      const current=new Map(rows.filter(r=>r.conversation===lead?.conversation).map(r=>[r.key,r]))
      const reported=lead?reportedRuns(lead,[...current.values()]):new Set<string|null>()
      const checked=new Set(lead?db.prepare("SELECT event_id FROM lead_inbox WHERE conversation=? AND kind='check'")
        .all(lead.conversation).map(row=>String(row.event_id)):[])
      const assessments=new Map(db.prepare(`SELECT a.order_id,a.verdict,a.evidence FROM lead_assessments a
        JOIN lead_turns t ON t.id=a.turn_id WHERE t.project_id=?`).all(project).map(a=>[String(a.order_id),a]))
      return rows.map(row=>{
        const {owner,retry,...fields}=row
        const basisReview=(row.basisChanged || row.checkedGuide<guideVersion) && row.job.after.length && row.conversation===lead?.conversation && status(row)==='accepted'?
          inputs(row,row.job,guideVersion):undefined
        const reviewRequested=checked.has(row.messageId+':check:'+guideVersion)
        const decision=assessments.get(row.id)
        return {...fields,status:status(row),reported:reported.has(row.messageId),supplement:retry?.text,...(decision?{assessment:{verdict:decision.verdict,evidence:decision.evidence}}:{}),...(reviewRequested?{reviewRequested}:{}),...(basisReview?{basisReview}:{}),
          ...(row.job.mode==='desktop' || (row.privateBasis || row.job.mode==='research') && row.state==='suggested'?{dispatchText:preview(row)}:{})}
      })
    },
    proposals(project:string) {
      return db.prepare(`SELECT p.id,p.turn_id AS turnId,p.order_id AS orderId,p.action,p.reason,p.status FROM lead_proposals p
        JOIN lead_turns t ON t.id=p.turn_id WHERE t.project_id=?`).all(project)
    },
    fulfilled(orderId:string,action:'cancel'|'archive') {
      db.prepare("UPDATE lead_proposals SET status='approved' WHERE order_id=? AND action=? AND status='suggested'")
        .run(orderId,action)
    },
    decideProposal(lead:Lead,id:string,orderId:string,status:'dismissed'|'approved') {
      expecting(lead,orderId)
      if(!db.prepare("UPDATE lead_proposals SET status=? WHERE id=? AND order_id=? AND status='suggested'")
        .run(status,id,orderId).changes) throw new WorkbenchError(409,'该建议已处理。')
      return {id}
    }
  }
}
