import type {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import type {Assessment} from '../../../packages/coordinator/src/commands.ts'
import {autoCli,autoText} from './lead-background.ts'
import {readRunEvidence} from './lead-evidence.ts'
import type {leadOrders} from './lead-orders.ts'
import type {Lead,Input} from './lead-store.ts'
import type {projectGuides} from './lead-guides.ts'
import {WorkbenchError} from './workbench-store.ts'

// Only the original terminal receipt may request a decision. In particular,
// retries of a summary, private chats, voluntary notices, manual read-only
// checks and replies from an old permission set cannot acquire this power.
export function automaticReview(db:DatabaseSync,orders:ReturnType<typeof leadOrders>,
    guides:ReturnType<typeof projectGuides>,accept:(p:Input)=>unknown) {
  const match=db.prepare(`SELECT i.order_id AS id FROM lead_inbox i
    JOIN lead_turns report ON report.id=i.turn_id AND report.origin='reports'
    JOIN lead_orders o ON o.id=i.order_id AND o.conversation=report.conversation
    JOIN lead_turns origin ON origin.id=o.turn_id AND origin.origin='user'
    JOIN lead_settings s ON s.project_id=report.project_id AND s.owner=report.owner AND s.conversation=report.conversation
    WHERE i.turn_id=? AND i.message_id=? AND i.kind='answered' AND i.project_id=? AND i.conversation=?
      AND report.status IN ('running','completed') AND origin.status='completed'
      AND origin.revision=s.version AND report.revision=s.version
      AND json_extract(s.config,'$.policy')='cli' AND json_type(s.config,'$.autoReview')='true'
      AND NOT EXISTS(SELECT 1 FROM lead_turn_images WHERE turn_id=origin.id)
      AND NOT EXISTS(SELECT 1 FROM lead_pauses WHERE conversation=s.conversation)
      AND NOT EXISTS(SELECT 1 FROM lead_work_pauses WHERE conversation=s.conversation)
      AND NOT EXISTS(SELECT 1 FROM lead_assessments WHERE message_id=i.message_id)
      AND NOT EXISTS(SELECT 1 FROM member_questions WHERE run_id=i.message_id)
      AND NOT EXISTS(SELECT 1 FROM delivery_grants WHERE message_id=i.message_id)`)
  function candidate(lead:Lead,turn:string,messageId:string) {
    if(!lead.active || lead.policy!=='cli' || !lead.autoReview || !lead.shareDetails) return
    const item=match.get(turn,messageId,lead.projectId,lead.conversation)
    if(!item) return
    const evidence=readRunEvidence(db,lead,messageId)
    if(!evidence?.memberReport.available || evidence.recordedReview.verdict || evidence.execution==='desktop') return
    const row=orders.expecting(lead,String(item.id))
    if(row.messageId!==messageId || row.revision!==1 || row.version!==1 || row.attempt!==1 ||
      row.stale || row.archived || row.cancelling || !orders.basisCurrent(row) || row.backgroundRevoked ||
      row.job.requireApproval || row.retry || row.job.context || row.delivery!=='answered' ||
      row.guideVersion!==row.checkedGuide || row.checkedGuide!==guides.current(lead).version ||
      !(row.job.mode==='review'?autoText(lead):autoCli(lead))) return
    // The web flow authorizes a repository test, not an independent
    // per-order acceptance test. A resumed worker may have an old test.
    // Neither is permission to certify a change on a new assignment.
    if(evidence.execution!=='review' && evidence.execution!=='research') return
    if(evidence.execution==='research' && (!evidence.research?.matched || evidence.research.mismatched ||
      evidence.research.truncated || evidence.research.more)) return
    const answer=orders.inspect(lead,row.key,row.id,'tasks',undefined,'report')
    if(!('text' in answer) || answer.truncated || !answer.text.trim()) return
    const {goal,scope,deliverable,acceptance}=row.job
    const redact=(value:string)=>orders.modelText(lead,value)
    return {orderId:row.id,taskId:evidence.taskId,version:evidence.version,report:answer.text,
      assessment:{goal:redact(goal),scope:redact(scope),deliverable:redact(deliverable),acceptance:redact(acceptance)}}
  }

  return {
    candidate,
    // Run inside the transaction completing the report turn. No partial
    // streaming response, interrupted API call or stale proposal is applied.
    finish(lead:Lead,turn:string,items:Assessment[]) {
      const accepted:string[]=[]
      for(const item of items) {
        const receipt=candidate(lead,turn,item.messageId)
        if(!receipt) continue
        const {orderId,taskId,version}=receipt
        let verdict=item.verdict
        if(verdict==='accept') {
          try {
            accept({coordinatorId:lead.owner,requestId:randomUUID(),taskId,version,messageId:item.messageId,
              text:'Coordinator 自动核验 · '+item.evidence,verdict})
            accepted.push(orderId)
          } catch(error) {
            if(!(error instanceof WorkbenchError)) throw error
            verdict='hold'
          }
        }
        db.prepare('INSERT INTO lead_assessments(message_id,order_id,turn_id,verdict,evidence) VALUES (?,?,?,?,?)')
          .run(item.messageId,orderId,turn,verdict,item.evidence)
      }
      return accepted
    }
  }
}
