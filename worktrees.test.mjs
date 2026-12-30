import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {mkdtemp,mkdir,readFile,realpath,rename,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ensureWorktree,inspectWorktree} from './worktrees.mjs'

function git(cwd,...args){
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)))
  return execFileSync('git',args,{cwd,env,encoding:'utf8',windowsHide:true}).trim()
}

async function init(repo){
  await mkdir(repo)
  git(repo,'init','--quiet','-b','main')
  git(repo,'config','user.name','Threads Fixture')
  git(repo,'config','user.email','test@example.invalid')
  git(repo,'config','commit.gpgsign','false')
  git(repo,'config','core.hooksPath',join(repo,'no-hooks'))
  await writeFile(join(repo,'note.txt'),'initial')
  git(repo,'add','note.txt')
  git(repo,'commit','--quiet','-m','initial')
  return repo
}

async function fixture(t){
  const dir=await realpath(await mkdtemp(join(tmpdir(),'threads worktrees ')))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const repo=await init(join(dir,'test repo'))
  return {repo,root:join(dir,'worktrees'),projectId:'default',threadId:1}
}

test('parallel workers get separate checkouts of committed HEAD; repeated opens keep local edits and base',async t=>{
  const opts=await fixture(t), {repo}=opts
  const head=git(repo,'rev-parse','HEAD')
  await writeFile(join(repo,'note.txt'),'local edits')
  assert.equal(await inspectWorktree(opts),null)
  assert.equal(existsSync(opts.root),false)
  const [a,b,c,again]=await Promise.all([
    ensureWorktree(opts),
    ensureWorktree({...opts,threadId:2}),
    ensureWorktree({...opts,projectId:crypto.randomUUID()}),
    ensureWorktree(opts)
  ])
  assert.deepEqual(a,again)
  assert.equal(new Set([a,b,c].map(w=>w.branch)).size,3)
  assert.equal(new Set([a,b,c].map(w=>w.path)).size,3)
  for(const w of [a,b,c]){
    assert.equal(w.base,head)
    assert.equal(git(w.path,'branch','--show-current'),w.branch)
    assert.equal(git(w.path,'status','--porcelain'),'')
  }
  await writeFile(join(a.path,'note.txt'),'only A')
  assert.equal(await readFile(join(b.path,'note.txt'),'utf8'),'initial')
  assert.equal(await readFile(join(repo,'note.txt'),'utf8'),'local edits')
  git(repo,'commit','--quiet','-am','advance main')
  assert.deepEqual(await ensureWorktree(opts),a)
  assert.equal(await readFile(join(a.path,'note.txt'),'utf8'),'only A')
  git(a.path,'commit','--quiet','-am','advance worker')
  assert.deepEqual(await inspectWorktree(opts),a)
  assert.equal(git(repo,'branch','--show-current'),'main')
})

test('an existing branch or directory is never taken over',async t=>{
  const opts=await fixture(t)
  git(opts.repo,'branch','threads/default/1')
  await assert.rejects(ensureWorktree(opts),/创建工作区失败/)
  const path=join(opts.root,'default','2')
  await mkdir(path,{recursive:true})
  await writeFile(join(path,'keep'),'important')
  await assert.rejects(ensureWorktree({...opts,threadId:2}),/路径被占用/)
  assert.equal(await readFile(join(path,'keep'),'utf8'),'important')
})

test('refuse a changed repository, branch or missing checkout, preserving the original work',async t=>{
  const opts=await fixture(t)
  const a=await ensureWorktree(opts)
  const other=await init(join(opts.root,'..','other'))
  await assert.rejects(ensureWorktree({...opts,repo:other}),/其他仓库/)
  const record=await readFile(a.path+'.json','utf8')
  await writeFile(a.path+'.json',JSON.stringify({...JSON.parse(record),base:'0'.repeat(40)}))
  await assert.rejects(inspectWorktree(opts),/起始提交/)
  await writeFile(a.path+'.json',record)
  git(a.path,'switch','--quiet','-c','unrelated')
  await assert.rejects(inspectWorktree(opts),/分支已变更/)
  assert.equal(git(a.path,'branch','--show-current'),'unrelated')
  await rename(a.path,a.path+'.moved')
  await assert.rejects(ensureWorktree(opts),/已移动/)
  assert.equal(existsSync(a.path),false)
})

test('invalid IDs and redirects outside a dedicated root never create worktrees',async t=>{
  const opts=await fixture(t)
  for(const invalid of [{threadId:0},{threadId:'1'},{projectId:'../other'},{root:opts.repo},{root:'relative'}]){
    await assert.rejects(ensureWorktree({...opts,...invalid}))
  }
  const link=join(opts.root,'..','alias')
  await symlink(opts.repo,link,'junction')
  await assert.rejects(ensureWorktree({...opts,root:join(link,'inside')}),/仓库外/)
  assert.equal(existsSync(join(opts.repo,'inside')),false)
  await mkdir(opts.root)
  await symlink(opts.repo,join(opts.root,'default'),'junction')
  await assert.rejects(ensureWorktree(opts),/父目录/)
  assert.equal(git(opts.repo,'branch','--list','threads/*'),'')
})

