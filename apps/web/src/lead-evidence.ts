import type {DatabaseSync} from 'node:sqlite'
import type {Lead} from './lead-store.ts'
import type {WorkspaceTest} from './task-workspace-test.ts'
import type {WorkspaceVerification} from './task-workspace.ts'

type EvidenceLead=Lead&{shareSources?:boolean}
type TestStatus=WorkspaceTest['status']
type Verdict='accepted'|'returned'

// Use the formal dispatch receipt, never the most recent message in a member
// thread. Recheck the permission and member identity in the same read.
const currentRun=`FROM deliveries d
  JOIN messages m ON m.id=d.message_id
  JOIN coordinator_requests cr ON cr.message_id=d.message_id
  JOIN task_attempts a ON a.message_id=d.message_id
  JOIN project_tasks p ON p.id=a.task_id AND p.project_id=m.project_id AND p.thread_id=m.thread_id
    AND p.coordinator_id=cr.coordinator_id AND p.version=a.version AND p.attempt=a.attempt
  JOIN task_requirements q ON q.task_id=p.id AND q.version=a.version
  JOIN threads th ON th.id=p.thread_id AND th.project_id=p.project_id
  JOIN child_bindings b ON b.thread_id=th.id AND b.session_id=d.session_id AND b.provider=d.provider
  LEFT JOIN cli_members cm ON cm.thread_id=b.thread_id AND cm.coordinator_id=p.coordinator_id
  LEFT JOIN task_context ctx ON ctx.message_id=d.message_id
  JOIN receipts r ON r.result_id=d.message_id
  JOIN lead_orders o ON o.id=r.request_id AND o.state='sent' AND json_extract(o.spec,'$.agent')=d.provider
    AND (json_type(o.spec,'$.member') IS NULL OR json_extract(o.spec,'$.member')=th.id)
  JOIN lead_turns lt ON lt.id=o.turn_id AND lt.project_id=p.project_id AND lt.owner=p.coordinator_id
    AND lt.conversation=o.conversation AND lt.origin='user'
  JOIN lead_settings s ON s.project_id=lt.project_id AND s.owner=lt.owner AND s.conversation=lt.conversation
  JOIN coordinators c ON c.project_id=s.project_id AND c.session_id=s.owner
  JOIN lead_control lc ON lc.project_id=s.project_id AND lc.role='member'`

const currentAccess=`d.message_id=$messageId AND s.project_id=$project AND s.owner=$owner
    AND s.conversation=$conversation AND s.version=$version
    AND json_extract(s.config,'$.profileId')=$profile AND json_extract(s.config,'$.provider')=$provider
    AND json_type(s.config,'$.shareDetails')='true'
    AND (ctx.message_id IS NULL OR (ctx.version=ctx.latest AND json_type(s.config,'$.shareMembers')='true'
      AND $members=1))
    AND NOT EXISTS (SELECT 1 FROM coordinators other WHERE other.session_id=c.session_id AND other.project_id<>c.project_id)
    AND NOT EXISTS (SELECT 1 FROM lead_orders newer WHERE newer.conversation=o.conversation
      AND newer.task_key=o.task_key AND newer.revision>o.revision)`

const memberAccess=`cm.confirmed=1 AND d.provider IN ('codex-cli','claude-cli','agy-cli')
    AND json_extract(o.spec,'$.mode') IN ('review','research','workspace')
    AND EXISTS (SELECT 1 FROM json_each(s.config,'$.agents') WHERE value=d.provider)
    AND EXISTS (SELECT 1 FROM json_each($agents) WHERE value=d.provider)`

const residentAccess=`th.status='open' AND d.provider IN ('codex-desktop','antigravity')
    AND json_extract(o.spec,'$.mode')='desktop' AND json_extract(o.spec,'$.member')=th.id
    AND json_extract(o.spec,'$.targetSession')=b.session_id
    AND EXISTS (SELECT 1 FROM json_each(s.config,'$.residents') g WHERE json_extract(g.value,'$.threadId')=th.id
      AND json_extract(g.value,'$.provider')=d.provider AND json_extract(g.value,'$.sessionId')=b.session_id)
    AND EXISTS (SELECT 1 FROM json_each($residents) g WHERE json_extract(g.value,'$.threadId')=th.id
      AND json_extract(g.value,'$.provider')=d.provider AND json_extract(g.value,'$.sessionId')=b.session_id)`

function selectors(lead:EvidenceLead,messageId:string) {
  return {$messageId:messageId,$project:lead.projectId,$owner:lead.owner,$conversation:lead.conversation,
    $version:lead.version,$profile:lead.profileId,$provider:lead.provider,$members:Number(lead.shareMembers===true),
    $agents:JSON.stringify(lead.agents)}
}

function testStatus(value:unknown):TestStatus|null {
  return value==='pass'||value==='assertion'||value==='fail'||value==='unavailable'?value:null
}

