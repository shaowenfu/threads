import {researchHead} from './task-workspace.ts'
import {coordinate} from '../../../packages/coordinator/src/index.ts'
import {autoText,type Prepared} from './lead-background.ts'
import type {IdleProof} from './lead-control.ts'
import {errorMessages,failure,ProviderError,type ModelProvider,type ProviderId,type ModelInfo} from '../../../packages/adapters/src/model-provider.ts'
import {readId,readRequest,readText,WorkbenchError,type openWorkbench} from './workbench-store.ts'
import {retrySpec} from './project-brief.ts'
import type {createCliRunner} from './cli-tasks.ts'
import {conflict,readConfig,type Input,type Lead,type LeadConfig,type LeadTurn} from './lead-store.ts'
import {pictureInputs} from './child-images.ts'

export type Accounts={
  state:()=>{accounts:{provider:ProviderId;profileId:string;models:ModelInfo[];canInfer:boolean;status:string}[]}
  provider:(id:ProviderId,profile:string)=>ModelProvider|undefined
}
type Active={id:string;stop:AbortController;partial:string;last:number}
const pauseOn=new Set(['auth_invalid','auth_expired','auth_rejected','model_unavailable','rate_limited',
  'subscription_sharing_usage_limit_exceeded','subscription_sharing_usage_unavailable','delivery_unknown',
  'subscription_sharing_unsupported_capability','upstream_unavailable','credential_store_error'])

