// One independent FIFO per conversation. The project owns all durable state.
export function createEngine(state, save, run, engines) {
  const threads = state.threads
  const find = id => threads.find(t => t.id === id)
  const active = new Map()
  const check = (ok, why) => { if (!ok) throw Error(why) }
  const record = (t, from, text, extra={}) =>
    t.messages.push({from,text,at:Date.now(),...extra})
  const newThread = (title,engine) => {
    check(engines.includes(engine),'执行器不可用')
    const t={id:threads.length,title:title.trim().slice(0,42)||'子会话 '+threads.length,engine,messages:[],queue:[]}
    threads.push(t)
    return t
  }
  if(!threads.length) newThread('主会话','demo')
  for(const t of threads) {
    if(t.busy || t.queue.length){
      record(t,'系统','上次执行中断。历史已保留，未完成的请求请重新发送。')
      t.busy=false
      t.queue=[]
    }
  }
  save()
  function context(t,job) {
    const history=t.messages.filter((m,i)=>i!==job.index && !m.waiting && m.from!=='系统')
    // Bound history by characters; keep the initial task and project memory separately.
    let budget=12000
    const recent=[]
    for(const m of history.slice(-24).reverse()){
      const text=m.text.slice(-Math.min(4000,budget))
      recent.unshift({from:m.from,text})
      budget-=text.length
      if(!budget) break
    }
    return {role:t.id===0?'主会话':'子会话',id:t.id,project:state.title,
      memory:state.memory,version:state.version,
      threads:threads.slice(-40).map(x=>({id:x.id,title:x.title,busy:!!x.busy})),
      original:t.id?t.messages[0]?.text.slice(0,3000):undefined,
      recent,from:t.messages[job.index].from,canRoute:job.depth<2,request:t.messages[job.index].text}
  }
  function enqueue(t,from,text,depth=0){
    check(t.queue.length<12,'本线程队列已满')
    record(t,from,text,{waiting:true})
    t.queue.push({index:t.messages.length-1,depth})
    save()
    void pump(t)
  }
  async function pump(t){
    if(t.busy||!t.queue.length)return
    const job=t.queue.shift(), ctl=new AbortController()
    t.busy=true
    active.set(t.id,ctl)
    t.messages[job.index].waiting=false
    const ctx=context(t,job), engine=t.engine
    save()
    try{
      const out=await run(engine,ctx,ctl.signal)
      ctl.signal.throwIfAborted()
      check(typeof out?.reply==='string' && out.reply.trim(),'模型未返回正文')
      const stale=ctx.version!==state.version
      record(t,engine,out.reply.slice(0,32000),{version:ctx.version,stale})
      if(t.id!==0) record(threads[0],t.title,(stale?'〔旧版记忆〕':'')+
        String(out.summary||out.reply).slice(0,360),{link:t.id})
      if(stale) record(t,'系统','执行期间项目记忆发生变化，请核对这条结果。')
      // Only the coordinator can fan out. A delegated child can send one peer message, with no further hops.
      if(!stale && (job.depth===0||job.depth===1&&t.id>0) && Array.isArray(out.actions)){
        for(const a of out.actions.slice(0, t.id?1:3)){
          if(typeof a?.text!=='string'||!a.text.trim())continue
          let dest
          if(a.to==='new'&&t.id===0)dest=newThread(String(a.title||a.text).slice(0,30),state.worker)
          else if(Number.isInteger(a.to)&&a.to>0&&a.to!==t.id)dest=find(a.to)
          if(!dest||dest.queue.length>=12)continue
          record(t,'系统','已发送给 '+dest.title,{link:dest.id})
          enqueue(dest,t.title,a.text.slice(0,6000),job.depth+1)
        }
      }
    } catch(e) {
      const note=ctl.signal.aborted?'已停止当前轮次':String(e.message).slice(0,420)
      record(t,'系统',note)
      if(t.id)record(threads[0],t.title,note,{link:t.id})
    } finally {
      t.busy=false
      active.delete(t.id)
      save()
      void pump(t)
    }
  }
  function act({op,id=0,text='',engine,to,version}){
    const t=find(id)
    check(t,'会话不存在')
    check(typeof text==='string' && text.length<=10000,'单次最多 10000 字符')
    if(op==='memory'){
      check(version===state.version,'记忆已有更新，请重新打开后编辑')
      state.memory=text
      state.version++
    } else if(op==='title'){
      check(text.trim(),'请输入项目名')
      state.title=text.trim().slice(0,50)
    } else if(op==='engine'||op==='worker'){
      check(engines.includes(engine),'执行器不可用')
      if(op==='worker')state.worker=engine
      else {
        check(!t.busy,'请先停止当前轮次')
        t.engine=engine
      }
    } else if(op==='stop'){
      for(const j of t.queue)t.messages[j.index].waiting=false
      t.queue=[]
      active.get(id)?.abort()
    } else {
      check(text.trim(),'请输入内容')
      if(op==='new'){
        const child=newThread(text,state.worker)
        record(threads[0],'系统','已创建 '+child.title,{link:child.id})
        enqueue(child,'你',text)
        return child.id
      }
      if(op==='relay'){
        const d=find(to)
        check(d&&d!==t,'请选择其他会话')
        enqueue(d,'转自 '+t.title,text,2)
        record(t,'系统','已转发给 '+d.title,{link:d.id})
      } else {
        check(op==='send','未知操作')
        enqueue(t,'你',text)
      }
    }
    save()
    return id
  }
  return {act,state}
}
