import {randomUUID,createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {mkdirSync,mkdtempSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {cliAgentIds,type AgentId} from '../../../packages/coordinator/src/commands.ts'
import {residentAlias,readResidents,residentPermissions,sameGrant,type ResidentGrant} from './lead-residents.ts'
import {projectClarifications,type PastedImages} from './lead-clarifications.ts'
import type {Clarification} from '../../../packages/coordinator/src/clarification.ts'
import type {ExchangeTrace} from '../../../packages/coordinator/src/index.ts'
import {errorMessages,validModelId,ProviderError,type ModelFailure,type ModelImage,type ProviderId} from '../../../packages/adapters/src/model-provider.ts'
import {imageMime,maxImageBytes} from '../../../packages/adapters/src/image-input.ts'
import {storedPicture,withPictures,type PictureWriter} from './child-images.ts'
import {WorkbenchError,readId,readText} from './workbench-store.ts'
import {leadOrders} from './lead-orders.ts'
import {workProgress} from './lead-progress.ts'
import {projectWork} from './lead-work.ts'
import {projectBackgrounds,hasBackground,type Background,type Prepared,type ProjectInfo} from './lead-background.ts'
import {projectGuides} from './lead-guides.ts'
import {createAgentResources,type ResourceProbe} from './agent-resources.ts'
import {leadResources} from './lead-resources.ts'
import {automaticReview} from './automatic-review.ts'
import type {Assessment} from '../../../packages/coordinator/src/commands.ts'
import {leadControl,type IdleProof,type Handoff} from './lead-control.ts'

export type LeadConfig={
  provider:ProviderId;profileId:string;model:string;effort:string
  policy:'confirm'|'auto'|'cli';maxParallel:number;agents:AgentId[];shareReports:boolean;shareMembers:boolean;shareDetails:boolean
  residents?:ResidentGrant[];shareSources?:boolean
  autoTest?:'node'|'npm';autoReview?:boolean;shareResources?:boolean;probeCodex?:boolean
}
export type Lead=LeadConfig & {
  projectId:string;owner:string;version:number;conversation:string;active:boolean;local:boolean
  background?:Background
  assistantSince?:number
  handoff?:Handoff
}
export type Input=Record<string,unknown>
export type Tx=<T>(op:()=>T)=>T
export type LeadTurn={id:string;seq:number;projectId:string;conversation:string;origin:'user'|'reports';input:string;status:string;
  output:string|null;error:string|null;model:string|null;provider:string|null;created:number;updated:number;revision?:number;backgroundCheck?:string|null}
export const bump=(db:DatabaseSync)=>db.exec('UPDATE state SET version=version+1')
export const conflict=(message:string):never=>{throw new WorkbenchError(409,message)}

export function readConfig(input:unknown):LeadConfig {
  if(!input || typeof input!=='object' || Array.isArray(input)) throw new WorkbenchError(400,'请检查主模型设置。')
  const {provider,profileId,model,effort,policy,maxParallel,agents,shareReports,shareMembers,shareDetails=false,shareSources=false,autoTest,autoReview=false,shareResources=false,probeCodex=false}=input as Input
  if ((provider!=='codex-subscription' && provider!=='openrouter') ||
    (policy!=='confirm' && policy!=='auto' && policy!=='cli') || !Number.isSafeInteger(maxParallel) || Number(maxParallel)<1 || Number(maxParallel)>24 ||
    !Array.isArray(agents) || agents.some(a=>!cliAgentIds.includes(a)) || new Set(agents).size!==agents.length ||
    typeof shareReports!=='boolean' || typeof shareMembers!=='boolean' || typeof shareDetails!=='boolean' ||
    typeof shareSources!=='boolean' || shareSources && (!shareMembers || !shareDetails) ||
    (autoTest!==undefined && (policy!=='cli' || (autoTest!=='node' && autoTest!=='npm'))) ||
    typeof autoReview!=='boolean' || (autoReview && (policy!=='cli'||!shareDetails)) ||
    typeof shareResources!=='boolean' || shareResources && !agents.length ||
    typeof probeCodex!=='boolean' || probeCodex && (!shareResources || !agents.includes('codex-cli')) ||
    !validModelId(model) ||
    typeof effort!=='string' || !/^[a-z]{1,20}$/u.test(effort)) {
    throw new WorkbenchError(400,'请核对模型、成员授权与并行上限。')
  }
  const residents=readResidents((input as Input).residents)
  return {provider,profileId:readId(profileId,'账号标识'),model,effort,policy,...(autoTest?{autoTest}:{}),...(autoReview?{autoReview:true}:{}),...(residents.length?{residents}:{}),
    ...(shareResources?{shareResources:true}:{}),...(probeCodex?{probeCodex:true}:{}),
    maxParallel:Number(maxParallel),agents,shareReports,shareMembers,shareDetails,...(shareSources?{shareSources:true}:{})}
}

function workspace(home:string) {
  const dir=join(home,'projects')
  mkdirSync(dir,{mode:0o700,recursive:true})
  if(realpathSync(dir)!==join(realpathSync(home),'projects')) throw new WorkbenchError(400,'请检查项目存储目录。')
  return mkdtempSync(join(dir,'project-'))
}

const turnFields='id,seq,project_id AS projectId,conversation,origin,input,status,output,error,model,provider,created,updated'
const alive="('queued','running')"

// Keep both the opening goal and trailing constraints visible when an old
// request leaves the history window. Bound JSON size even for escaped data.
function requestExcerpt(row:Record<string,unknown>|undefined,budget:number) {
  if(!row) return
  const text=String(row.input),turn=String(row.id)
  if(JSON.stringify(text).length<=budget) return {turn,excerpt:text}
  const characters=Array.from(text)
  let low=0,high=Math.min(budget,characters.length)
  const crop=(size:number)=>characters.slice(0,Math.ceil(size/2)).join('')+'…[截断]…'+
    characters.slice(characters.length-Math.floor(size/2)).join('')
  while(low<high) {
    const mid=Math.ceil((low+high)/2)
    if(JSON.stringify(crop(mid)).length<=budget) low=mid
    else high=mid-1
  }
  return {turn,excerpt:crop(low),truncated:true}
}

export function leadStore(db:DatabaseSync,tx:Tx,home:string,createThread:(project:string,title:string)=>string,
    nativeBusy:(project:string)=>boolean,accept:(p:Input)=>unknown,probe?:ResourceProbe) {
  const query=db.prepare(`SELECT s.*,k.role FROM lead_settings s
    JOIN coordinators c ON c.project_id=s.project_id AND c.session_id=s.owner
    JOIN lead_control k ON k.project_id=s.project_id WHERE s.project_id=?
    AND NOT EXISTS(SELECT 1 FROM coordinators other WHERE other.session_id=s.owner AND other.project_id<>s.project_id)`)
  function get(projectId:string):Lead|undefined {
    const row=query.get(projectId)
    if(!row) return
    return {shareDetails:false,...JSON.parse(String(row.config)),projectId,owner:String(row.owner),version:Number(row.version),
      local:!!row.local,conversation:String(row.conversation),active:row.role==='member',handoff:control.describe(projectId)}
  }
  const clarifications=projectClarifications(db,post)
  const work=projectWork(db,queueChange)
  const guides=projectGuides(db)
  const backgrounds=projectBackgrounds(db)
  const logBackground=db.prepare('INSERT INTO lead_background_checks VALUES(?,?)')
  const resources=leadResources(createAgentResources({db,probe}))
  const orders=leadOrders(db,tx,guides,resources)
  const review=automaticReview(db,orders,guides,accept)
  const grants=residentPermissions(db)
  const turnById=db.prepare('SELECT '+turnFields+' FROM lead_turns WHERE id=?')
  const completed=` FROM lead_turns WHERE project_id=? AND conversation=? AND seq<?
    AND status='completed' AND origin=?
    AND NOT EXISTS(SELECT 1 FROM lead_clarifications c WHERE c.turn_id=lead_turns.id) ORDER BY seq`
  const recent=db.prepare('SELECT id,seq,input,output,revision'+completed+' DESC LIMIT ?')
  const earliest=db.prepare('SELECT id,input'+completed+' ASC LIMIT 1')
  const next=db.prepare('SELECT '+turnFields+" FROM lead_turns WHERE conversation=? AND status='queued' ORDER BY seq LIMIT 1")
  const running=db.prepare("SELECT 1 FROM lead_turns WHERE project_id=? AND status='running'")
  const pending=db.prepare(`SELECT count(*) AS n FROM lead_turns WHERE project_id=? AND status IN ${alive}`)
  const unclaimed=db.prepare("SELECT 1 FROM lead_inbox WHERE project_id=? AND turn_id IS NULL AND kind<>'local'")
  const nativePending=db.prepare(`SELECT 1 FROM messages m JOIN deliveries d ON d.message_id=m.id
    WHERE m.project_id=? AND m.thread_id IS NULL AND d.delivery IN ('waiting','queued','scheduled','running','sending','steering')`)
  const add=db.prepare(`INSERT INTO lead_turns(id,project_id,owner,conversation,origin,input,status,created,updated)
    VALUES (?,?,?,?,?,?,'queued',?,?)`)
  const backlog=(project:string)=>Number(pending.get(project)?.n)
  // The built-in lead cannot collect late cancellation receipts while
  // Desktop hosts the project. Let an explicit handback restore that same
  // lead to collect them. Never relax account changes or ordinary busy checks.
  const handoffReports=db.prepare(`SELECT 1 FROM lead_inbox i
    WHERE i.project_id=? AND i.turn_id IS NULL AND i.kind<>'local' AND NOT EXISTS (
      SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id
      WHERE m.project_id=i.project_id AND d.message_id=i.message_id AND i.conversation=?
        AND i.kind='cancelled' AND d.delivery='cancelled')`)
  const busy=(project:string,returningTo?:string)=>!!(backlog(project)||orders.busy(project)||
    (returningTo?handoffReports.get(project,returningTo):unclaimed.get(project)))
  const control=leadControl(db,createThread,(project,allowReported)=>{
    const selected=get(project)
    const handback=selected && !selected.active && !selected.local &&
      selected.handoff?.role==='coordinator' && !selected.handoff.managed
    return nativeBusy(project) || busy(project,handback?selected.conversation:undefined) ||
      !!(selected && orders.unreviewed(selected,allowReported))
  })
  const list=()=>db.prepare('SELECT project_id FROM lead_settings ORDER BY rowid').all()
    .flatMap(row=>get(String(row.project_id))??[])
  function record(lead:Lead,origin:LeadTurn['origin'],input:string|null,now=Date.now()) {
    const id=randomUUID()
    add.run(id,lead.projectId,lead.owner,lead.conversation,origin,input,now,now)
    return id
  }

  // A model can disappear between two requests. Capture the exact unsent
  // turns and receipt IDs the user is consenting to move, never their text.
  // An existing batch can still grow while the settings dialog is open.
  function queueChange(lead:Lead) {
    if(running.get(lead.projectId)) return
    const queued=db.prepare(`SELECT id,origin FROM lead_turns
      WHERE project_id=? AND conversation=? AND status='queued' ORDER BY seq`).all(lead.projectId,lead.conversation)
    const records=db.prepare(`SELECT i.event_id FROM lead_inbox i WHERE i.conversation=? AND i.kind<>'local' AND
      (i.turn_id IS NULL OR i.turn_id IN (SELECT coalesce(r.source_id,t.id) FROM lead_turns t
        LEFT JOIN lead_report_retries r ON r.turn_id=t.id
        WHERE t.project_id=? AND t.conversation=? AND t.status='queued')) ORDER BY i.seq`)
      .all(lead.conversation,lead.projectId,lead.conversation)
    if(!queued.length && !records.length) return
    const stamp=createHash('sha256').update(JSON.stringify([lead.conversation,lead.version,queued,records])).digest('hex')
    return {stamp,users:queued.filter(t=>t.origin==='user').length,reports:records.length}
  }
  function configure(project:string,p:Input,config:LeadConfig,canMove=false,proof?:IdleProof,prepared?:Prepared) {
    const row=db.prepare('SELECT p.path,c.session_id FROM projects p LEFT JOIN coordinators c ON c.project_id=p.id WHERE p.id=?').get(project)
    if(!row) throw new WorkbenchError(404,'找不到项目。')
    const old=get(project)
    if(p.consent!==true || p.expectedOwner!==row.session_id || p.version!==(old?.version??0)) {
      return conflict('绑定或配置已变化，请重新核对账号与授权。')
    }
    const owner=String(row.session_id??randomUUID())
    if(db.prepare('SELECT 1 FROM coordinators WHERE session_id=? AND project_id<>?').get(owner,project)) {
      return conflict('此主会话仍绑定其他项目，无法使用。')
    }
    const fresh=!old || old.provider!==config.provider || old.profileId!==config.profileId
    if(old && p.background!==undefined) return conflict('已有主会话，请在当前主对话单独确认项目背景。')
    const background=p.background!==undefined?backgrounds.verified(prepared,project):fresh?undefined:old?.background
    if(background?.allowAuto && config.policy==='confirm') delete background.allowAuto
    if(background?.allowCli && config.policy!=='cli') delete background.allowCli
    if(fresh && old && clarifications.open(old)) return conflict('请先结束需求讨论，再更换账号。')
    grants.check(project,config)
    const removed=(old?.residents??[]).filter(g=>!config.residents?.some(r=>sameGrant(g,r)))
    if((fresh && (busy(project) || old && orders.unreviewed(old,p.allowReported===true))) || nativePending.get(project)) {
      return conflict('请先处理未结消息、派发和待验收的交付，再更换账号或启用创造模式。')
    }
    const pending=!fresh && !!(backlog(project) || unclaimed.get(project))
    if(pending && (removed.length || (old.residents?.length??0)!==(config.residents?.length??0) ||
       !!old.shareResources!==!!config.shareResources || !!old.probeCodex!==!!config.probeCodex ||
       old.autoTest!==config.autoTest || !!old.autoReview!==!!config.autoReview || old.shareReports!==config.shareReports ||
       old.shareMembers!==config.shareMembers || old.shareDetails!==config.shareDetails || !!old.shareSources!==!!config.shareSources || old.policy!==config.policy ||
       old.agents.length!==config.agents.length || old.agents.some(agent=>!config.agents.includes(agent)))) {
      return conflict('主会话有未结消息，请先处理队列再更换授权。')
    }
    const move=pending && (old.model!==config.model || old.effort!==config.effort)
    if(move || p.queueStamp!==undefined) {
      if(!move || !canMove || typeof p.queueStamp!=='string' || config.maxParallel!==old.maxParallel ||
        p.queueStamp!==queueChange(old)?.stamp) {
        return conflict('请重新打开模型设置，核对队列和当前轮次。更换模型需要单独确认未发内容。')
      }
      // Saving the new selection must not itself send pending input. Keep
      // any rate limit or uncertain-delivery warning until explicit resume.
      db.prepare('INSERT OR IGNORE INTO lead_pauses VALUES (?,?,?)')
        .run(project,old.conversation,'模型设置已更改，请核对未发送的内容后继续队列。')
    }
    if(!row.path) db.prepare('UPDATE projects SET path=? WHERE id=?').run(workspace(home),project)
    if(!row.session_id) db.prepare('INSERT INTO coordinators VALUES (?,?,?)').run(project,owner,'Threads Coordinator')
    // A detached owner may still have a stale tab open. Never reuse a
    // revision even when the next setup begins with expected version zero.
    const previous=Number(db.prepare('SELECT version FROM lead_versions WHERE project_id=?').get(project)?.version??0)
    const version=Math.max(old?.version??0,previous)+1
    db.prepare('INSERT OR REPLACE INTO lead_versions VALUES (?,?)').run(project,version)
    const local=!row.session_id || old?.local
    control.configure(project,!!local,p,proof)
    const conversation=fresh?randomUUID():old.conversation
    if(!fresh && ((old.policy!==config.policy && (config.policy==='confirm' || old.policy==='cli')) ||
        (old.autoTest && old.autoTest!==config.autoTest) || old.shareResources && !config.shareResources ||
        old.probeCodex && !config.probeCodex)) orders.confirmQueued(old)
    if(old) for(const grant of removed) grants.revoke(old,grant)
    if(fresh) {
      db.prepare('DELETE FROM lead_pauses WHERE project_id=?').run(project)
      db.prepare('UPDATE lead_work_pauses SET conversation=? WHERE project_id=?').run(conversation,project)
    }
    // Replies may quote a previous report or a privileged tool result.
    // After a reduction in scope, retain the local timeline and the user's
    // own requests, but don't replay old assistant text to the model.
    const reduced=!fresh && (removed.length || old.shareReports && !config.shareReports || old.shareMembers && !config.shareMembers ||
      old.shareResources && !config.shareResources || old.probeCodex && !config.probeCodex ||
      old.shareDetails && !config.shareDetails || old.shareSources && !config.shareSources || old.agents.some(agent=>!config.agents.includes(agent)))
    if(fresh || old?.probeCodex!==config.probeCodex) resources.invalidate(project)
    const assistantSince=fresh?undefined:reduced?version:old.assistantSince
    db.prepare('INSERT OR REPLACE INTO lead_settings VALUES (?,?,?,?,?,?)')
      .run(project,owner,local?1:0,conversation,version,JSON.stringify({...config,assistantSince,...(hasBackground(background)?{background}:{})}))
    return {id:conversation,version}
  }

  // At most four report batches can be ahead of an incoming user turn.
  // The rest remain durably unclaimed. Once admitted, all turns keep FIFO.
  const maxTurns=48,maxReportTurns=4,batchSize=6
  const reportCount=db.prepare(`SELECT count(*) AS n FROM lead_turns
    WHERE project_id=? AND conversation=? AND status IN ${alive} AND origin='reports'`)
  const reportBatches=(lead:Lead)=>Number(reportCount.get(lead.projectId,lead.conversation)?.n)
  const tail=db.prepare(`SELECT id,origin,status,EXISTS(SELECT 1 FROM lead_report_retries WHERE turn_id=id) AS replay
    FROM lead_turns WHERE conversation=? ORDER BY seq DESC LIMIT 1`)
  const count=db.prepare(`SELECT count(*) AS n,count(b.seq) AS closed FROM lead_inbox i
    LEFT JOIN lead_report_boundaries b ON b.seq=i.seq WHERE i.turn_id=?`)
  const attach=db.prepare('UPDATE lead_inbox SET turn_id=? WHERE seq=? AND turn_id IS NULL')
  const awaiting=db.prepare(`SELECT i.seq,i.created,b.seq AS boundary FROM lead_inbox i
    LEFT JOIN lead_report_boundaries b ON b.seq=i.seq WHERE i.project_id=? AND i.conversation=?
      AND i.turn_id IS NULL AND i.kind<>'local' ORDER BY i.seq LIMIT ?`)
  const boundary=db.prepare(`INSERT OR IGNORE INTO lead_report_boundaries SELECT seq FROM lead_inbox
    WHERE project_id=? AND conversation=? AND turn_id IS NULL AND kind<>'local' ORDER BY seq DESC LIMIT 1`)
  function collect(lead:Lead) {
    const last=tail.get(lead.conversation)
    const open=last?.origin==='reports' && !last.replay && last.status==='queued'?count.get(last.id):undefined
    let size=Number(open?.n??0)
    let id=open && !open.closed && size<batchSize?String(last!.id):undefined
    let free=Math.min(maxTurns-backlog(lead.projectId),maxReportTurns-reportBatches(lead))
    if(!id && free<=0) return false
    let changed=false
    for(const e of awaiting.all(lead.projectId,lead.conversation,maxReportTurns*batchSize)) {
      if(!id) {
        if(free<=0) break
        free--
        size=0
        id=record(lead,'reports',null,Number(e.created))
      }
      attach.run(id,e.seq)
      if(++size===batchSize || e.boundary) id=undefined
      changed=true
    }
    return changed
  }

  function receive(lead:Lead,messageId:string) {
    // Keep the original local timeline link even when the model has no
    // permission to see this notice. Later consent is never retroactive.
    db.prepare(`INSERT OR IGNORE INTO lead_inbox(event_id,project_id,conversation,message_id,kind,created)
      VALUES (?,?,?,?,?,?)`).run(messageId,lead.projectId,lead.conversation,messageId,lead.shareReports?'notice':'local',Date.now())
  }
  function reserve(lead:Lead,report=false) {
    // Give earlier receipts their share of the next free slots before a
    // new prompt, without letting a large burst reject all human input.
    collect(lead)
    if(backlog(lead.projectId)>=maxTurns || (report && reportBatches(lead)>=maxReportTurns)) {
      return conflict('主会话积压较多，请先处理队列或撤回未发送内容。')
    }
    boundary.run(lead.projectId,lead.conversation)
  }
  function post(lead:Lead,text:string,pasted?:PastedImages) {
    reserve(lead)
    const id=record(lead,'user',readText(text,'消息',32000,!!pasted))
    for(const {name,encoded} of pasted?.()??[]) {
      addPicture.run(id,name,pictureDigest(Buffer.from(encoded,'base64')),lead.model)
    }
    return {id}
  }
  const priorRetry=db.prepare('SELECT 1 FROM lead_report_retries WHERE previous_id=?')
  const linkRetry=db.prepare('INSERT INTO lead_report_retries VALUES (?,?,?)')
  const addPicture=db.prepare('INSERT INTO lead_turn_images VALUES (?,?,?,?)')
  const pictureRows=db.prepare('SELECT name,digest,model FROM lead_turn_images WHERE turn_id=? ORDER BY rowid')
  const pictureDigest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
  const storedPictures=(turn:string)=>pictureRows.all(turn) as {name:string;digest:string;model:string}[]
  const queuedPictures=db.prepare(`SELECT 1 FROM lead_turn_images i JOIN lead_turns t ON t.id=i.turn_id
    WHERE t.project_id=? AND t.status='queued' LIMIT 1`)
  const projectPictures=db.prepare(`SELECT i.turn_id AS turnId,i.name FROM lead_turn_images i JOIN lead_turns t ON t.id=i.turn_id
    WHERE t.project_id=? ORDER BY i.rowid`)
  const scopedPicture=db.prepare(`SELECT i.digest FROM lead_turn_images i JOIN lead_turns t ON t.id=i.turn_id
    WHERE t.project_id=? AND i.turn_id=? AND i.name=?`)
  function verifiedPicture(name:string,digest:string) {
    let bytes:Buffer
    try { bytes=storedPicture(home,name) }
    catch { throw new ProviderError('image_unavailable') }
    const mime=imageMime(bytes)
    if(!mime || pictureDigest(bytes)!==digest) throw new ProviderError('image_unavailable')
    return {bytes,mime}
  }
  function pictures(turnId:string) {
    return storedPictures(turnId).map(row=>row.name)
  }
  // Re-read and re-verify the stored bytes when the turn runs. A missing or
  // altered file fails the turn instead of sending text in place of the image.
  function turnImages(turnId:string):ModelImage[] {
    let size=0
    return storedPictures(turnId).map(({name,digest})=>{
      const {bytes,mime}=verifiedPicture(name,digest)
      size+=bytes.length
      if(size>maxImageBytes) throw new ProviderError('image_unavailable')
      return {mime,data:bytes.toString('base64')}
    })
  }
  function retryUser(lead:Lead,previous:LeadTurn,reviewOnly:boolean) {
    if(priorRetry.get(previous.id)) return conflict('本轮已有后续记录，请先核对。')
    const committed=!!db.prepare('SELECT 1 FROM lead_effects WHERE turn_id=?').get(previous.id)
    if(committed!==reviewOnly) return conflict(committed?'本轮已有派单或建议，请只读核对，避免重复派发。':'本轮没有已保存的操作。')
    if(!committed) {
      const {id}=clarifications.retry(lead,previous.id,previous.input)
      // A retry reuses the stored files. It never writes a second copy and
      // never re-reads them from the request.
      for(const {name,digest,model} of storedPictures(previous.id)) addPicture.run(id,name,digest,model)
      linkRetry.run(id,previous.id,previous.id)
      return {id}
    }
    // A recovery report is explicitly requested. It cannot run tools that
    // dispatch members or propose cancellations, even with a fresh task key.
    reserve(lead,true)
    const id=record(lead,'reports',null)
    db.prepare(`INSERT INTO lead_inbox(event_id,project_id,conversation,message_id,kind,created,turn_id)
      VALUES(?,?,?,?,'recovery',?,?)`).run(previous.id+':recovery',lead.projectId,lead.conversation,previous.id,Date.now(),id)
    linkRetry.run(id,previous.id,id)
    return {id}
  }
  function retryReports(lead:Lead,previous:string) {
    reserve(lead,true)
    if(priorRetry.get(previous)) return conflict('这批回报已经重新排队，请查看后续记录。')
    const source=String(db.prepare('SELECT source_id FROM lead_report_retries WHERE turn_id=?').get(previous)?.source_id??previous)
    if(!db.prepare('SELECT 1 FROM lead_inbox WHERE turn_id=? AND conversation=? AND project_id=?')
      .get(source,lead.conversation,lead.projectId)) return conflict('没有可重新汇总的回报。')
    const id=record(lead,'reports',null)
    linkRetry.run(id,previous,source)
    return {id}
  }

  const receiptEvents=db.prepare(`SELECT i.event_id AS eventId,i.kind,i.message_id AS messageId,i.order_id AS orderId,
        i.created,coalesce(m.thread_id,r.thread_id) AS threadId,a.task_id AS taskId,a.version,a.attempt,o.task_key AS taskKey
      FROM lead_inbox i LEFT JOIN messages m ON m.id=i.message_id LEFT JOIN child_reports r ON r.message_id=i.message_id
      LEFT JOIN task_attempts a ON a.message_id=i.message_id LEFT JOIN lead_orders o ON o.id=i.order_id
      WHERE i.turn_id=coalesce((SELECT source_id FROM lead_report_retries WHERE turn_id=?),?) ORDER BY i.seq`)
  const events=(turnId:string)=>receiptEvents.all(turnId,turnId)
  function reports(lead:Lead,turnId:string,stale=false) {
    const reviewable:string[]=[]
    const receipts=events(turnId).map(event=>{
      if(event.kind==='recovery') return {...event,effects:orders.effects(lead,String(event.messageId))}
      if(event.kind==='check') {
        const evidence=orders.inspect(lead,String(event.taskKey),String(event.orderId),'tasks',undefined,'evidence')
        return {...event,...orders.inspect(lead,String(event.taskKey),String(event.orderId)),evidence}
      }
      if(event.kind==='notice') {
        const row=lead.shareReports && db.prepare(`SELECT b.provider,m.text FROM child_reports r
          JOIN messages m ON m.id=r.message_id JOIN threads t ON t.id=r.thread_id AND t.project_id=m.project_id
          JOIN child_bindings b ON b.thread_id=t.id AND b.provider=r.provider AND b.session_id=r.session_id
          WHERE r.message_id=? AND m.project_id=? AND t.status='open'`).get(event.messageId,lead.projectId)
        return {...event,...(row?{
          sender:row.provider==='claude'?'Claude Desktop · '+String(event.threadId).slice(-8)
            :residentAlias(row.provider==='codex-desktop'?'codex-desktop':'antigravity',String(event.threadId)),
          excerpt:orders.modelText(lead,String(row.text)).slice(0,1400)}:{status:'withheld'})}
      }
      // A late reply may follow an unknown delivery. Only the answered
      // event carries its evidence, even if both are processed together.
      if(event.kind==='waiting_user') {
        return {...event,status:event.kind,reason:'成员等待用户在子会话直接回复。'}
      }
      if(event.kind!=='answered') {
        const info=orders.inspect(lead,String(event.taskKey),String(event.orderId))
        const reason='reason' in info && info.status===event.kind ? info.reason : undefined
        return {...event,status:event.kind,...(reason?{reason}:{})}
      }
      const details=orders.inspect(lead,String(event.taskKey),String(event.orderId))
      const packet=!stale && review.candidate(lead,turnId,String(event.messageId))
      if(!packet) return {...event,...details}
      reviewable.push(String(event.messageId))
      const {excerpt,truncatedFields,...fields}=details as Input
      return {...event,...fields,assessment:packet.assessment,report:packet.report}
    })
    return {origin:'reports' as const,reports:receipts,...(reviewable.length?{reviewable}:{})}
  }
  const current=(id:string)=>turnById.get(id) as LeadTurn|undefined
  function timeline(project:string) {
    const traces=db.prepare('SELECT trace FROM lead_calls WHERE turn_id=? ORDER BY rowid')
    const entries=db.prepare(`SELECT ${turnFields},revision,
      (SELECT receipt FROM lead_background_checks WHERE turn_id=lead_turns.id) AS backgroundCheck,
      EXISTS(SELECT 1 FROM lead_effects WHERE turn_id=lead_turns.id) AS hasEffects,
      coalesce((SELECT version FROM lead_turn_guides WHERE turn_id=lead_turns.id),0) AS guideVersion,
      (SELECT previous_id FROM lead_report_retries WHERE turn_id=lead_turns.id) AS retryOf,
      (SELECT turn_id FROM lead_report_retries WHERE previous_id=lead_turns.id) AS retriedBy
      FROM lead_turns WHERE project_id=? ORDER BY seq`).all(project) as LeadTurn[]
    return entries.map(row=>({...row,...clarifications.fields(row.id),
      backgroundCheck:JSON.parse(String(row.backgroundCheck??'null')),error:row.error?JSON.parse(row.error) as ModelFailure:null,
      traces:traces.all(row.id).map(t=>JSON.parse(String(t.trace)) as ExchangeTrace),
      events:row.origin==='reports'?events(row.id):[]}))
  }
  function finish(id:string,result:{text:string;model:string;clarification?:Clarification;assessments?:Assessment[]}|{error:ModelFailure},pause=false) {
    const accepted:string[]=[]
    let lead:Lead|undefined
    const finished=tx(()=>{
      const e='error' in result?result.error:null
      const state=!e?'completed':e.code==='cancelled'?'cancelled':e.code==='delivery_unknown'?'unknown':'failed'
      const {changes}=db.prepare(`UPDATE lead_turns SET status=?,output=?,model=coalesce(?,model),error=?,updated=?
        WHERE id=? AND status='running'`).run(state,'text' in result?result.text:null,'model' in result?result.model:null,
          e?JSON.stringify(e):null,Date.now(),id)
      if(changes && 'clarification' in result && result.clarification) clarifications.save(id,result.clarification)
      if(changes && 'assessments' in result && result.assessments?.length) {
        const turn=turnById.get(id)
        if(turn?.origin==='reports') lead=get(String(turn.projectId))
        if(lead) accepted.push(...review.finish(lead,id,result.assessments))
      }
      if(changes && pause && e) {
        db.prepare('INSERT OR REPLACE INTO lead_pauses SELECT project_id,conversation,? FROM lead_turns WHERE id=?').run(e.message,id)
      }
      if(changes) bump(db)
      return !!changes
    })
    if(lead) for(const order of accepted) orders.cleanup(lead,order)
    return finished
  }
  return {
    get,list,busy,orders,guides,current,receive,clarifications,retryUser,retryReports,configure,queueChange,finish,detachResident:grants.detach,
    control,work,backgrounds,resources,
    images:pictures,
    imageModel:(turn:string)=>storedPictures(turn)[0]?.model,
    imageIndex(project:string) {
      const grouped=new Map<string,string[]>()
      for(const {turnId,name} of projectPictures.all(project) as {turnId:string;name:string}[]) {
        const names=grouped.get(turnId)
        if(names) names.push(name)
        else grouped.set(turnId,[name])
      }
      return grouped
    },
    viewImage(project:string,turn:string,name:string) {
      const row=scopedPicture.get(project,turn,name)
      if(row) return verifiedPicture(name,String(row.digest))
    },
    hasQueuedImages:(project:string)=>!!queuedPictures.get(project),
    hasReceipt:(id:string)=>!!db.prepare('SELECT 1 FROM lead_receipts WHERE id=?').get(id),
    saveBackground(lead:Lead,p:Input,prepared?:Prepared) {
      if(p.confirm!==true) return conflict('请确认本次要交给主模型的背景。')
      const grant=backgrounds.verified(prepared,lead.projectId)
      if((grant.allowAuto && lead.policy==='confirm') || (grant.allowCli && lead.policy!=='cli')) return conflict('请先核对当前派单策略。')
      const background=hasBackground(grant)?grant:undefined
      if(JSON.stringify(background)===JSON.stringify(lead.background)) return {id:lead.conversation,version:lead.version}
      const old=lead.background
      if(old && (old.name && old.name!==grant.name || old.note && (old.note!==grant.note || old.reference!==grant.reference) ||
          old.sources.some(key=>!grant.sources.includes(key)))) {
        // Draft goals and titles can themselves quote a source. Keep them on
        // the local timeline, but never launch or replay them after removal.
        db.prepare(`UPDATE lead_background_checks SET receipt=json_set(receipt,'$.revoked',1)
          WHERE turn_id IN (SELECT id FROM lead_turns WHERE conversation=?)`).run(lead.conversation)
        db.prepare(`UPDATE lead_orders SET state='withdrawn',reason='项目背景已撤回，请依据当前资料重新安排。',updated=?
          WHERE conversation=? AND state IN ('suggested','queued')
          AND turn_id IN (SELECT turn_id FROM lead_background_checks WHERE json_extract(receipt,'$.revoked')=1)`)
          .run(Date.now(),lead.conversation)
      }
      const version=guides.reconsider(lead)
      db.prepare(`UPDATE lead_settings SET config=json_patch(config,?) WHERE project_id=? AND conversation=?`)
        .run(JSON.stringify({background:background??null}),lead.projectId,lead.conversation)
      return {id:lead.conversation,version}
    },
    recordBackground(id:string,project:ProjectInfo) {
      if(project.name || project.note || project.sources.length || project.stale) {
        // Retain references and checks, never a second copy of document bodies.
        logBackground.run(id,JSON.stringify({name:!!project.name,note:!!project.note,stale:project.stale,
          sources:project.sources.map(({label,text})=>({label,digest:createHash('sha256').update(text).digest('hex').slice(0,12)}))}))
      }
    },
    checkDelivery(lead:Lead,p:Input) {
      const row=orders.expecting(lead,readId(p.id,'任务编号'))
      if(p.confirm!==true || !row.messageId || p.messageId!==row.messageId || row.delivery!=='answered' ||
        row.stale || row.verdict || p.taskVersion!==row.version) return conflict('请核对当前待验收的交付。')
      const event=row.messageId+':check:'+guides.current(lead).version
      if(!db.prepare(`INSERT OR IGNORE INTO lead_inbox(event_id,project_id,conversation,message_id,kind,order_id,created)
        VALUES (?,?,?,?,'check',?,?)`).run(event,lead.projectId,lead.conversation,row.messageId,row.id,Date.now()).changes) {
        return conflict('本版交付已安排复核，请查看原记录。')
      }
      return {id:row.id}
    },
    handoff(project:string,p:Input,proof?:IdleProof) {
      const lead=get(project)
      if(!lead) return conflict('当前项目没有可交接的原会话。')
      if(clarifications.open(lead)) return conflict('请先结束需求讨论，再交接主会话。')
      return control.transfer(lead,p,proof,grants.detach)
    },
    probe(input:unknown) {
      if(!input || typeof input!=='object' || Array.isArray(input)) return
      const p=input as Input
      if(p.type!=='configure' && p.type!=='handoff') return
      if(db.prepare('SELECT 1 FROM lead_receipts WHERE id=?').get(readId(p.requestId,'请求编号'))) return
      const project=readId(p.projectId,'项目编号')
      const target=control.target(project,p)
      if(target) return {project,path:target.path,owner:target.owner,version:target.version??0}
    },
    pause:(conversation:string)=>db.prepare('SELECT reason FROM lead_pauses WHERE conversation=?').get(conversation)?.reason as string|undefined,
    resume:(conversation:string)=>db.prepare('DELETE FROM lead_pauses WHERE conversation=?').run(conversation),
    transact(requestId:string,raw:Input,fn:(write:PictureWriter)=>object) {
      return withPictures(home,write=>tx(()=>{
        const digest=createHash('sha256').update(JSON.stringify(raw)).digest('hex')
        const prior=db.prepare('SELECT * FROM lead_receipts WHERE id=?').get(requestId)
        if(prior) {
          if(prior.fingerprint!==digest) return conflict('此请求编号已经用于其他内容。')
          return JSON.parse(String(prior.result)) as {id:string}
        }
        const result=fn(write)
        db.prepare('INSERT INTO lead_receipts VALUES (?,?,?)').run(requestId,digest,JSON.stringify(result))
        bump(db)
        return result
      }))
    },
    recover() {
      tx(()=>{
        const {changes}=db.prepare(`UPDATE lead_turns SET status='unknown',error=?,updated=? WHERE status='running'`)
          .run(JSON.stringify({code:'delivery_unknown',message:errorMessages.delivery_unknown}),Date.now())
        // A restored queue flag must not revive a closed discussion draft.
        const stale=db.prepare(`UPDATE lead_turns SET status='cancelled',updated=?
          WHERE status='queued' AND origin='user' AND id IN
          (SELECT turn_id FROM lead_clarifications WHERE state<>'open')`).run(Date.now())
        if(orders.recover() || changes || stale.changes) bump(db)
      })
    },
    collect(lead:Lead) {
      if(!unclaimed.get(lead.projectId)) return false
      return tx(()=>{const result=collect(lead);if(result) bump(db);return result})
    },
    claim(lead:Lead) {
      if(!next.get(lead.conversation)||running.get(lead.projectId)||work.paused(lead)) return
      return tx(()=>{
        const fresh=get(lead.projectId)
        if(!fresh?.active || work.paused(fresh) || fresh.version!==lead.version || fresh.conversation!==lead.conversation || running.get(lead.projectId)) return
        const row=next.get(lead.conversation) as LeadTurn|undefined
        if(!row) return
        db.prepare(`UPDATE lead_turns SET status='running',model=?,provider=?,revision=?,updated=? WHERE id=?`)
          .run(lead.model,lead.provider,lead.version,Date.now(),row.id)
        bump(db)
        guides.trackTurn(lead,row.id)
        return row
      })
    },
    withdraw(lead:Lead,id:string) {
      if(!db.prepare("UPDATE lead_turns SET status='cancelled',updated=? WHERE conversation=? AND id=? AND status='queued'")
        .run(Date.now(),lead.conversation,id).changes) return conflict('该轮次已离开队列，请刷新核对。')
      return {id}
    },
    trace(id:string,value:ExchangeTrace) {
      db.prepare(`INSERT INTO lead_calls VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET trace=excluded.trace
        WHERE lead_calls.turn_id=excluded.turn_id`).run(value.requestId,id,JSON.stringify(value))
    },
    context(lead:Lead,row:LeadTurn,project?:ProjectInfo) {
      const draft=clarifications.context(row.id)
      if(draft) return {history:[],snapshot:null,input:{origin:'user' as const,text:draft.draft,clarification:draft.kind}}
      // A burst of member summaries must not evict all user decisions. These
      // are prior completed turns in this account's conversation only.
      const users=recent.all(lead.projectId,lead.conversation,row.seq,'user',8)
      const summaries=recent.all(lead.projectId,lead.conversation,row.seq,'reports',4)
      const history=[...users,...summaries].sort((a,b)=>Number(a.seq)-Number(b.seq)).flatMap(item=>[
        ...(item.input?[{role:'user' as const,text:String(item.input)}]:[]),
        ...(!project?.stale && Number(item.revision)>=Number(lead.assistantSince??0)?[{role:'assistant' as const,text:orders.modelText(lead,String(item.output))}]:[])])
      const input=row.origin==='user'
        ?{origin:'user' as const,text:row.input,...(pictures(row.id).length?{images:turnImages(row.id)}:{})}
        :reports(lead,row.id,!!project?.stale)
      const prior=users.at(-1)
      const first=users.length===8 && prior?earliest.get(lead.projectId,lead.conversation,prior.seq,'user'):undefined
      return {history,input,snapshot:{...orders.snapshot(lead,project,row.origin==='user'),
        firstCompletedUserRequest:requestExcerpt(first,1150),lastCompletedUserRequest:requestExcerpt(users[0],600)}}
    },
    view(projectId:string) {
      const lead=get(projectId)
      const turns=timeline(projectId)
      if(!lead && !turns.length) return
      const noticeIds=lead?db.prepare("SELECT message_id FROM lead_inbox WHERE conversation=? AND kind IN ('notice','local')")
        .all(lead.conversation).map(row=>String(row.message_id)):[]
      const items=orders.view(projectId,lead)
      const unbatched=lead?Number(db.prepare(`SELECT count(*) AS n FROM lead_inbox WHERE project_id=?
        AND conversation=? AND turn_id IS NULL AND kind<>'local'`).get(lead.projectId,lead.conversation)?.n):0
      const details=lead?{unbatched,clarification:clarifications.open(lead),guide:guides.current(lead),guideHistory:guides.history(lead),projectPause:work.review(lead),
        work:workProgress(items.filter(o=>o.conversation===lead.conversation),guides.current(lead).version)}:{}
      return {lead,turns,...details,orders:items,proposals:orders.proposals(projectId),noticeIds}
    },
  }
}
