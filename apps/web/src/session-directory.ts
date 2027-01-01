import {realpathSync, statSync} from 'node:fs'
import {isAbsolute} from 'node:path'
import type {DatabaseSync} from 'node:sqlite'
import type {ExternalSession} from '../../../packages/protocol/src/antigravity.ts'
import type {ChildProvider} from './workbench-store.ts'
import {WorkbenchError} from './workbench-store.ts'

// Store only decisions about a native project and the destination of a binding.
// The directory itself is a short-lived view of the local clients.
export function installSessionDirectory(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS antigravity_directories (
      native_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      folder TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS antigravity_destinations (
      thread_id TEXT PRIMARY KEY REFERENCES child_bindings(thread_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, native_id TEXT NOT NULL, folder TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS forget_antigravity_destination
      AFTER UPDATE OF session_id,provider ON child_bindings
      WHEN OLD.session_id<>NEW.session_id OR OLD.provider<>NEW.provider BEGIN
        DELETE FROM antigravity_destinations WHERE thread_id=NEW.thread_id;
      END;
  `)
}

type Project={id:string;path:string;environment:string;name:string}
type Binding={id:string;name:string;projectId:string;threadId?:string;nativeProjectId?:string;
  role:'member'|'archived'|'coordinator'|'retained'}
type Scope={projectId:string;folder:string;nativeProjectId:string}
export type Candidate={id:string;name:string;status:string;cwd?:string;nativeProjectId?:string;blocked?:boolean}
export type DirectoryResult={
  id:string;name:string;provider:ChildProvider;status:string;cwd?:string;environment?:string;current:boolean;
  projectId?:string;projectName?:string;nativeProjectId?:string;threadId?:string;online:boolean;
  role:Binding['role']|'available'|'unavailable'|'unconfirmed'|'other'
}

function folder(path?:string) {
  if (!path || !isAbsolute(path)) return
  try {
    const actual=realpathSync.native(path)
    if (statSync(actual).isDirectory()) return actual
  } catch { /* A closed mount must not match a stale local path. */ }
}

function conflict():never {
  throw new WorkbenchError(409,'会话与项目目录不符或尚未确认，请在邀请中核对原会话。')
}

export function sessionDirectory(db:DatabaseSync,environment:string) {
  const projects=db.prepare('SELECT id,name,path,environment FROM projects')
  const find=db.prepare('SELECT id,name,path,environment FROM projects WHERE id=?')
  const children=db.prepare(`SELECT b.session_id AS id,b.session_name AS name,t.project_id AS projectId,
    t.id AS threadId,d.native_id AS nativeProjectId,
    CASE t.status WHEN 'done' THEN 'archived' ELSE 'member' END AS role
    FROM child_bindings b JOIN threads t ON t.id=b.thread_id
    LEFT JOIN antigravity_destinations d ON d.thread_id=t.id WHERE b.provider=?`)
  const hosts=db.prepare(`SELECT c.session_id AS id,c.name,c.project_id AS projectId,k.thread_id AS threadId,
    CASE WHEN k.role='member' THEN 'retained' ELSE 'coordinator' END AS role
    FROM coordinators c LEFT JOIN lead_control k ON k.project_id=c.project_id
    LEFT JOIN managed_leads m ON m.project_id=c.project_id
    LEFT JOIN lead_settings s ON s.project_id=c.project_id
    WHERE m.project_id IS NULL AND coalesce(s.local,0)=0`)
  const mapped=db.prepare(`SELECT project_id AS projectId,native_id AS nativeProjectId,folder
    FROM antigravity_directories WHERE native_id=?`)
  const bound=db.prepare(`SELECT t.project_id AS projectId,d.native_id AS nativeProjectId,d.folder
    FROM child_bindings b JOIN threads t ON t.id=b.thread_id LEFT JOIN antigravity_destinations d
    ON d.thread_id=b.thread_id AND d.session_id=b.session_id
    WHERE b.provider='antigravity' AND b.session_id=?`)
  const ids=db.prepare('SELECT native_id AS id FROM antigravity_directories WHERE project_id=? AND folder=?')
  const owner=(native?:string)=>native ? mapped.get(native) as Scope|undefined : undefined
  const original=(id:string)=>bound.get(id) as Scope|undefined
  const project=(id:string)=>{
    const value=find.get(id) as Project|undefined
    if (!value) throw new WorkbenchError(404,'找不到此项目。')
    return value
  }
  function check(projectId:string,s:ExternalSession,expected?:string,existing=false) {
    const path=folder(project(projectId).path)
    const registered=original(s.id)
    const scope=owner(s.projectId)
    if (!path || expected && s.projectId!==expected ||
        registered && (registered.projectId!==projectId || registered.nativeProjectId &&
          (registered.nativeProjectId!==s.projectId || registered.folder!==path)) ||
        s.cwd && folder(s.cwd)!==path || scope && (scope.projectId!==projectId || scope.folder!==path)) conflict()
    // Old, explicitly bound IDs remain usable on their original connection.
    // They cannot grant permission to invite another member of that project.
    if (existing && registered) return
    if (!s.projectId || !scope && !s.cwd) conflict()
  }
  function remember(projectId:string,native:string,path:string) {
    const scope=owner(native)
    if (scope && (scope.projectId!==projectId || scope.folder!==path)) conflict()
    if (!scope) db.prepare('INSERT INTO antigravity_directories VALUES (?,?,?)').run(native,projectId,path)
    return !scope
  }
  return {
    check,
    target(sessionId:string) {return original(sessionId)?.nativeProjectId || undefined},
    scopes(projectId:string) {
      const path=folder(project(projectId).path)
      return path?ids.all(projectId,path).map(row=>String(row.id)):[]
    },
    // Both functions run inside the same write transaction as the receipt.
    confirm(projectId:string,path:string,native:string,s:ExternalSession) {
      const actual=folder(path)
      if (!actual || project(projectId).path!==path || s.projectId!==native ||
          s.cwd && folder(s.cwd)!==actual) conflict()
      const binding=original(s.id)
      if (binding && (binding.projectId!==projectId || binding.nativeProjectId && binding.nativeProjectId!==native)) conflict()
      return remember(projectId,native,actual)
    },
    pin(projectId:string,threadId:string,s:ExternalSession) {
      check(projectId,s)
      const path=folder(project(projectId).path)!
      remember(projectId,s.projectId!,path)
      db.prepare('INSERT INTO antigravity_destinations VALUES (?,?,?,?)').run(threadId,s.id,s.projectId!,path)
    },
    reset(projectId:string) {
      db.prepare('DELETE FROM antigravity_directories WHERE project_id=?').run(projectId)
    },
    list(projectId:string,provider:ChildProvider,entries:Candidate[],onlyId?:string) {
      const selected=project(projectId)
      const target=folder(selected.path)
      const locations=(projects.all() as Project[]).map(p=>({...p,folder:folder(p.path)}))
      const bindings=new Map<string,Binding>()
      const conflicts=new Set<string>()
      const sessions=new Map<string,Candidate>()
      for (const row of [...children.all(provider),...provider==='codex-desktop'?hosts.all():[]] as Binding[]) {
        if (onlyId && row.id!==onlyId) continue
        if (bindings.has(row.id) && bindings.get(row.id)?.projectId!==row.projectId) conflicts.add(row.id)
        bindings.set(row.id,row)
      }
      for (const item of entries) {
        if (onlyId && item.id!==onlyId) continue
        const prior=sessions.get(item.id)
        if (prior && (prior.nativeProjectId!==item.nativeProjectId || folder(prior.cwd)!==folder(item.cwd))) conflicts.add(item.id)
        sessions.set(item.id,item)
      }
      const rows:DirectoryResult[]=[]
      for (const id of new Set([...sessions.keys(),...bindings.keys()])) {
        const s=sessions.get(id)
        const binding=bindings.get(id)
        const nativeProjectId=s?.nativeProjectId||binding?.nativeProjectId||undefined
        const mapping=provider==='antigravity'?owner(nativeProjectId):undefined
        const actual=folder(s?.cwd)
        const cwd=actual||s?.cwd||mapping?.folder||locations.find(p=>p.id===binding?.projectId)?.folder
        const known=binding?.projectId || mapping?.projectId
        const here=!!target && cwd===target && (!known || known===projectId)
        const matches=locations.filter(p=>p.folder && p.folder===cwd)
        const p=known?locations.find(p=>p.id===known):here?{...selected,folder:target}:matches.length===1?matches[0]:undefined
        const mismatch=conflicts.has(id) || s?.blocked || !!s?.cwd && !actual ||
          !!(mapping && (mapping.folder!==cwd || mapping.projectId!==p?.id || p.folder!==mapping.folder)) ||
          !!(binding && (p?.folder!==cwd || binding.nativeProjectId && binding.nativeProjectId!==nativeProjectId))
        const online=!!s && !mismatch
        const role:DirectoryResult['role']=binding ? (binding.projectId===projectId?binding.role:'other')
          : mismatch || provider==='antigravity' && !nativeProjectId ? 'unavailable'
          : !cwd && provider==='antigravity' && nativeProjectId && target?'unconfirmed'
          : here?'available':p?'other':'unavailable'
        rows.push({id,provider,role,current:here,online,status:online?s.status:'offline',
          name:s?.name||binding!.name,cwd,environment:p?.environment||environment,
          nativeProjectId,projectId:p?.id,projectName:p?.name,threadId:binding?.threadId||undefined})
      }
      return rows.sort((a,b)=>Number(b.current)-Number(a.current) || (a.cwd||'').localeCompare(b.cwd||''))
    },
  }
}
