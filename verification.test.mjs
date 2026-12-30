import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtemp,mkdir,realpath,writeFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as sleep} from 'node:timers/promises'
import {openProjects} from './projects.mjs'

async function example(t,review){
  const dir=await realpath(await mkdtemp(join(tmpdir(),'threads-gate-')))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const repo=join(dir,'source')
  await mkdir(repo)
  const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim()
  git(repo,'init','-q','-b','main')
  git(repo,'config','user.name','Test')
  git(repo,'config','user.email','test@example.invalid')
  git(repo,'config','commit.gpgsign','false')
  git(repo,'config','core.hooksPath',join(dir,'no-hooks'))
  await writeFile(join(repo,'test.mjs'),"import assert from 'node:assert/strict'\nassert.ok(true)\n")
  git(repo,'add','.')
  git(repo,'commit','-qm','initial')
  const base=git(repo,'rev-parse','HEAD')
  let reviews=0
  const load=()=>openProjects(join(dir,'state'),async(engine,c,signal,options)=>{
    assert.equal(engine,'codex')
    if(options.review){
      reviews++
      assert.ok(!options.writable)
      assert.match(c.diff,/sample.txt/)
      assert.equal(c.tests.passed,true)
      return review?review(c,signal,options):{verdict:'approve',reply:'OK'}
    }
    assert.equal(options.writable,true)
    await writeFile(join(options.repo,'sample.txt'),'change')
    return {reply:'done'}
  },['demo','codex'])
  const projects=load()
  const key=projects.create('Project',{repository:repo,engine:'codex'})
  const app=projects.get(key)
  app.act({op:'development',enabled:true,repository:repo})
  const id=app.act({op:'new',text:'make a change'})
  const thread=app.state.threads[id]
  async function idle(){
    for(let i=0;i<1000&&(thread.busy||thread.checking);i++)await sleep(10)
    assert.ok(!thread.busy&&!thread.checking)
  }
  await idle()
  assert.equal(thread.status,'completed')
  const path=thread.workspace.path
  const call=(op,token)=>app.delivery({id,op,token,message:'reviewed patch'})
  const edit=(name,contents)=>writeFile(join(path,name),contents)
  const {token}=await call('changes')
  return {repo,base,git,app,id,token,thread,path,edit,call,idle,reviews:()=>reviews,restore:()=>load().get(key)}
}

test('only an approved snapshot can be committed, once, to the worker branch',async t=>{
  const {call,idle,token,thread,git,repo,base,path,app,id}=await example(t)
  await assert.rejects(call('commit',token))
  await call('verify',token)
  assert.throws(()=>app.act({op:'send',id,text:'during review'}))
  await assert.rejects(call('verify',token))
  await idle()
  assert.equal(thread.verification.status,'approved')
  assert.equal((await call('changes')).approved,true)
  const result=await call('commit',token)
  assert.equal(result.head,base)
  assert.equal(git(repo,'rev-parse','HEAD'),base)
  assert.equal(git(path,'rev-parse','HEAD'),result.commit)
  assert.equal(git(path,'status','--porcelain'),'')
  await assert.rejects(call('commit',token))
})

test('a failed local test stops before any reviewer and a review refusal blocks commit',async t=>{
  const {edit,call,reviews,idle,thread}=await example(t,()=>({verdict:'changes',reply:'missing coverage'}))
  await edit('test.mjs',"throw Error('offline fixture')\n")
  const {token}=await call('changes')
  await call('verify',token)
  await idle()
  assert.equal(reviews(),0)
  assert.equal(thread.verification.tests.passed,false)
  await assert.rejects(call('commit',token))
  await edit('test.mjs','export const ok=true\n')
  const next=await call('changes')
  await call('verify',next.token)
  await idle()
  assert.equal(thread.verification.status,'changes')
  await assert.rejects(call('commit',next.token))
})

test('a stale preview cannot start tests and a context change retires an approval',async t=>{
  const {edit,call,reviews,idle,thread,app,token}=await example(t)
  await edit('sample.txt','later')
  await call('verify',token)
  await idle()
  assert.equal(reviews(),0)
  assert.equal(thread.verification.status,'failed')
  const next=await call('changes')
  await call('verify',next.token)
  await idle()
  assert.equal(thread.verification.status,'approved')
  app.act({op:'memory',text:'new rules',version:0})
  assert.equal((await call('changes')).approved,false)
  await assert.rejects(call('commit',next.token))
})

test('edits made while reviewing are not approved and cancellations do not resume on restart',async t=>{
  let change=true
  const {call,token,idle,thread,restore,id}=await example(t,async(c,signal,options)=>{
    if(change)await writeFile(join(options.repo,'sample.txt'),'during')
    else await sleep(2000,undefined,{signal})
    return {verdict:'approve',reply:'OK'}
  })
  await call('verify',token)
  await idle()
  assert.equal(thread.verification.status,'failed')
  change=false
  const next=await call('changes')
  await call('verify',next.token)
  for(let i=0;i<500&&thread.checking==='testing';i++)await sleep(10)
  assert.equal(thread.checking,'reviewing')
  assert.equal(restore().state.threads[id].verification.status,'interrupted')
  await call('cancelCheck')
  await idle()
  assert.match(thread.verification.error,/取消/)
  await assert.rejects(call('commit',next.token))
})

test('reviewer evidence distinguishes tests changed in the patch from the complete suite',async t=>{
  const {edit,call,idle,thread}=await example(t,({tests})=>{
    assert.equal(tests.node,process.version)
    assert.equal(tests.tests,2)
    assert.equal(tests.focused.pass,1)
    assert.ok(tests.focused.command.endsWith(' added.test.mjs'))
    assert.equal(tests.focused.exit,0)
    assert.equal(tests.focused.log,'')
    return {verdict:'approve',reply:'Both suites passed'}
  })
  await edit('added.test.mjs','import {test} from "node:test"; test("works",()=>{})\n')
  const {token}=await call('changes')
  await call('verify',token)
  await idle()
  assert.equal(thread.verification.status,'approved')
})

test('review omits excluded history and changing the cutoff invalidates a verdict',async t=>{
  let review
  const {thread,call,idle,token}=await example(t,c=>{
    review=c
    return {verdict:'approve',reply:'Reviewed the diff'}
  })
  thread.historyStart=thread.messages.length
  await call('verify',token)
  await idle()
  assert.equal(thread.verification.status,'approved')
  assert.doesNotMatch(JSON.stringify(review),/make a change/)
  thread.historyStart=0
  await assert.rejects(call('commit',token))
})
