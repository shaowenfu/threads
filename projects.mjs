import {randomUUID} from 'node:crypto'
import {existsSync,mkdirSync,readdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {ensureWorktree,inspectWorktree} from './worktrees.mjs'
import {repositoryRoot} from './repository.mjs'
import {createDelivery} from './verification.mjs'
import {createEngine} from './engine.mjs'

// Selection belongs to each browser tab. Never use a request value as a path.
export function openProjects(dir,run,engines){
  const folder=join(dir,'projects')
  mkdirSync(folder,{recursive:true,mode:0o700})
  const projects=new Map()
  let revision=Date.now()
  function projectTitle(title,except){
    if(typeof title!=='string'||!title.trim()||title.length>50)throw Error('请输入 1 到 50 个字符的项目名')
    title=title.trim()
    for(const [id,app] of projects)if(id!==except&&app.state.title===title)throw Error('该项目名已存在')
    return title
  }
  function open(id,file,title,options={}){
    const state=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):
      {title,memory:'',version:0,worker:options.engine||'demo',threads:[],repository:options.repository||null}
    function save(){
      if(state.development&&state.threads[0]?.engine!=='codex')state.development=false
      writeFileSync(file+'.tmp',JSON.stringify(state),{mode:0o600})
      renameSync(file+'.tmp',file)
      revision++
    }
    const workspace=threadId=>({repo:state.repository,root:join(dir,'worktrees'),projectId:id,threadId})
    async function execute(engine,context,signal,{sourceId,depth}){
      const repo=state.repository
      if(state.development&&engine!=='codex')throw Error('开发模式仅支持 Codex')
      if(engine!=='codex')return run(engine,context,signal,{repo})
      if(repo&&repositoryRoot(repo)!==repo)throw Error('仓库路径已变化，请检查项目设置')
      if(!context.id){
        return run(engine,{...context,development:{enabled:!!state.development}},signal,{repo})
      }
      const t=state.threads.find(t=>t.id===context.id)
      if(!t.workspace&&!state.development)return run(engine,context,signal,{repo})
      const work=t.workspace?await inspectWorktree(workspace(t.id)):await ensureWorktree(workspace(t.id))
      if(!work||t.workspace&&(work.branch!==t.workspace.branch||work.base!==t.workspace.base)){
        throw Error('工作区记录与当前分支不一致，请人工检查')
      }
      t.workspace=work
      delete t.verification
      // Linked messages carry peer text. Only direct user tasks and coordinator assignments can write.
      const writable=!!state.development&&!context.question&&!context.answerTo&&
        (depth===0||depth===1&&sourceId===0)
      save()
      signal.throwIfAborted()
      return run(engine,context,signal,{repo:work.path,writable})
    }
    const app=createEngine(state,save,execute,engines)
    if(options.engine==='codex'){
      state.threads[0].engine='codex'
      save()
    }
    const delivery=createDelivery({state,save,workspace,run})
    projects.set(id,{...app,delivery,act(data){
      if(state.threads.some(t=>t.checking==='committing')&&['settings','memory','brief','note','checkpoint'].includes(data.op)){
        throw Error('提交期间请勿变更项目资料')
      }
      if(state.threads.find(t=>t.id===(data.id??0))?.checking)throw Error('该子会话正在验收，请稍后再试')
      if(data.op==='development'){
        if(typeof data.enabled!=='boolean'||!state.repository||data.repository!==state.repository)throw Error('请确认绑定的仓库')
        if(state.threads.some(t=>t.busy||t.queue.length||t.checking))throw Error('请等待任务结束后再切换开发模式')
        if(data.enabled){
          if(state.threads[0].engine!=='codex'||state.worker!=='codex')throw Error('请先将主会话和新子会话默认执行器设为 Codex')
          if(repositoryRoot(state.repository)!==state.repository)throw Error('请检查仓库路径')
        }
        state.development=data.enabled
        save()
        return 0
      }
      if(state.development&&['worker','engine','settings'].includes(data.op)&&data.engine!=='codex'){
        throw Error('请先关闭开发模式再切换执行器')
      }
      if(data.op==='bindRepository'){
        if(state.repository)throw Error('项目已绑定仓库，请新建项目使用其他仓库')
        if(state.threads.some(t=>t.busy||t.queue.length||t.checking))throw Error('请等待任务结束后再绑定仓库')
        state.repository=repositoryRoot(data.repository)
        save()
        return 0
      }
      if(data.op==='title')projectTitle(data.text,id)
      if(data.op==='settings')projectTitle(data.title,id)
      return app.act(data)
    }})
  }
  open('default',join(dir,'project.json'),'我的项目')
  for(const entry of readdirSync(folder,{withFileTypes:true})){
    if(entry.isFile()&&/^[a-f0-9-]{36}\.json$/.test(entry.name)){
      open(entry.name.slice(0,-5),join(folder,entry.name))
    }
  }
  return {
    get(id){
      if(!projects.has(id))throw Error('未找到项目')
      return projects.get(id)
    },
    etag:id=>id+'-'+revision,
    list:()=>Array.from(projects,([id,{state}])=>({id,title:state.title,
      busy:state.threads.some(t=>t.busy||t.checking)})),
    create(title,{repository,engine}={}){
      title=projectTitle(title)
      if(engine!==undefined&&engine!=='demo'&&!(engine==='codex'&&engines.includes(engine)))throw Error('执行器不可用')
      const root=repository?repositoryRoot(repository):null
      const id=randomUUID()
      open(id,join(folder,id+'.json'),title,{repository:root,engine})
      return id
    }
  }
}
