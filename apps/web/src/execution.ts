import {addUsage} from './run-usage.ts'
import {isAbsolute,join} from 'node:path'
import {createHash} from 'node:crypto'
import {open,realpath} from 'node:fs/promises'
import {constants} from 'node:fs'
import type {DatabaseSync} from 'node:sqlite'
import {checkResearch,prepareWorkspace,verifyWorkspace,type ResearchFiles,type TaskWorkspace,type WorkspaceOptions,type WorkspaceVerification} from './task-workspace.ts'
import {readId,WorkbenchError} from './workbench-store.ts'
import type {ClaudeRun} from '../../../packages/adapters/src/claude-cli.ts'

type Params=Record<string,unknown>
type Usage=Parameters<NonNullable<ClaudeRun['onUsage']>>[0]

export function installExecution(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS managed_leads (
      project_id TEXT PRIMARY KEY REFERENCES coordinators(project_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL UNIQUE, native_id TEXT UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS member_work (
      thread_id TEXT PRIMARY KEY REFERENCES cli_members(thread_id), options TEXT NOT NULL, workspace TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS run_evidence (
      message_id TEXT PRIMARY KEY REFERENCES deliveries(message_id), usage TEXT, verification TEXT
    ) STRICT;
  `)
}

export function executionOptions(p:Params):WorkspaceOptions|undefined {
  if(p.researchBase!==undefined && (p.execution!=='research' || typeof p.researchBase!=='string' ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(p.researchBase))) throw new WorkbenchError(400,'调研提交编号无效。')
  if(p.execution===undefined || p.execution==='review') {
    if (p.projectTest || p.acceptanceScript) throw new WorkbenchError(400,'只有开发任务支持验收脚本。')
    return
  }
  if(p.execution==='research') {
    if (p.projectTest!==undefined || p.acceptanceScript!==undefined) throw new WorkbenchError(400,'只读调研不允许运行测试或验收脚本。')
    return {research:true,...(p.researchBase?{researchBase:p.researchBase}:{})}
  }
  if (p.execution!=='workspace' || (p.projectTest!==undefined && p.projectTest!=='node' && p.projectTest!=='npm') ||
     (p.acceptanceScript!==undefined && (typeof p.acceptanceScript!=='string'||!isAbsolute(p.acceptanceScript)))) {
    throw new WorkbenchError(400,'请检查工作目录任务的验收设置。')
  }
  return {projectTest:p.projectTest,acceptanceScript:p.acceptanceScript}
}

export function execution(db:DatabaseSync,home:string) {
  const work=db.prepare('SELECT options,workspace FROM member_work WHERE thread_id=?')
  const evidence=db.prepare('SELECT usage,verification FROM run_evidence WHERE message_id=?')
  const save=db.prepare(`INSERT INTO run_evidence VALUES (?,?,?) ON CONFLICT(message_id) DO UPDATE SET
    usage=coalesce(excluded.usage,usage), verification=coalesce(excluded.verification,verification)`)
  const last=db.prepare(`SELECT m.id,d.delivery FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE m.thread_id=?
    AND d.delivery NOT IN ('scheduled','withdrawn') ORDER BY coalesce(d.dispatched_at,m.created_at) DESC,m.rowid DESC LIMIT 1`)
  const lastAssignment=db.prepare(`SELECT m.id,d.delivery FROM messages m JOIN deliveries d ON d.message_id=m.id
    JOIN coordinator_requests c ON c.message_id=m.id WHERE m.thread_id=? ORDER BY m.rowid DESC LIMIT 1`)
  function report(id:string) {
    const row=evidence.get(id)
    return {usage:row?.usage?JSON.parse(String(row.usage)) as Usage:undefined,
      workspace:row?.verification?JSON.parse(String(row.verification)) as Omit<WorkspaceVerification,'diff'>:undefined}
  }
  function kind(thread:string) {
    const row=work.get(thread)
    if(!row) return 'review'
    return JSON.parse(String(row.options)).research===true?'research':'workspace'
  }
  async function research(ws:TaskWorkspace,text?:string,capture?:(files:ResearchFiles)=>void) {
    return checkResearch(ws,text,capture).catch(()=>{
      throw new WorkbenchError(409,'只读调研副本无法核实，已停止本次任务。请重新创建调研成员。')
    })
  }
  return {
    kind,
    create(thread:string,options:WorkspaceOptions) {
      db.prepare('INSERT INTO member_work(thread_id,options) VALUES (?,?)').run(thread,JSON.stringify(options))
    },
    isWorkspace:(thread:string)=>!!work.get(thread),
    async prepare(thread:string,path:string,signal:AbortSignal,capture?:(files:ResearchFiles)=>void) {
      const row=work.get(thread)
      if (!row) return
      if(row.workspace) {
        const ws=JSON.parse(String(row.workspace)) as TaskWorkspace
        const expected=join(await realpath(home),'task-workspaces',createHash('sha256').update(thread).digest('hex'),'work')
        if(ws.research!==JSON.parse(String(row.options)).research || ws.root!==await realpath(path) || ws.path!==expected || await realpath(ws.path)!==expected) {
          throw new WorkbenchError(409,'原任务目录已变化，请核对后继续。')
        }
        if(ws.research) await research(ws,undefined,capture)
        signal.throwIfAborted()
        return ws
      }
      const ws=await prepareWorkspace(home,path,thread,JSON.parse(String(row.options))).catch(err=>{
        const reason=err instanceof Error && /^[一-鿿]/u.test(err.message)?err.message:'准备工作目录失败，请检查仓库和本地依赖。'
        throw new WorkbenchError(409,reason)
      })
      if(ws.research) await research(ws,undefined,capture)
      signal.throwIfAborted()
      db.prepare('UPDATE member_work SET workspace=? WHERE thread_id=?').run(JSON.stringify(ws),thread)
      return ws
    },
    saveUsage(messageId:string,u:Usage) {
      const safe:Usage={}
      if(typeof u.model==='string' && /^[a-zA-Z0-9._:/+-]{1,128}$/.test(u.model)) safe.model=u.model
      for(const key of ['input','output','cached','reasoning'] as const) {
        if(Number.isSafeInteger(u[key]) && u[key]!>=0) safe[key]=u[key]
      }
      if(Object.keys(safe).length) save.run(messageId,JSON.stringify(addUsage(report(messageId).usage,safe)),null)
    },
    async verifyResearch(messageId:string,ws:TaskWorkspace,answer:string,signal:AbortSignal) {
      const citations=await research(ws,answer)
      signal.throwIfAborted()
      const record:Omit<WorkspaceVerification,'diff'>={base:ws.base,paths:[],patchPath:'',digest:'',status:'unverified',
        passed:false,citations,reason:'引用只核对文件、行号和原文，结论仍需审查。'}
      save.run(messageId,null,JSON.stringify(record))
    },
    async verify(messageId:string,ws:TaskWorkspace,signal:AbortSignal) {
      // A packaging conflict is a known outcome. Preserve the worker's
      // answer and explain the blocked delivery instead of marking it lost.
      const {diff,...record}=await verifyWorkspace(ws).catch((error):WorkspaceVerification=>{
        const reason=error instanceof Error && /^[一-鿿]/u.test(error.message)?error.message:'无法核对任务副本，未生成可用补丁。'
        return {base:ws.base,diff:'',paths:[],patchPath:'',digest:'',status:'failed',passed:false,reason}
      })
      signal.throwIfAborted()
      save.run(messageId,null,JSON.stringify(record))
      return record
    },
    summary(thread:string) {
      const latest=last.get(thread)
      const {usage}=report(String(latest?.id))
      const execution=kind(thread)
      const write=execution!=='review'
      const assignment=execution==='research'?last.get(thread):write?lastAssignment.get(thread):undefined
      const messageId=String(assignment?.id)
      const {workspace}=report(messageId)
      // Only expose the pinned baseline and verdicts. Console output, test
      // parameters and the private paths of the copies stay in local evidence.
      const check=workspace?.project
      const project=check?{baseline:{status:check.baseline.status},candidate:{status:check.candidate.status}}:undefined
      return {execution,usage,workspace:write?(workspace?
        {paths:workspace.paths,status:workspace.status,reason:workspace.reason,messageId,base:workspace.base,project,...(execution==='research'?{citations:workspace.citations}:{})}:
          {paths:[],status:assignment?.delivery==='running'?'pending':'unverified'}):undefined}
    },
    async patch(message:string) {
      const id=readId(message,'派发')
      const row=db.prepare(`SELECT 1 FROM messages m JOIN coordinator_requests r ON r.message_id=m.id
        JOIN coordinators c ON c.project_id=m.project_id AND c.session_id=r.coordinator_id
        JOIN deliveries d ON d.message_id=m.id AND d.delivery='answered'
        JOIN child_bindings b ON b.thread_id=m.thread_id AND b.session_id=d.session_id
        WHERE m.id=? AND NOT EXISTS (SELECT 1 FROM coordinators extra WHERE extra.session_id=c.session_id AND extra.project_id<>c.project_id)`).get(id)
      const record=row && report(id).workspace
      if(!record?.paths.length) throw new WorkbenchError(404,'这项交付没有可下载的变更。')
      const file=await open(record.patchPath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      try {
        const stat=await file.stat()
        if(!stat.isFile() || stat.size>64*1024*1024) throw new WorkbenchError(409,'变更文件无效。')
        const bytes=await file.readFile()
        if(createHash('sha256').update(record.base+'\0').update(bytes).digest('hex')!==record.digest) {
          throw new WorkbenchError(409,'变更文件已被修改。')
        }
        return bytes
      } finally { await file.close() }
    },
    read(p:Params) {
      const id=readId(p.messageId,'派发')
      const row=db.prepare(`SELECT m.thread_id FROM messages m JOIN coordinator_requests r ON m.id=r.message_id
        JOIN coordinators c ON c.project_id=m.project_id AND c.session_id=r.coordinator_id WHERE m.id=? AND r.coordinator_id=?`)
        .get(id,readId(p.coordinatorId,'Coordinator'))
      if(!row) throw new WorkbenchError(403,'无权查看这项交付。')
      return report(id)
    },
  }
}
