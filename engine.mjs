import {setCheckpoint,checkpointContext} from './handoff.mjs'
import {editNote,setBrief,taskContext} from './notes.mjs'
import { randomUUID, createHash } from 'node:crypto'

const check = (ok, why) => { if (!ok) throw Error(why) }
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const threadName = t => t.id ? '子会话 #'+t.id : '主会话'
const validText = text => typeof text === 'string' && text.trim().length > 0

// Each thread has one active turn. Persist admission before starting any adapter.
export function createEngine(state, persist, run, engines) {
  const threads = state.threads
  const find = id => threads.find(t => t.id === id)
  const active = new Map()
  state.notes ??= []
  state.receipts ??= []
  const byId = new Map(state.receipts.map(r=>[r.requestId,r]))
  const messages = new Map()

  // Project the local inbox from accepted work, never infer success from an
  // empty queue. Reports and delivery notices are not work for the recipient.
  function save() {
    const waiting=new Set(state.receipts.filter(r=>r.op==='ask'&&
      ['已排队','处理中','待回复'].includes(r.questionStatus)).map(r=>r.sourceId))
    for(const t of threads){
      t.outgoing=waiting.has(t.id)
      const last=t.messages.findLast(m=>m.kind==='input')
      if(t.busy||t.queue.length)t.status='working'
      else if(['failed','interrupted','cancelled'].includes(last?.status))t.status=last.status
      else if(waiting.has(t.id)||t.questions?.length)t.status='waiting'
      else if(last?.stale)t.status='review'
      else t.status=t.id&&last?.status==='completed'?'completed':'idle'
    }
    persist()
  }

  function record(t,from,text,extra={}) {
    const m={id:randomUUID(),kind:'system',status:'completed',from,text,at:Date.now(),...extra}
    t.messages.push(m)
    messages.set(m.id,m)
    return m
  }
  function newThread(title,engine) {
    check(engines.includes(engine),'执行器不可用')
    const id=threads.length
    const t={id,title:title.trim().slice(0,42)||'子会话 '+id,engine,messages:[],queue:[],busy:false}
    threads.push(t)
    return t
  }
  if(!threads.length) newThread('主会话','demo')
  for(const t of threads) {
    for(const m of t.messages){
      m.id??=randomUUID()
      m.kind??=m.from==='系统'?'system':m.link!=null?'report':m.from==='你'?'input':'reply'
      m.status??=m.waiting?'queued':'completed'
      messages.set(m.id,m)
    }
  }
  for(const t of threads){
    const interrupted=t.busy||t.queue.length||t.running||t.messages.some(m=>m.waiting&&m.kind==='input')
    if(interrupted){
      // v0.1 stored queue indices and a busy flag, without an active ID.
      const legacy=t.busy&&!t.running?t.messages.findLast(m=>m.kind==='input'&&!m.waiting):null
      for(const m of t.messages){
        if(m.kind!=='input'||(!m.waiting&&m.status!=='running'&&m!==legacy))continue
        Object.assign(m,{status:'interrupted',waiting:false})
        transition(m,'interrupted','服务中断，未重放')
      }
      rollback(t)
      record(t,'系统','上次执行中断。已保留记录，请按需重试。')
      t.busy=false
      delete t.running
      t.queue=[]
    }
  }
  save()

  // Never use editable display names as wire identities.
  function actor(m) {
    if(m.kind==='report')return '子会话 #'+m.link
    if(m.kind==='reply')return engines.includes(m.from)?m.from:'assistant'
    return m.from==='你'?'你':Number.isInteger(m.sourceId)?'会话 #'+m.sourceId:'其他会话'
  }

  // Previews and turns share one builder. Excluding history sets a persistent
  // lower bound, so a later turn cannot silently reintroduce the old window.
  function sharedContext(t,start=t.historyStart??0) {
    const checkpoint=checkpointContext(state,t)
    const task=taskContext(state,t)
    if(t.checkpoint&&!checkpoint)task.warnings.push('检查点已过期或来源失效，请复核')
    const visible=t.messages.slice(start)
    const original=t.id?visible.find(m=>m.kind==='input'&&m.status==='completed'&&!m.stale):null
    // Legacy reports may include truncated worker replies and raw exception text.
    const history=visible.filter(m=>m!==original&&!checkpoint?.sources.includes(m.id)&&!m.waiting&&!m.stale&&m.status==='completed'&&
      (m.kind==='input'||m.kind==='reply'||m.kind==='report'&&m.shareable===true))
    let budget=12000
    const recent=[]
    for(const m of history.slice(-24).reverse()){
      const text=m.text.slice(-Math.min(4000,budget))
      recent.unshift({from:actor(m),text})
      budget-=text.length
      if(!budget)break
    }
    return {role:t.id===0?'主会话':'子会话',id:t.id,project:state.title,
      memory:state.memory,version:state.version,
      task,checkpoint,briefVersion:t.briefVersion??0,
      threads:threads.slice(-40).map(x=>({id:x.id,title:threadName(x),busy:!!x.busy})),
      original:original&&!checkpoint?.sources.includes(original.id)?original.text.slice(0,3000):undefined,
      recent}
  }

  function context(t,job) {
    const input=messages.get(job.messageId)
    return {...sharedContext(t),question:input.ask?{id:input.id,fromId:input.sourceId}:undefined,
      answerTo:input.replyTo,asked:input.replyTo?messages.get(input.replyTo)?.text:undefined,
      from:actor(input),canRoute:job.depth<2,request:input.text}
  }

  function preview(t,engine,omitHistory=false){
    check(!t.busy&&!t.queue.length,'请先停止当前轮次')
    check(engines.includes(engine),'执行器不可用')
    const start=omitHistory?t.messages.length:t.historyStart??0
    const context=sharedContext(t,start)
    return {context,token:digest([t.id,t.engine,engine,omitHistory,start,context])}
  }

  function rollback(t){
    if(!t.pendingSwitch)return
    // Never forward work queued for a different provider after a failed handoff.
    Object.assign(t,t.pendingSwitch)
    delete t.pendingSwitch
    for(const job of t.queue)transition(job,'cancelled','交接中断，请选择执行器后重试')
    t.queue=[]
    record(t,'系统','交接未完成，已切回 '+t.engine+'，未自动重试。')
  }

  function transition(job,status,reason) {
    const r=byId.get(job.requestId)
    if(!r)return
    Object.assign(r,{status,reason})
    if(r.op==='ask'&&['failed','cancelled','interrupted'].includes(status)){
      if(r.questionStatus!=='已取消')markQuestion(messages.get(r.messageId),'未完成，请重新提问')
    }
    for(const id of [r.messageId,r.noticeId]){
      const m=messages.get(id)
      if(m)Object.assign(m,{status,reason,waiting:status==='queued'})
    }
  }

  // The question is the recipient's input. Only its recipient can release a reply.
  function markQuestion(q,status) {
    const r=byId.get(q.requestId), peer=find(r.targetId)
    r.questionStatus=status
    const notice=messages.get(r.noticeId)
    if(notice)notice.text='提问给 '+threadName(peer)+' · '+status
    peer.questions=(peer.questions||[]).filter(x=>x.id!==q.id)
    if(status==='待回复')peer.questions.push({id:q.id,fromId:r.sourceId,text:q.text})
  }

  function withdrawQuestions(t) {
    for(const r of state.receipts){
      if(r.op!=='ask'||r.sourceId!==t.id||!['已排队','处理中','待回复'].includes(r.questionStatus))continue
      const peer=find(r.targetId), q=messages.get(r.messageId)
      peer.queue=peer.queue.filter(j=>j.messageId!==q.id)
      if(peer.running?.messageId===q.id)active.get(peer.id)?.abort()
      transition(r,'cancelled','提问方已撤回')
      markQuestion(q,'已取消')
    }
  }

  function answer(t,replyTo,text,requestId) {
    const q=messages.get(replyTo)
    check(q?.ask&&byId.get(q.requestId).targetId===t.id,'问题不存在或答复者不匹配')
    return deliver(t,{op:'answer',to:q.sourceId,text,replyTo,depth:2,origin:q.id,requestId,
      blocked:!t.questions?.some(x=>x.id===replyTo)?'问题已处理或尚未开放答复':undefined})
  }

  function deliver(source,request) {
    const {op,text,to,title,depth=0,origin,requestId=randomUUID(),blocked,retryOf,replyTo}=request
    check(typeof requestId==='string' && /^[a-zA-Z0-9_-]{1,120}$/.test(requestId),'请求 ID 无效')
    const identity=[source.id,op,to,text,title,depth,origin,retryOf]
    if(replyTo)identity.push(replyTo)
    if(request.brief)identity.push(request.brief)
    const signature=digest(identity)
    const previous=byId.get(requestId)
    if(previous){
      check(previous.signature===signature,'同一请求 ID 不能用于不同内容')
      return previous
    }
    const creating=op==='new'
    const worker=creating&&origin&&source.engine==='demo'?'demo':state.worker
    let dest=creating?null:find(to)
    const r={requestId,signature,sourceId:source.id,origin:origin||requestId,
      targetId:creating?null:to,op,status:'queued',at:Date.now()}
    const limit=depth===1?6000:10000
    let reason=blocked
    if(!reason){
      if(!validText(text))reason='消息为空或格式错误'
      else if(text.length>limit)reason='消息超过 '+limit+' 字符，请缩短后重发'
      else if(creating&&!engines.includes(worker))reason='默认执行器不可用'
      else if(!creating&&!dest)reason='目标会话不存在'
      else if(state.development&&(creating?worker:dest.engine)!=='codex')reason='开发模式仅支持 Codex，请先切换目标会话'
      else if(op!=='send'&&op!=='retry'&&dest===source)reason='不能转发给自己'
      else if(op==='ask'&&(!source.id||!dest.id))reason='仅支持子会话之间提问'
      else if(dest?.checking)reason='目标正在验收，请稍后再试'
      else if(dest?.queue.length>=12)reason='目标排队已满，稍后重试'
    }
    const draft={}
    if(creating&&!reason&&request.brief){
      try{setBrief(state,draft,request.brief)}catch(error){reason=error.message}
    }
    state.receipts.push(r)
    byId.set(requestId,r)
    if(reason){
      Object.assign(r,{status:'rejected',reason})
      r.noticeId=record(source,'系统','未受理 · '+reason,{kind:'delivery',status:'rejected',requestId}).id
      save()
      return r
    }
    if(replyTo){
      r.replyTo=replyTo
      markQuestion(messages.get(replyTo),'已答复')
    }
    if(creating)dest=Object.assign(newThread(validText(title)?title:text,worker),draft)
    r.targetId=dest.id
    const from=op==='send'||(op==='retry'&&!replyTo)||(creating&&!origin)?'你':threadName(source)
    const m=record(dest,from,text,{kind:'input',requestId,retryOf,replyTo,ask:op==='ask',origin:r.origin,sourceId:source.id,
      status:'queued',waiting:true,depth})
    r.messageId=m.id
    if(dest!==source)r.noticeId=record(source,'系统','投递到 '+threadName(dest),{
      link:dest.id,targetMessageId:m.id,kind:'delivery',status:'queued',requestId}).id
    if(m.ask){
      r.taskId=origin||source.running?.messageId||source.messages.findLast(x=>x.kind==='input')?.id
      markQuestion(m,'已排队')
    }
    dest.queue.push({messageId:m.id,requestId,depth})
    save()
    void pump(dest)
    return r
  }

  function dispatch(t,job,out,stale,ctx) {
    if(!Array.isArray(out.actions))return
    for(const [i,a] of out.actions.entries()){
      const creating=a?.to==='new'
      let blocked
      if(stale)blocked='项目上下文已更新'
      else if(i>=(t.id?1:3)||job.depth>=2||(!t.id&&job.depth))blocked='达到路由上限'
      else if(creating?t.id!==0:!Number.isInteger(a?.to)||a.to<=0)blocked='无效的委派目标'
      else if(typeof a.text==='string'&&a.text.length>6000)blocked='委派超过 6000 字符'
      const brief=creating?{goal:a.goal,acceptance:a.acceptance,refs:a.refs}:undefined
      if(!blocked&&brief?.refs&&(!Array.isArray(brief.refs)||brief.refs.some(ref=>
        !ctx.task.notes.some(n=>n.id===ref?.id&&n.version===ref.version))))blocked='不可转交未授权的引用'
      deliver(t,{brief,op:creating?'new':a?.type==='ask'?'ask':'relay',to:a?.to,title:a?.title,text:a?.text,depth:a?.type==='ask'?2:job.depth+1,
        origin:job.messageId,requestId:'auto_'+job.messageId+'_'+i,blocked})
    }
  }

  async function pump(t) {
    if(t.busy||!t.queue.length)return
    const job=t.queue.shift(), ctl=new AbortController()
    t.busy=true
    t.running=job
    active.set(t.id,ctl)
    transition(job,'running')
    const input=messages.get(job.messageId)
    if(input.ask&&byId.get(input.requestId).questionStatus!=='已取消')markQuestion(input,'处理中')
    const ctx=context(t,job), engine=t.engine
    input.version=ctx.version
    input.briefVersion=ctx.briefVersion
    input.usedNotes=ctx.task.notes.map(({id,title,version})=>({id,title,version}))
    input.warnings=ctx.task.warnings
    save()
    try{
      // Keep the trusted routing metadata outside the model context.
      const out=await run(engine,ctx,ctl.signal,{sourceId:input.sourceId,depth:job.depth})
      ctl.signal.throwIfAborted()
      check(validText(out?.reply),'模型未返回正文')
      delete t.pendingSwitch
      const stale=ctx.version!==state.version||ctx.briefVersion!==(t.briefVersion??0)
      input.stale=stale
      transition(job,'completed')
      const result=record(t,engine,out.reply.slice(0,32000),{kind:'reply',replyTo:job.messageId,version:ctx.version,briefVersion:ctx.briefVersion,stale})
      if(input.ask){
        const q=byId.get(input.requestId)
        if(stale||q.questionStatus==='已取消')markQuestion(input,stale?'已过期，请重新提问':'已取消')
        else {
          markQuestion(input,'待回复')
          if(validText(out.answer)){
            const r=answer(t,input.id,out.answer,'answer_'+input.id)
            if(r.status==='rejected')record(find(input.sourceId),'系统','答复未送达 · '+r.reason+'，请在对方会话手动回复',{link:t.id,targetMessageId:input.id})
          }
        }
      }
      if(t.id){
        const summary=input.ask?'收到定向问题 · '+byId.get(input.requestId).questionStatus:
          input.replyTo?'已收到答复并续办':validText(out.summary)?out.summary.trim().slice(0,360):'已完成，打开原会话查看结果'
        record(threads[0],threadName(t),(stale?'〔旧版记忆〕':'')+summary,
          {kind:'report',stale,version:ctx.version,link:t.id,targetMessageId:result.id,shareable:true})
      }
      if(stale)record(t,'系统','执行期间规则或任务资料发生变化，请核对这条结果。')
      dispatch(t,job,out,stale,ctx)
    }catch(e){
      const note=ctl.signal.aborted?'已停止当前轮次':String(e.message).slice(0,420)
      transition(job,ctl.signal.aborted?'cancelled':'failed',note)
      rollback(t)
      record(t,'系统',note)
      if(t.id)record(threads[0],threadName(t),ctl.signal.aborted?'已停止':'执行失败，请在原会话查看',
        {kind:'report',link:t.id,targetMessageId:job.messageId,shareable:true})
    }finally{
      t.busy=false
      delete t.running
      active.delete(t.id)
      save()
      void pump(t)
    }
  }

  function act(data){
    const {op,id=0,text='',engine,to,version,requestId}=data
    const t=find(id)
    check(t,'会话不存在')
    if(op==='answer'){
      answer(t,data.replyTo,text,requestId)
      return id
    }
    if(op==='retry'){
      const m=t.messages.find(x=>x.id===data.messageId)
      check(m?.kind==='input'&&['failed','cancelled','interrupted'].includes(m.status),'无法重试该消息')
      if(m.replyTo){
        check(t.messages.indexOf(m)>=(t.historyStart??0),'旧答复已排除，请重新提问')
        deliver(find(m.sourceId),{op,to:id,text:m.text,replyTo:m.replyTo,requestId,retryOf:m.id,depth:2})
      }else if(m.ask)deliver(find(m.sourceId),{op:'ask',to:id,text:m.text,requestId,retryOf:m.id,depth:2})
      else {
        const source=m.depth===1&&m.sourceId===0?threads[0]:t
        deliver(source,{op,to:id,text:m.text,requestId,retryOf:m.id,depth:m.depth??2})
      }
      return id
    }
    if(['new','send','relay','ask'].includes(op)){
      const source=op==='new'?threads[0]:t
      const brief=op==='new'&&(data.goal||data.acceptance||data.refs?.length)
        ?{goal:data.goal,acceptance:data.acceptance,refs:data.refs}:undefined
      const r=deliver(source,{op,brief,text,to:op==='send'?id:to,requestId,depth:['ask','relay'].includes(op)?2:0})
      return op==='new'&&r.targetId!=null?r.targetId:id
    }
    check(typeof text==='string' && text.length<=10000,'单次最多 10000 字符')
    if(op==='preview')return preview(t,engine,data.omitHistory)
    if(op==='checkpoint'){
      check(version===state.version&&data.briefVersion===(t.briefVersion??0),'任务资料已更新，请重新打开')
      setCheckpoint(state,t,data)
    }else if(op==='note')editNote(state,data)
    else if(op==='brief'){
      check(data.briefVersion==null||data.briefVersion===(t.briefVersion??0),'资料已有更新，请重新打开')
      setBrief(state,t,data)
    }else if(op==='memory'||op==='settings'){
      const changed=text!==state.memory
      check(!changed||version===state.version,'记忆已有更新，请重新打开后编辑')
      if(op==='settings'){
        check(validText(data.title),'请输入项目名')
        check(engines.includes(engine),'执行器不可用')
        state.title=data.title.trim().slice(0,50)
        state.worker=engine
      }
      if(changed){
        state.memory=text
        state.version++
      }
    }else if(op==='title'){
      check(text.trim(),'请输入项目名')
      state.title=text.trim().slice(0,50)
    }else if(op==='engine'||op==='worker'){
      check(engines.includes(engine),'执行器不可用')
      if(op==='worker')state.worker=engine
      else {
        const expected=preview(t,engine,data.omitHistory)
        check(data.token===expected.token,'交接内容尚未确认或已变化，请重新预览')
        if(t.engine===engine)return id
        withdrawQuestions(t)
        t.pendingSwitch={engine:t.engine,historyStart:t.historyStart??0}
        if(data.omitHistory)t.historyStart=t.messages.length
        t.engine=engine
      }
    }else if(op==='stop'){
      withdrawQuestions(t)
      if(t.running)transition(t.running,'cancelled','用户已停止')
      for(const j of t.queue)transition(j,'cancelled','用户已取消')
      t.queue=[]
      active.get(id)?.abort()
    }else throw Error('未知操作')
    save()
    return id
  }
  return {act,state,receipt:id=>byId.get(id)}
}
