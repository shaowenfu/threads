import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as flush} from 'node:timers/promises'
import {openProjects} from './projects.mjs'

async function workspace(t){
  const dir=await mkdtemp(join(tmpdir(),'threads-workspace-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  return dir
}

test('a legacy project and a new project retain separate memory and deliveries after restart',async t=>{
  const dir=await workspace(t)
  const old={title:'Legacy',threads:[],memory:'OLD_RULE',version:3,worker:'codex'}
  await writeFile(join(dir,'project.json'),JSON.stringify(old))
  const calls=[]
  const load=()=>openProjects(dir,async(engine,c)=>{
    calls.push([engine,c.memory,c.request])
    return {reply:'done'}
  },['demo','codex'])
  const store=load(), a=store.get('default')
  const id=store.create('Second'), b=store.get(id)
  assert.notEqual(store.etag(id),store.etag('default'))
  assert.equal(b.state.worker,'demo')
  b.act({op:'memory',version:0,text:'NEW_RULE'})
  a.act({op:'new',requestId:'one',text:'A_TASK'})
  b.act({op:'new',requestId:'one',text:'B_TASK'})
  await flush()
  assert.deepEqual(calls,[['codex','OLD_RULE','A_TASK'],['demo','NEW_RULE','B_TASK']])
  const restored=load()
  assert.equal(restored.get('default').state.memory,'OLD_RULE')
  assert.equal(restored.get(id).state.memory,'NEW_RULE')
  assert.doesNotMatch(JSON.stringify(restored.get(id).state),/OLD_RULE|A_TASK/)
  assert.doesNotMatch(JSON.stringify(restored.get('default').state),/NEW_RULE|B_TASK/)
  assert.doesNotMatch(JSON.stringify(restored.list()),/_RULE|_TASK/)
  restored.get(id).act({op:'new',requestId:'one',text:'B_TASK'})
  await flush()
  assert.equal(calls.length,2)
})

test('stopping one project leaves the same thread number in another project running',async t=>{
  const gate=Promise.withResolvers()
  const store=openProjects(await workspace(t),()=>gate.promise,['demo'])
  const a=store.get('default'),b=store.get(store.create('Second'))
  for(const app of [a,b])app.act({op:'send',text:'start',requestId:'same'})
  a.act({op:'stop'})
  assert.equal(b.state.threads[0].busy,true)
  gate.resolve({reply:'done'})
  await flush()
  assert.equal(a.receipt('same').status,'cancelled')
  assert.equal(b.receipt('same').status,'completed')
})

test('unknown projects never fall back to the default, including malformed IDs',async t=>{
  const store=openProjects(await workspace(t),()=>{},['demo'])
  const id=store.create('Second')
  assert.throws(()=>store.get('../project.json'))
  assert.throws(()=>store.get(''))
  assert.throws(()=>store.create('  '))
  assert.throws(()=>store.create(' Second '))
  assert.throws(()=>store.get('default').act({op:'title',text:'Second'}))
  assert.throws(()=>store.get('default').act({op:'settings',title:'Second',text:'',engine:'demo'}))
  assert.equal(store.get(id).state.title,'Second')
})

test('a project pins its Git root across restart without granting it to another project',async t=>{
  const {execFileSync}=await import('node:child_process')
  const {mkdir,realpath}=await import('node:fs/promises')
  const dir=await workspace(t)
  const repo=join(dir,'sample')
  execFileSync('git',['init','-q',repo])
  await mkdir(join(repo,'src'))
  const calls=[]
  const open=()=>openProjects(join(dir,'data'),async(engine,c,signal,options)=>{
    calls.push({engine,repo:options.repo,context:JSON.stringify(c)})
    return {reply:'ok'}
  },['demo','codex'])
  const store=open()
  assert.throws(()=>store.create('bad',{repository:join(repo,'src')}),/根目录/)
  assert.throws(()=>store.create('bad',{repository:'relative'}),/绝对路径/)
  const id=store.create('A',{engine:'codex',repository:repo})
  const other=store.create('B',{engine:'codex'})
  const restored=open()
  assert.equal(restored.get(id).state.worker,'codex')
  for(const key of [id,other])restored.get(key).act({op:'send',text:'hello'})
  await flush()
  assert.deepEqual(calls.map(x=>[x.engine,x.repo]),[['codex',await realpath(repo)],['codex',null]])
  assert.ok(calls.every(x=>!x.context.includes('sample')))
  restored.get(other).act({op:'bindRepository',repository:repo})
  assert.throws(()=>restored.get(other).act({op:'bindRepository',repository:repo}),/已绑定/)
})