// No network or member process is owned by an HTTP request. A single pump
// claims turns after the bridge has acquired the workbench's exclusive socket.
export function createLeadRuntime(store:ReturnType<typeof openWorkbench>,cli:ReturnType<typeof createCliRunner>,
    accounts:Accounts,changed:()=>void) {
  const {lead:data}=store
  const orders=data.orders
  const active=new Map<string,Active>()
  let started=false,closed=false,scheduled=false
  let revision=0
  const notify=()=>{revision++;changed()}
  function selection(cfg:LeadConfig) {
    const account=accounts.state().accounts.find(a=>a.provider===cfg.provider && a.profileId===cfg.profileId)
    const model=account?.models.find(m=>m.id===cfg.model)
    const ready=account?.canInfer && account.status==='ready'
    const supported=model && (cfg.effort==='default'||model.efforts?.includes(cfg.effort))
    return {modelMissing:!!ready && !supported,
      provider:ready && supported?accounts.provider(cfg.provider,cfg.profileId):undefined,
      // Only a catalog that names image input for this exact model counts.
      imageInput:!!ready && !!supported && !!model?.imageInput}
  }
  const available=(cfg:LeadConfig)=>selection(cfg).provider
  function check(project:string,p:Input) {
    const lead=data.get(project)
    if(!lead?.active || p.version!==lead.version) return conflict('请刷新主会话，确认项目、账号及设置后继续。')
    return lead
  }
  function kick() {
    if(closed || !started || scheduled) return
    scheduled=true
    setImmediate(()=>{
      scheduled=false
      if(!closed) pump()
    })
  }
  async function run(lead:Lead,row:LeadTurn,provider:ModelProvider) {
    const key=lead.projectId
    const task={id:row.id,stop:new AbortController(),partial:'',last:0}
    const signal=provider.sessionSignal?AbortSignal.any([task.stop.signal,provider.sessionSignal]):task.stop.signal
    active.set(key,task)
    notify()
    const valid=()=>!closed && active.get(key)===task
    let startedRequest=false
    try {
      // Discussion drafts never load background or carry it into the
      // model. Recheck the saved grant after asynchronous local reads.
      const draft=data.clarifications.context(row.id)
      const pending=!draft && row.origin==='user' && data.resources.refresh(lead)
      const background=lead.background && !draft?await data.backgrounds.resolve(lead):undefined
      if(pending) {
        void pending.then(()=>{if(!closed && data.get(key)?.version===lead.version) notify()})
        // Do not let a missing or slow optional catalog block a conversation.
        const timeout=AbortSignal.timeout(500)
        await Promise.race([pending,new Promise<void>(resolve=>timeout.addEventListener('abort',()=>resolve(),{once:true}))])
      }
      if(!valid()) return
      if(data.get(key)?.version!==lead.version || data.work.paused(lead) || signal.aborted) {
        data.finish(row.id,{error:failure({},'cancelled')})
        return
      }
      if(background) data.recordBackground(row.id,background)
      // A turn whose pasted images cannot be read fails here. It never
      // continues as a text-only turn with the images quietly left out.
      if(data.images(row.id).length && (!selection(lead).imageInput || data.imageModel(row.id)!==lead.model)) {
        data.finish(row.id,{error:failure({},'image_input_unsupported')})
        return
      }
      const context=data.context(lead,row,background)
      const result=await coordinate({
        ...context,mode:store.brief.plans.mode(key),profileId:lead.profileId,model:lead.model,effort:lead.effort,
        // The provider may retire its lease *to report* an auth error.
        // Forward user cancellation separately so the error can pause the
        // queue. The combined signal still guards every side effect.
        conversationId:lead.conversation,provider,signal:task.stop.signal,agents:orders.agents(lead),routing:lead.shareResources===true,
        trace:t=>{startedRequest=true;if(valid()) data.trace(row.id,t)},
        execute:commands=>{
          if(!valid() || signal.aborted) throw new ProviderError('cancelled')
          if(data.work.paused(lead)) throw new ProviderError('cancelled')
          const results=orders.execute(lead,row.id,commands)
          notify()
          kick()
          return results
        },
        publish:text=>{
          if(!valid() || signal.aborted) return
          task.partial=text
          if(Date.now()-task.last>100 || !text) {task.last=Date.now();notify()}
        }
      })
      if(!valid()) return
      if(signal.aborted && !('error' in result)) {
        data.finish(row.id,{error:failure({},'cancelled')})
        return
      }
      data.finish(row.id,result,'error' in result && pauseOn.has(result.error.code))
    } catch (issue) {
      if(valid()) {
        const error=issue instanceof ProviderError?issue.detail:failure({},startedRequest?'delivery_unknown':'cancelled')
        data.finish(row.id,{error},startedRequest)
      }
    } finally {
      if(valid()) {active.delete(key);notify();kick()}
    }
  }
  const quotaHold=(lead:Lead,provider?:ModelProvider)=>provider?.isPaused?.(lead.profileId)?
    errorMessages.subscription_sharing_usage_limit_exceeded:undefined
  function pump() {
    const leads=data.list().filter(l=>l.active)
    if(!leads.length) return
    let dirty=false
    const ready:Lead[]=[]
    for(const lead of leads) {
      if(data.collect(lead)) dirty=true
      if(data.work.paused(lead) || data.pause(lead.conversation)) continue
      const provider=available(lead)
      if(!provider || quotaHold(lead,provider)) continue
      ready.push(lead)
      if(active.has(lead.projectId)) continue
      const row=data.claim(lead)
      if(row) void run(lead,row,provider)
    }
    // Limit synchronous launch work, even if a large graph just became ready.
    for(let i=0;i<6;i++) {
      const {job,changed}=orders.take(ready)
      if(changed) dirty=true
      if(!job) break
      let reason:string|undefined
      try {
        if(job.method==='desktop') {
          const {coordinatorId,sessionId}=job.params
          const request=readRequest({...job.params,projectId:job.projectId,type:'sendThread',mode:'queue'})
          if(request.action.type!=='sendThread') throw Error('Unexpected dispatch type')
          request.action.retry=retrySpec(job.params)
          store.action(request,{path:store.location(job.projectId),coordinatorId:String(coordinatorId),
            session:{id:String(sessionId),name:''}})
        } else cli.request(job.method,job.params)
      }
      catch(e) {reason=e instanceof WorkbenchError?e.message:'成员启动未得到确认。'}
      orders.settled(job.id,reason)
      kick()
    }
    if(dirty) notify()
  }
  function act(p:Input,proof?:IdleProof,prepared?:Prepared) {
    if(!started || closed) throw new WorkbenchError(503,'等待工作台取得运行权限。')
    const requestId=readId(p.requestId,'请求编号')
    const project=readId(p.projectId,'项目编号')
    if(p.type==='handoff') return data.transact(requestId,p,()=>data.handoff(project,p,proof))
    if(p.type==='configure') {
      const cfg=readConfig(p.config)
      if(!available(cfg)) return conflict('请先授权，并从该账号的可用清单选择模型和推理等级。')
      return data.transact(requestId,p,()=>{
        if(data.hasQueuedImages(project) && data.get(project)?.model!==cfg.model) {
          return conflict('队列中有带图片的消息。请先让原模型处理，或撤回后再更换模型。')
        }
        const old=p.queueStamp!==undefined && data.get(project)
        const current=old?available(old):undefined
        const canMove=!!old && (!current || !!data.pause(old.conversation) || !!quotaHold(old,current))
        return data.configure(project,p,cfg,canMove,proof,prepared)
      })
    }
    if(p.type==='holdProject' || p.type==='continueProject') {
      return data.transact(requestId,p,()=>data.work.change(check(project,p),p))
    }
    if(p.type==='saveBackground') {
      let revoke:Active|undefined
      const result=data.transact(requestId,p,()=>{
        const previous=check(project,p)
        const saved=data.saveBackground(previous,p,prepared)
        const running=active.get(project)
        if(running && previous.background && previous.version!==saved.version &&
            !data.clarifications.context(running.id)) revoke=running
        return saved
      })
      // Abort after commit, and never on an idempotent replay. This also
      // stops requests still waiting for an account before their first send.
      revoke?.stop.abort()
      return result
    }
    if(p.type==='readSource') return data.guides.readSource(check(project,p),p)
    if(p.type==='saveSource') return data.transact(requestId,p,()=>data.guides.saveSource(check(project,p),p))
    if(p.type==='saveGuide') return data.transact(requestId,p,()=>data.guides.save(check(project,p),p))
    if(p.type==='send') return data.transact(requestId,p,write=>{
      const lead=check(project,p)
      const pictures=p.pictures===undefined?undefined:pictureInputs(p.pictures)
      if(p.pictures!==undefined && !pictures) {
        throw new WorkbenchError(400,'每次最多粘贴 4 张有效的 PNG、JPEG、GIF 或 WebP 图片，合计不超过 5 MiB。每张最长边 8192 像素，总像素不超过 16777216。')
      }
      if(pictures && !selection(lead).imageInput) {
        return conflict('当前模型未确认支持图片输入，图片没有发送。请更换模型，或移除图片后只发送文字。')
      }
      const save=pictures && (()=>write(pictures).map((name,index)=>({name,encoded:pictures[index]})))
      return data.clarifications.send(lead,readText(p.text,'消息',32000,!!save),p,save)
    })
    const scopedReview=p.continueWith!==undefined || p.finishReply!==undefined || p.workspaceChecked!==undefined
    if(p.type==='review' && scopedReview) return data.transact(requestId,p,()=>{
      const lead=check(project,p)
      const row=orders.expecting(lead,readId(p.id,'任务编号'))
      if(p.verdict!=='accept' || !row.taskId || p.messageId!==row.messageId || p.taskVersion!==row.version) {
        return conflict('任务版本或执行轮次已更新。')
      }
      orders.checkContinuation(lead,row,p)
      // Adopting a reply is never an instruction to archive the member,
      // including on receipt replay.
      return store.brief.acceptInTransaction({requestId,coordinatorId:lead.owner,taskId:row.taskId,
        version:row.version,messageId:row.messageId,text:p.text,verdict:p.verdict})
    })
    const lead=check(project,p)
    // Existing review and CLI actions already own their transactions and
    // idempotence checks. Bind them to the selected run, never caller IDs.
    if(['archive','restore','resolve','review','state','revise'].includes(String(p.type))) {
      const row=orders.expecting(lead,readId(p.id,'任务编号'))
      const common={requestId,coordinatorId:lead.owner}
      if(p.type==='review' || p.type==='revise') {
        if(p.messageId!==row.messageId || p.taskVersion!==row.version || !row.taskId) return conflict('任务版本或执行轮次已更新。')
        const decision=store.brief.decide(p.type,{...common,taskId:row.taskId,version:row.version,messageId:row.messageId,
          text:p.text,verdict:p.verdict})
        if(p.type==='review' && p.verdict==='accept') orders.cleanup(lead,row.id)
        return decision
      }
      if(p.type==='resolve' && row.state==='unknown' && p.confirm===true) {
        return data.transact(requestId,p,()=>orders.resolve(lead,row.id))
      }
      if(!row.threadId || !row.messageId || p.messageId!==row.messageId) return conflict('请核对原始派发和成员。')
      if(row.job.mode==='desktop') {
        if(p.type==='resolve' && p.confirm===true) return data.transact(requestId,p,()=>orders.closeResident(row,true))
        return conflict('请在原客户端管理常驻成员。')
      }
      if(p.type==='archive' && !orders.canArchive(lead,row,p.confirm===true,p.allowReported===true)) {
        return conflict('先核对该次交付，再归档成员。')
      }
      if(p.type!=='state' && p.confirm!==true) return conflict('请确认对当前成员执行此操作。')
      const result=cli.request(String(p.type),{...common,threadId:row.threadId,messageId:row.messageId,state:p.state,reason:p.reason})
      if(p.type==='state' && p.state==='idle') orders.cleanup(lead,row.id)
      if(p.type==='archive') orders.fulfilled(row.id,'archive')
      return result
    }
    return data.transact(requestId,p,()=>{
      if(p.type==='confirmClarification' || p.type==='dismissClarification') return data.clarifications.decide(lead,p)
      if(p.type==='checkDelivery') return data.checkDelivery(lead,p)
      if(p.type==='confirmBasis') return orders.confirmBasis(lead,p)
      if(p.type==='resume') {
        const provider=available(lead)
        if(!provider) return conflict('请先重新连接并核对原账号。')
        provider.resume?.(lead.profileId)
        data.resume(lead.conversation)
        return {id:lead.conversation}
      }
      if(p.type==='approve' && Array.isArray(p.ids)) {
        return orders.approve(lead,p.ids.map(id=>readId(id,'派发建议')),p.confirm===true,p.researchBase)
      }
      const id=readId(p.id,'记录编号')
      if(p.type==='stop') {
        const task=active.get(project)
        if(task?.id===id) {
          queueMicrotask(()=>{if(active.get(project)===task) task.stop.abort()})
          return {id}
        }
        return data.withdraw(lead,id)
      }
      if(p.type==='retryTurn' || p.type==='reconcileTurn') {
        const row=data.current(id)
        if(!row || row.conversation!==lead.conversation || row.projectId!==project ||
          !['unknown','failed','cancelled'].includes(row.status) || p.confirm!==true) return conflict('请先检查已发任务，再主动重试。')
        if(row.origin==='reports') {
          if(p.type!=='retryTurn') return conflict('请使用重新汇总。')
          return data.retryReports(lead,row.id)
        }
        const imageModel=data.imageModel(row.id)
        if(p.type==='retryTurn' && imageModel && (imageModel!==lead.model || !selection(lead).imageInput)) {
          return conflict('这一轮附带图片。请使用发送时的图片模型重新提问。')
        }
        return data.retryUser(lead,row,p.type==='reconcileTurn')
      }
      if(p.type==='dismiss') return orders.decideProposal(lead,id,readId(p.orderId,'原任务编号'),'dismissed')
      if(p.type==='cancel') {
        const row=orders.expecting(lead,id)
        if(row.messageId && (row.messageId!==p.messageId || p.confirm!==true)) return conflict('请核对本次派发并确认停止。')
        const result=!row.messageId?orders.withdraw(lead,id):row.job.mode==='desktop'?orders.closeResident(row,false):
          cli.cancel({coordinatorId:lead.owner,messageId:row.messageId})
        orders.fulfilled(row.id,'cancel')
        return result
      }
      if(p.type==='priority') return orders.updatePriority(lead,id,Number(p.priority))
      if(p.type==='retry' && p.confirm===true) return orders.retry(lead,id,readText(p.text,'重试说明',4000),p.messageId,p.taskVersion,p.newMember===true)
      throw new WorkbenchError(400,'不支持的协调操作。')
    })
  }
  return {
    kick,
    readyToDispatch(lead:Lead) {
      if(!started || closed || data.work.paused(lead)) return false
      const provider=available(lead)
      return !!provider && !quotaHold(lead,provider)
    },
    start() {
      if(started || closed) return
      data.recover()
      started=true
      kick()
    },
    action(input:unknown,proof?:IdleProof) {
      if(!input || typeof input!=='object' || Array.isArray(input)) throw new WorkbenchError(400,'请检查请求。')
      const p=input as Input
      if(p.type==='refreshResources') {
        const lead=check(readId(p.projectId,'项目编号'),p)
        if(!started || closed || !lead.active || !lead.shareResources || !lead.probeCodex) return conflict('请先允许读取 Codex 目录和额度。')
        return data.resources.refresh(lead)!.then(()=>{
          if(closed || data.get(lead.projectId)?.version!==lead.version) return conflict('授权已变化。')
          notify()
          return {id:lead.projectId}
        })
      }
      if(p.type==='previewResearch') {
        const lead=check(readId(p.projectId,'项目编号'),p)
        const order=orders.expecting(lead,readId(p.id,'派发建议'))
        if(order.job.mode!=='research' || order.job.member || order.backgroundRevoked || order.state!=='suggested') {
          return conflict('请核对待启动的调研建议。')
        }
        return researchHead(store.location(lead.projectId)).then(id=>({id})).catch(()=>{
          throw new WorkbenchError(409,'只读调研需要 Git 项目根目录和已有提交。也可以先在项目背景中选择资料。')
        })
      }
      if(p.type==='previewBackground') return data.backgrounds.preview(p)
      const apply=(prepared?:Prepared)=>{
        const result=act(p,proof,prepared)
        if(p.type==='readSource') return result
        notify()
        kick()
        return result
      }
      // Resolve selected fingerprints before opening the SQLite transaction.
      // A retried request must return its original receipt, even after edits.
      if((p.type==='saveBackground' || p.type==='configure' && p.background!==undefined) &&
          !data.hasReceipt(readId(p.requestId,'请求编号'))) {
        if(p.type==='saveBackground'?p.confirm!==true:p.consent!==true) return conflict('请确认项目背景的发送范围。')
        if(p.type==='saveBackground') check(readId(p.projectId,'项目编号'),p)
        return data.backgrounds.prepare(p).then(apply)
      }
      return apply()
    },
    revision:()=>revision,
    view(project:string) {
      const view=data.view(project)
      if(!view) return
      const {lead,turns,...details}=view
      const task=active.get(project)
      const {provider,modelMissing,imageInput}=lead?selection(lead):{}
      const hold=lead && (data.pause(lead.conversation)??quotaHold(lead,provider))
      const queueChange=lead && (!provider || hold)?data.queueChange(lead):undefined
      return {lead:lead?{...lead,autoText:autoText(lead),connected:!!provider,modelMissing,imageInput:!!imageInput,hold,queueChange}:null,coordination:{...details,
        ...(lead?.active && lead.shareResources?{resources:data.resources.view(lead)}:{}),
        turns:turns.map(t=>t.id===task?.id?{...t,partial:task.partial,stopping:task.stop.signal.aborted}:t)}}
    },
    close() {
      if(closed) return
      closed=true
      data.resources.invalidate()
      for(const task of active.values()) {
        task.stop.abort()
        data.finish(task.id,{error:failure({},'delivery_unknown')})
      }
      active.clear()
    }
  }
}
