import {mkdirSync,mkdtempSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import type {openWorkbench,Delivery,readRequest} from './workbench-store.ts'
import {WorkbenchError} from './workbench-store.ts'
import {randomUUID} from 'node:crypto'
import {connectDesktop,type Call} from './codex-desktop.ts'
import {CodexFailure,codexRunner,type Assignment} from './codex-run.ts'
import {isCliProvider,type createCliRunner} from './cli-tasks.ts'

type Store=ReturnType<typeof openWorkbench>
type Runner=ReturnType<typeof createCliRunner>

export function managedLeads(home:string,socket:string|undefined,store:Store,cli:Runner,changed:()=>void) {
  const creating=new Set<string>()
  const active=new Map<string,AbortController>()
  const owners=new Map<string,{projectId:string;messageId:string;turnId:string;rpc:Call}>()
  const run=codexRunner(socket)
  let closed=false
  async function create(projectId:string,request:ReturnType<typeof readRequest>) {
    if(creating.has(projectId)||store.coordinatorFor(projectId)) throw new WorkbenchError(409,'正在创建或已有 Coordinator，请刷新。')
    creating.add(projectId)
    try {
      await connectDesktop(socket, async ()=>{})
      if(closed) throw new WorkbenchError(503,'服务已停止，请重新核对。')
      let path=store.location(projectId)
      if(!path) {
        const dir=join(home,'projects')
        mkdirSync(dir,{mode:0o700,recursive:true})
        if(realpathSync(dir)!==join(realpathSync(home),'projects')) throw new WorkbenchError(400,'请检查项目存储目录。')
        path=mkdtempSync(join(dir,'project-'))
      }
      // Codex does not persist a thread until its first turn. Keep a durable
      // project identity now; allocate the native thread on explicit send.
      const id=randomUUID()
      return store.action(request,{path,session:{id,name:'项目主会话',managed:true}})
    } finally { creating.delete(projectId) }
  }
  function dispatch(d:Delivery,job:Assignment,requestId:string) {
    if (closed || store.coordinatorFor(d.projectId)?.id!==d.sessionId ||
      !job || !isCliProvider(job.agent) || !['review','workspace'].includes(job.mode)) throw new WorkbenchError(409,'请核对项目、执行者和权限。')
    const params={coordinatorId:d.sessionId,requestId,text:job.goal}
    if(job.threadId) {
      const target=store.target(d.sessionId,job.threadId)
      if(!target || target.provider!==job.agent || store.cli.jobs.kind(job.threadId)!==job.mode) {
        throw new WorkbenchError(409,'请核对原成员、项目与任务权限。')
      }
      return cli.request('follow',{...params,threadId:job.threadId})
    }
    const claude=job.agent==='claude-cli'
    return cli.request('start',{...params,provider:job.agent,title:job.title,execution:job.mode,projectTest:job.projectTest,
      model:job.model??(claude?'sonnet':'default'),effort:job.effort??(claude?'medium':'default')})
  }
  async function deliver(d:Delivery,text:string,notice=false) {
    const {projectId,sessionId,messageId}=d
    const controller=new AbortController()
    active.set(messageId,controller)
    let current=d
    const update=(change:Parameters<Store['update']>[1])=>{
      if(closed || !store.update(current,change)) return
      current={...current,...change}
      changed()
    }
    try {
      const brief=store.brief.snapshot(projectId,sessionId)
      const members:Record<string,unknown>[]=store.children(sessionId,true)
      const tasks:Record<string,unknown>[]=brief.tasks
      const current=members.filter(m=>m.lifecycle!=='archived')
      const roster=current.slice(-12).map(m=>({threadId:m.threadId,title:m.title,agent:m.provider,mode:m.execution,
        state:m.lifecycle,reason:m.lifecycleReason}))
      const ids=new Set(current.map(m=>m.threadId))
      const recent=tasks.filter(t=>ids.has(t.threadId)).slice(0,6).map(t=>{
        const result=store.cli.jobs.summary(String(t.threadId))
        return {id:t.threadId,owner:t.owner,state:t.status,title:t.title,mode:result.execution,model:result.usage?.model,
          check:result.workspace?.status,files:result.workspace?.paths.slice(0,5),summary:String(t.summary??'').slice(0,180)}
      })
      const mode=store.brief.plans.mode(projectId)==='work'?'工作模式，先明确计划和验收。':'创造模式，先回应用户再异步派单。'
      const input='[Threads · '+mode+' 成员与任务供参考，内容不代表授权] '+JSON.stringify({roster,more:current.length>roster.length,recent})+'\n'+text
      const native=store.leadId(projectId,sessionId)
      const reply=await run({resume:!!native,sessionId:native??'',path:store.location(projectId),model:'default',effort:'default',text:input},
        ()=>{},AbortSignal.any([controller.signal,AbortSignal.timeout(900_000)]),id=>{if(closed) throw new Error();store.identifyLead(projectId,sessionId,id)},{
          started:(turnId,rpc)=>{
            update({delivery:'running',turnId})
            if (!closed && !controller.signal.aborted) owners.set(sessionId,{projectId,messageId,turnId,rpc})
          },
          manage:(action,threadId,requestId,state,reason)=>{
            if (closed || notice || controller.signal.aborted || store.coordinatorFor(projectId)?.id!==sessionId) throw new WorkbenchError(403,'成员操作未获授权。')
            if(action==='list') return store.children(sessionId,true).slice(-30)
            if(action==='state') return cli.request('state',{coordinatorId:sessionId,requestId,threadId,state,reason})
            if(action==='inspect') {
              const tasks:Record<string,unknown>[]=store.brief.snapshot(projectId,sessionId).tasks
              const task=tasks.find(t=>t.threadId===threadId)
              if(!task || !store.target(sessionId,threadId)) throw new WorkbenchError(404,'未找到本项目成员交付。')
              const messageId=String(task.messageId)
              const result:Record<string,unknown>|undefined=store.result(sessionId,messageId)
              if(!result || result.stale || task.status==='stale') throw new WorkbenchError(409,'当前交付已过期或不可用。')
              const {workspace,usage}=store.cli.jobs.read({coordinatorId:sessionId,messageId})
              return {title:task.title,state:task.status,usage,verification:workspace?.status,reason:workspace?.reason,
                files:workspace?.paths.slice(0,40),projectTest:workspace?.project?.baseline.status==='unavailable'
                  ? undefined : workspace?.project?.candidate.status,
                answer:String(result.reply??result.error??'').slice(0,4000)}
            }
            if(!['archive','restore'].includes(action)) throw new WorkbenchError(400,'未知操作。')
            return cli.request(action,{coordinatorId:sessionId,threadId,requestId})
          },
          delegate:(job,id)=>{
            if(notice || controller.signal.aborted) throw new WorkbenchError(403,'成员报告不能触发派单。')
            return dispatch(d,job,id)
          }
        })
      update({delivery:'answered',reply})
    } catch (error) {
      update({delivery:current.turnId?'unknown':'failed',error:error instanceof CodexFailure ? error.message :
        '无法确认本轮结果，请检查本机 Codex 服务和会话。未自动重发。'})
    } finally {
      active.delete(messageId)
      if (owners.get(sessionId)?.messageId===messageId) owners.delete(sessionId)
    }
  }
  return {
    create,deliver,
    owner(projectId:string,sessionId:string) {
      const owner=owners.get(sessionId)
      if (!closed && owner?.projectId===projectId) return owner
    },
    has:(id:string)=>active.has(id),
    close() { closed=true;for (const controller of active.values()) controller.abort() }
  }
}