test('Codex assignments write only in their own checkout and peer messages remain read-only',async t=>{
  const {openProjects}=await import('./projects.mjs')
  const {setTimeout:sleep}=await import('node:timers/promises')
  const {repo,root}=await fixture(t)
  const dir=join(root,'..','local')
  const calls=[]
  const load=()=>openProjects(dir,async(engine,c,signal,options)=>{
    calls.push({engine,c,options})
    if(!c.id)return {reply:'delegated',actions:[1,2].map(i=>({to:'new',text:'task '+i}))}
    if(options.writable)await writeFile(join(options.repo,'note.txt'),c.request)
    return {reply:'done'}
  },['demo','codex'])
  const store=load()
  const id=store.create('Code',{engine:'codex',repository:repo})
  let app=store.get(id)
  const wait=async()=>{
    for(let i=0;i<500&&app.state.threads.some(t=>t.busy);i++)await sleep(20)
    assert.ok(app.state.threads.every(t=>!t.busy&&t.status!=='failed'))
  }
  assert.throws(()=>app.act({op:'development',enabled:true,repository:root}))
  app.act({op:'development',enabled:true,repository:repo})
  assert.throws(()=>app.act({op:'worker',engine:'demo'}))
  app.act({op:'send',text:'develop'})
  assert.throws(()=>app.act({op:'development',enabled:false,repository:repo}))
  await wait()
  assert.equal(calls.length,3)
  assert.equal(calls[0].c.development.enabled,true)
  assert.ok(!calls[0].options.writable)
  for(const n of [1,2]){
    const w=app.state.threads[n].workspace
    assert.equal(await readFile(join(w.path,'note.txt'),'utf8'),'task '+n)
    assert.ok(!JSON.stringify(calls[n].c).includes(w.path))
  }
  assert.equal(await readFile(join(repo,'note.txt'),'utf8'),'initial')
  const first=app.state.threads[1].workspace.path
  const second=app.state.threads[2].workspace.path
  app=load().get(id)
  app.act({op:'relay',id:1,to:2,text:'forwarded'})
  await wait()
  const relay=calls.at(-1)
  assert.equal(relay.c.id,2)
  assert.equal(relay.c.request,'forwarded')
  assert.equal(relay.options.repo,second)
  assert.equal(relay.options.writable,false)

  app.act({op:'ask',id:1,to:2,text:'question'})
  await wait()
  const ask=calls.at(-1)
  assert.equal(ask.c.id,2)
  assert.equal(ask.options.writable,false)
  const replyTo=ask.c.question.id
  app.act({op:'answer',id:2,replyTo,text:'answer'})
  await wait()
  const resumed=calls.at(-1)
  assert.equal(resumed.c.id,1)
  assert.equal(resumed.c.answerTo,replyTo)
  assert.equal(resumed.c.request,'answer')
  assert.equal(resumed.options.repo,first)
  assert.equal(resumed.options.writable,false)
  assert.equal(await readFile(join(first,'note.txt'),'utf8'),'task 1')

  app.act({op:'send',id:1,text:'follow-up'})
  await wait()
  const followUp=calls.at(-1)
  assert.equal(followUp.c.id,1)
  assert.equal(followUp.options.writable,true)
  assert.equal(followUp.options.repo,first)
  assert.equal(await readFile(join(first,'note.txt'),'utf8'),'follow-up')
  assert.equal(await readFile(join(second,'note.txt'),'utf8'),'task 2')
  assert.equal(await readFile(join(repo,'note.txt'),'utf8'),'initial')

  app.act({op:'development',enabled:false,repository:repo})
  app.act({op:'send',id:1,text:'inspect'})
  await wait()
  assert.equal(calls.at(-1).options.writable,false)
  assert.equal(calls.at(-1).options.repo,app.state.threads[1].workspace.path)
})

test('development refuses previous providers and retains the source of a retried assignment',async t=>{
  const {openProjects}=await import('./projects.mjs')
  const {setTimeout:sleep}=await import('node:timers/promises')
  const {repo,root}=await fixture(t)
  const modes=[]
  const store=openProjects(join(root,'..','data'),async(engine,c,signal,options)=>{
    if(engine==='demo')return {reply:'existing'}
    if(!c.id)return {reply:'sent',actions:[{to:1,text:'legacy'},{to:'new',text:'implement'}]}
    modes.push(options.writable)
    if(modes.length===1)throw Error('temporary failure')
    return {reply:'done'}
  },['demo','codex'])
  const app=store.get(store.create('Dev',{repository:repo,engine:'codex'}))
  app.act({op:'worker',engine:'demo'})
  app.act({op:'new',text:'old thread'})
  await sleep(0)
  app.act({op:'worker',engine:'codex'})
  app.act({op:'development',enabled:true,repository:repo})
  app.act({op:'send',text:'assign'})
  await sleep(0)
  const target=app.state.threads[2]
  const wait=async()=>{
    for(let i=0;i<500&&target.busy;i++)await sleep(10)
    assert.equal(target.busy,false)
  }
  await wait()
  assert.ok(app.state.receipts.some(r=>r.targetId===1&&r.status==='rejected'))
  const input=target.messages.find(m=>m.status==='failed'&&m.kind==='input')
  app.act({op:'retry',id:2,messageId:input.id})
  await wait()
  assert.deepEqual(modes,[true,true])
})
