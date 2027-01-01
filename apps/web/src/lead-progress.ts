export type PublicOrder={
  id:string;key:string;turnId:string;revision:number;guideVersion:number;checkedGuide:number
  status:string;stale:number|boolean|null;basisChanged?:boolean;reported?:boolean
  job:{title:string;after:readonly string[]};messageId:string|null;delivery:string|null;verdict:string|null
}

type Stage='accepted'|'reported'|'active'|'attention'|'waiting'|'closed'
type Hint={key:string;action:string;priority:number}
type Assessment={stage:Stage;invalid:boolean;hint?:Hint;blockedBy?:string}

const closed=new Set(['cancelled','withdrawn'])
const active=new Set(['queued','scheduled','native-queued','starting','sending','sent','held','running','cancelling'])
const hint=(key:string,action:string,priority:number):Hint=>({key,action,priority})

function receipt(row:PublicOrder,guideVersion:number):Assessment {
  const {key,status,delivery,verdict}=row
  if(closed.has(status) || (delivery && closed.has(delivery))) return {stage:'closed',invalid:true}
  if(status==='unknown' || delivery==='unknown') {
    return {stage:'attention',invalid:true,hint:hint(key,'核对原执行结果',0)}
  }
  if(row.stale || status==='stale' || row.checkedGuide!==guideVersion || row.guideVersion>row.checkedGuide) {
    return {stage:'attention',invalid:true,hint:hint(key,'核对当前要求与本次派发',0)}
  }
  if(row.basisChanged) return {stage:'attention',invalid:true,hint:hint(key,'复核前置交付及本次结果',0)}
  if(status==='failed' || status==='returned' || delivery==='failed' || verdict==='returned') {
    return {stage:'attention',invalid:true,hint:hint(key,'核对失败或退回原因',1)}
  }
  if(status==='accepted' && verdict==='accepted' && delivery==='answered' && row.messageId) {
    return {stage:'accepted',invalid:false}
  }
  if(row.reported && status==='review' && delivery==='answered' && row.messageId && verdict===null)
    return {stage:'reported',invalid:false}
  if(status==='review' || delivery==='answered') return {stage:'attention',invalid:false,hint:hint(key,'核对并验收交付',2)}
  if(status==='waiting_user') return {stage:'attention',invalid:false,hint:hint(key,'在成员会话回复问题',1)}
  if(status==='suggested') return {stage:'attention',invalid:false,hint:hint(key,'确认是否启动派发',3)}
  if(active.has(status)) return {stage:'active',invalid:false,hint:hint(key,'等待执行或队列更新',4)}
  if(status==='waiting') return {stage:'waiting',invalid:false,hint:hint(key,'等待派发',4)}
  return {stage:'attention',invalid:true,hint:hint(key,'核对派发与验收记录',0)}
}

function dependency(row:PublicOrder,own:Assessment,results:Map<string,Assessment>):Assessment {
  if(own.stage==='closed') return own
  let blocker:{key:string;state:Assessment}|undefined
  for(const key of row.job.after) {
    const state=results.get(key)
    if(!state) {
      return {stage:'attention',invalid:true,blockedBy:key,hint:hint(row.key,'核对缺失的前置任务',0)}
    }
    if(state.stage!=='accepted' && (!blocker || state.invalid && !blocker.state.invalid)) blocker={key,state}
  }
  if(!blocker) return own
  const {key,state}=blocker
  const blockedBy=state.blockedBy??key
  if(state.stage==='closed') {
    return {stage:'attention',invalid:true,blockedBy,hint:hint(row.key,'核对已关闭的前置任务',0)}
  }
  const started=!!(row.messageId && row.delivery && row.delivery!=='scheduled')
  const invalid=own.invalid || state.invalid || started
  const next=own.invalid && own.hint && (!state.hint || own.hint.priority<state.hint.priority)?own.hint:state.hint
  return {stage:invalid?'attention':'waiting',invalid,blockedBy,hint:next}
}

function markCycles(orders:Map<string,PublicOrder>,results:Map<string,Assessment>) {
  // Every unresolved vertex has an unresolved prerequisite. Follow one such
  // edge to find a cycle, then point descendants at that cycle's first member.
  const edges=new Map<string,string>()
  for(const [key,row] of orders) if(!results.has(key)) {
    edges.set(key,row.job.after.find(dep=>orders.has(dep) && !results.has(dep))!)
  }
  const roots=new Map<string,string>()
  for(const key of edges.keys()) {
    if(roots.has(key)) continue
    let current=key
    const path=new Set<string>()
    while(!path.has(current) && !roots.has(current)) {
      path.add(current)
      current=edges.get(current)!
    }
    const root=roots.get(current)??current
    for(const item of path) roots.set(item,root)
  }
  for(const [key,root] of roots) {
    results.set(key,{stage:'attention',invalid:true,blockedBy:key===root?edges.get(key):root,
      hint:hint(root,'核对循环依赖',0)})
  }
}

export function workProgress(rows:readonly PublicOrder[],guideVersion:number) {
  const newest=new Map<string,PublicOrder>()
  for(const row of rows) {
    const prior=newest.get(row.key)
    if(!prior || row.revision>prior.revision) newest.set(row.key,row)
  }

  const remaining=new Map<string,number>()
  const dependents=new Map<string,string[]>()
  const ready:string[]=[]
  const base=new Map<string,Assessment>()
  for(const [key,row] of newest) {
    const own=receipt(row,guideVersion)
    base.set(key,own)
    let count=0
    if(own.stage!=='closed') for(const dep of new Set(row.job.after)) if(newest.has(dep)) {
      const list=dependents.get(dep)??[]
      list.push(key)
      dependents.set(dep,list)
      count++
    }
    remaining.set(key,count)
    if(!count) ready.push(key)
  }

  const results=new Map<string,Assessment>()
  for(let i=0;i<ready.length;i++) {
    const key=ready[i]
    results.set(key,dependency(newest.get(key)!,base.get(key)!,results))
    for(const dependent of dependents.get(key)??[]) {
      const count=remaining.get(dependent)!-1
      remaining.set(dependent,count)
      if(!count) ready.push(dependent)
    }
  }
  markCycles(newest,results)

  const counts:Record<Stage,number>={accepted:0,reported:0,active:0,attention:0,waiting:0,closed:0}
  let next:Hint|undefined
  const steps=[...newest.values()].map(({id,key,turnId,status,job})=>{
    const state=results.get(key)!
    counts[state.stage]++
    if(state.hint && (!next || state.hint.priority<next.priority)) next=state.hint
    const {stage,blockedBy}=state
    return {id,key,turnId,status,stage,after:[...job.after],...(blockedBy===undefined?{}:{blockedBy})}
  })
  return {total:steps.length,...counts,steps,...(next?{next:{key:next.key,action:next.action}}:{})}
}
