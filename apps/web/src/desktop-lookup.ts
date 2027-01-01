import {connectDesktop,desktopSessions,type DesktopDirectoryPage} from './codex-desktop.ts'
import type {createAntigravityBridge} from './antigravity-bridge.ts'
import type {createClaudeDesktop} from './claude-desktop.ts'
import type {Candidate} from './session-directory.ts'
import {readId,WorkbenchError,type openWorkbench} from './workbench-store.ts'

async function allPages(read:(cursor?:string)=>DesktopDirectoryPage|Promise<DesktopDirectoryPage>) {
  const sessions:Candidate[]=[]
  const seen=new Set<string>()
  let cursor:string|undefined
  do {
    const page=await read(cursor)
    sessions.push(...page.sessions)
    if (!page.nextCursor || seen.has(page.nextCursor)) break
    cursor=page.nextCursor
    seen.add(cursor)
  } while(cursor)
  return sessions
}

export function desktopLookup(store:ReturnType<typeof openWorkbench>,socketPath:string|undefined,
    claude:ReturnType<typeof createClaudeDesktop>,agy:ReturnType<typeof createAntigravityBridge>) {
  async function discover(projectId:string,id?:string) {
    if(!agy.connected()) return []
    const target=id && store.directory.target(id)
    const visible=await agy.directory(target || undefined)
    if (!id) return visible.flatMap(p=>p.sessions.map(s=>({id:s.id,name:s.name,status:s.status,
      nativeProjectId:p.projectId,cwd:s.cwd||p.cwd,blocked:p.availability!=='available'})))
    // A full UUID can locate a conversation omitted by ListConversations.
    // Query each possible origin and require a single matching destination.
    const ids=new Set([...visible.map(p=>p.projectId),...store.directory.scopes(projectId)])
    const queries=ids.size?[...ids]:[undefined]
    const direct=await Promise.all(queries.map(scope=>agy.session(id,scope).catch(()=>null)))
    if (!direct.some(Boolean) && !target) direct.push(await agy.session(id).catch(()=>null))
    return direct.flatMap(s=>s?[{id:s.id,name:s.name,status:s.status,nativeProjectId:s.projectId,cwd:s.cwd}]:[])
  }
  async function lookup(query:URLSearchParams) {
    const projectId=readId(query.get('projectId'),'项目编号')
    const path=store.location(projectId)
    const provider=query.get('provider')
    const id=query.has('sessionId')?readId(query.get('sessionId'),'会话编号'):undefined
    if (provider!=='codex-desktop' && provider!=='claude' && provider!=='antigravity') {
      throw new WorkbenchError(400,'请选择桌面会话。')
    }
    let connected=true,entries:Candidate[]=[]
    try {
      if (provider==='codex-desktop') {
        entries=await connectDesktop(socketPath,rpc=>allPages(cursor=>desktopSessions(rpc,{cursor,id,limit:100})))
      } else if (provider==='claude') {
        entries=await allPages(cursor=>claude.desktopSessions({cursor,id,limit:100}))
      } else {
        entries=await discover(projectId,id)
        connected=agy.connected()
      }
    } catch {
      // Bound sessions remain findable while the original application is closed.
      connected=false
    }
    if (store.location(projectId)!==path) throw new WorkbenchError(409,'项目或会话已变化，请重新选择。')
    return {connected,sessions:store.directory.list(projectId,provider,entries,id)}
  }
  async function antigravitySession(projectId:string,id:string,native?:string,existing=true) {
    const target=store.directory.target(id) || native
    const scopes=target?[target]:store.directory.scopes(projectId)
    const matches=scopes.length>1
      ?(await Promise.all(scopes.map(scope=>agy.session(id,scope).catch(()=>null)))).filter(Boolean)
      :[await agy.session(id,scopes[0])]
    const value=matches.length===1?matches[0]:undefined
    if (!value || value.id!==id) return
    store.directory.check(projectId,value,native,existing)
    return value
  }
  return {lookup,antigravitySession}
}