// Only the check made for this delivery may enter the Coordinator's
// summary. Reference text and test output stay with the original delivery.
export function referenceSummary(row:Record<string,unknown>,redact:(text:string)=>string,limit=3) {
  if(typeof row.researchBase!=='string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(row.researchBase) ||
    typeof row.citations!=='string') return
  const checked=JSON.parse(row.citations) as WorkspaceVerification['citations']
  if(!checked || !Array.isArray(checked.matched)) return
  const references:{path:string;line:number}[]=[]
  let room=limit>3?3000:900
  for(const ref of checked.matched.slice(0,limit)) {
    const item={path:redact(ref.path),line:ref.line}
    if((room-=JSON.stringify(item).length)<0) break
    references.push(item)
  }
  return {base:row.researchBase.slice(0,12),matched:checked.matched.length,mismatched:checked.mismatched,
    truncated:checked.truncated,references,more:checked.matched.length>references.length}
}

export function readRunEvidence(db:DatabaseSync,lead:EvidenceLead,messageId:string,redact:(text:string)=>string=s=>s) {
  if(!lead.active || lead.shareDetails!==true) return
  const row=db.prepare(`WITH run AS (
    SELECT p.id AS taskId,a.version,a.attempt,json_extract(o.spec,'$.mode') AS execution,a.verdict,
      length(trim(a.evidence))>0 AS hasEvidence,reply.id IS NOT NULL AS hasReport,
      CASE WHEN json_valid(e.verification) THEN e.verification END AS verification
    ${currentRun}
    LEFT JOIN run_evidence e ON e.message_id=d.message_id
    LEFT JOIN messages reply ON reply.id=d.reply_id AND d.delivery='answered' AND reply.kind='message'
      AND reply.id<>d.message_id AND reply.project_id=p.project_id AND reply.thread_id=p.thread_id
    WHERE ${currentAccess} AND ((${memberAccess}) OR (${residentAccess}))
  ) SELECT taskId,version,attempt,execution,verdict,hasEvidence,hasReport,
    json_extract(verification,'$.status') AS verification,
    json_extract(verification,'$.base') AS researchBase,json_extract(verification,'$.citations') AS citations,
    json_extract(verification,'$.project.baseline.status') AS projectBaseline,
    json_extract(verification,'$.project.candidate.status') AS projectCandidate,
    json_extract(verification,'$.baseline.status') AS independentBaseline,
    json_extract(verification,'$.candidate.status') AS independentCandidate FROM run`)
    .get({...selectors(lead,messageId),$residents:JSON.stringify(lead.residents??[])})
  if(!row) return
  const verification:WorkspaceVerification['status']|null=
    row.verification==='passed'||row.verification==='failed'||row.verification==='unverified'?row.verification:null
  const verdict:Verdict|null=row.verdict==='accepted'||row.verdict==='returned'?row.verdict:null
  const projectBaseline=testStatus(row.projectBaseline)
  const independentBaseline=testStatus(row.independentBaseline)
  return {messageId,taskId:String(row.taskId),version:Number(row.version),attempt:Number(row.attempt),
    execution:row.execution as 'workspace'|'review'|'research'|'desktop',verification,
    ...(row.execution==='research' && row.hasReport===1?{research:referenceSummary(row,redact,32)}:{}),
    memberReport:{available:row.hasReport===1},
    // An unavailable baseline prevents its candidate from running. The
    // workspace verifier may persist the project baseline status for both.
    projectTest:{baseline:projectBaseline,candidate:projectBaseline==='unavailable'?null:testStatus(row.projectCandidate)},
    independentAcceptance:{baseline:independentBaseline,candidate:independentBaseline==='unavailable'?null:testStatus(row.independentCandidate)},
    recordedReview:{verdict,hasEvidence:row.hasEvidence===1}}
}

export function readSharedSource(db:DatabaseSync,lead:EvidenceLead,messageId:string):string|undefined {
  if(!lead.active || lead.shareSources!==true || lead.shareMembers!==true || lead.shareDetails!==true) return
  const row=db.prepare(`SELECT sc.text,sc.name,json_extract(o.spec,'$.context.name') AS requestedName
    ${currentRun}
    JOIN context_inputs i ON i.message_id=d.message_id
    JOIN shared_context sc ON sc.id=i.context_id AND sc.project_id=p.project_id AND sc.coordinator_id=p.coordinator_id
      AND sc.version=json_extract(o.spec,'$.context.version') AND sc.version=ctx.latest
    WHERE ${currentAccess} AND ${memberAccess}
      AND json_type(s.config,'$.shareSources')='true' AND json_type(s.config,'$.shareMembers')='true'
      AND d.delivery IN ('running','answered','failed','cancelled','unknown')`)
    .get(selectors(lead,messageId))
  // The dispatch validator normalizes published names before attaching them.
  if(typeof row?.requestedName==='string' && row.requestedName.normalize('NFC')===row.name && typeof row.text==='string') return row.text
}
