import {randomUUID} from 'node:crypto'
import {existsSync,mkdirSync,readdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {repositoryRoot} from './repository.mjs'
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
      writeFileSync(file+'.tmp',JSON.stringify(state),{mode:0o600})
      renameSync(file+'.tmp',file)
      revision++
    }
    function execute(engine,context,signal){
      const repo=state.repository
      if(engine==='codex'&&repo&&repositoryRoot(repo)!==repo)throw Error('仓库路径已变化，请检查项目设置')
      return run(engine,context,signal,{repo})
    }
    const app=createEngine(state,save,execute,engines)
    if(options.engine==='codex'){
      state.threads[0].engine='codex'
      save()
    }
    projects.set(id,{...app,act(data){
      if(data.op==='bindRepository'){
        if(state.repository)throw Error('项目已绑定仓库，请新建项目使用其他仓库')
        if(state.threads.some(t=>t.busy||t.queue.length))throw Error('请等待任务结束后再绑定仓库')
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
      busy:state.threads.some(t=>t.busy)})),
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
