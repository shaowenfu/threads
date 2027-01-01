import type {DatabaseSync} from 'node:sqlite'
import {isResidentAgent,type ResidentAgentId} from '../../../packages/coordinator/src/commands.ts'
import type {Lead,LeadConfig,Input} from './lead-store.ts'
import {readId,WorkbenchError} from './workbench-store.ts'

/** The model sees a Threads member id, alias and availability. */
export type ResidentGrant={threadId:string;provider:ResidentAgentId;sessionId:string}

export function residentAlias(provider:ResidentAgentId,threadId:string) {
  return `${provider==='codex-desktop'?'Codex Desktop':'Antigravity Desktop'} · ${threadId.slice(-8)}`
}

export function residentBinding(db:DatabaseSync) {
  const binding=db.prepare(`SELECT b.session_name AS name FROM child_bindings b JOIN threads t ON t.id=b.thread_id
    WHERE t.project_id=? AND t.status='open' AND b.thread_id=? AND b.provider=? AND b.session_id=?`)
  return (project:string,g:ResidentGrant)=>binding.get(project,g.threadId,g.provider,g.sessionId)
}

export function readResidents(value:unknown) {
  if(value===undefined) return []
  const bad=()=>new WorkbenchError(400,'请逐个选择本项目已绑定的桌面成员。')
  if(!Array.isArray(value) || value.length>96) throw bad()
  const seen=new Set<string>()
  return value.map(entry=>{
    if(!entry || typeof entry!=='object' || Array.isArray(entry)) throw bad()
    const {provider,sessionId,threadId}=entry as Input
    const id=readId(threadId,'成员编号')
    if(!isResidentAgent(provider) || seen.has(id)) throw bad()
    seen.add(id)
    return {threadId:id,provider,sessionId:readId(sessionId,'会话编号')}
  })
}

export const sameGrant=(a:ResidentGrant,b:ResidentGrant)=>a.provider===b.provider &&
  a.threadId===b.threadId && a.sessionId===b.sessionId

export function residentPermissions(db:DatabaseSync) {
  const attached=residentBinding(db)
  function check(project:string,config:LeadConfig) {
    if(config.residents?.some(g=>!attached(project,g))) throw new WorkbenchError(409,'桌面成员已改变，请重新核对授权。')
  }
  const waiting=db.prepare(`UPDATE deliveries SET delivery='withdrawn' WHERE delivery='scheduled'
    AND provider=? AND session_id=? AND message_id IN (
      SELECT cr.message_id FROM coordinator_requests cr JOIN messages m ON m.id=cr.message_id
      JOIN receipts r ON r.result_id=m.id JOIN lead_orders o ON o.id=r.request_id
      WHERE o.conversation=? AND cr.coordinator_id=? AND m.project_id=? AND m.thread_id=?)`)
  const unstarted=db.prepare(`UPDATE lead_orders SET state='withdrawn',reason='原桌面成员授权已取消。',updated=?
    WHERE conversation=? AND state IN ('suggested','queued') AND json_extract(spec,'$.member')=?
    AND json_extract(spec,'$.agent')=?`)
  function revoke(lead:Lead,grant:ResidentGrant) {
    waiting.run(grant.provider,grant.sessionId,lead.conversation,lead.owner,lead.projectId,grant.threadId)
    unstarted.run(Date.now(),lead.conversation,grant.threadId,grant.provider)
  }
  // Run inside the very same transaction that changes the binding. A stale
  // settings tab cannot then save the old grant, even after a second rebind.
  function detach(lead:Lead,threadId:string) {
    const removed=lead.residents?.find(g=>g.threadId===threadId)
    if(!removed) return
    revoke(lead,removed)
    const version=lead.version+1
    db.prepare(`UPDATE lead_settings SET version=?,config=json_set(config,'$.residents',json(?),'$.assistantSince',?)
      WHERE project_id=? AND version=?`).run(version,JSON.stringify(lead.residents!.filter(g=>g!==removed)),version,lead.projectId,lead.version)
    db.prepare('UPDATE lead_versions SET version=? WHERE project_id=?').run(version,lead.projectId)
  }
  return {check,revoke,detach}
}
