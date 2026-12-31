import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {get} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'

async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'threads-project-import-'))
  const home=join(root,'workbench'),parent=join(root,'projects'),bin=join(root,'bin')
  const gitLog=join(root,'git.jsonl'),ghLog=join(root,'gh.jsonl'),gate=join(root,'clone-release')
  const previousPath=process.env.PATH,previousHome=process.env.HOME
  let service
  t.after(async()=>{
    try {
      if (service?.server.listening) {
        const closed=once(service.server,'close')
        service.close()
        await closed
      }
    } finally {
      if (previousPath===undefined) delete process.env.PATH
      else process.env.PATH=previousPath
      if (previousHome===undefined) delete process.env.HOME
      else process.env.HOME=previousHome
      rmSync(root,{recursive:true,force:true})
    }
  })
  for (const path of [home,parent,bin]) mkdirSync(path)
  const script=(name,content)=>writeFileSync(join(bin,name),`#!${process.execPath}\n${content}\n`,{mode:0o700})
  script('git',String.raw`
const {appendFileSync,existsSync,mkdirSync,writeFileSync}=require('node:fs')
const args=process.argv.slice(2)
if (args[0]==='-C' && args[2]==='symbolic-ref') process.exit(1)
if (args[6]!=='clone' || args[7]!=='--' || args.length!==10) process.exit(4)
const [url,target]=args.slice(8)
const log=${JSON.stringify(gitLog)}
appendFileSync(log,JSON.stringify({args,prompt:process.env.GIT_TERMINAL_PROMPT})+'\n')
if (url.endsWith('/fails.git')) {
  process.stderr.write('fixture private diagnostic\n')
  process.exit(128)
}
async function clone() {
  if (url.endsWith('/same.git')) {
    for (let attempt=0; !existsSync(${JSON.stringify(gate)}); attempt++) {
      if (attempt===300) process.exit(5)
      await new Promise(resolve=>setTimeout(resolve,10))
    }
  }
  mkdirSync(target)
  writeFileSync(require('node:path').join(target,'fixture.txt'),url)
}
clone().catch(()=>{process.exitCode=6})`)
  script('gh',String.raw`
const {appendFileSync}=require('node:fs')
appendFileSync(${JSON.stringify(ghLog)},JSON.stringify({args:process.argv.slice(2),prompt:process.env.GH_PROMPT_DISABLED})+'\n')
console.log(JSON.stringify([{nameWithOwner:'fixture/same'},{nameWithOwner:'fixture/auto'},
  {nameWithOwner:'fixture/same'},{nameWithOwner:'https://unrelated.example/private'}]))`)
  process.env.PATH=bin
  process.env.HOME=root
  const forbidden=()=>assert.fail('The import fixture must not run a model')
  service=createWorkbenchServer(home,join(root,'absent-codex.sock'),{dir:join(root,'absent-claude')},
    {claudeProjects:root,antigravityBrain:root},forbidden,forbidden)
  service.server.listen(0,'127.0.0.1')
  await once(service.server,'listening')
  const origin='http://127.0.0.1:'+service.server.address().port
  const json=async(path,options)=>{
    const response=await fetch(origin+path,options)
    return {status:response.status,body:await response.json()}
  }
  const create=(fields,requestId=randomUUID())=>({type:'createProject',requestId,name:'Fixture project',...fields})
  const post=(action,headers={origin})=>json('/api/action',{method:'POST',
    headers:{'content-type':'application/json',...headers},body:JSON.stringify(action)})
  const state=async()=>{
    const response=await json('/api/state')
    assert.equal(response.status,200)
    return response.body
  }
  const logs=file=>existsSync(file)?readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[]
  const gitCalls=()=>logs(gitLog)
  async function waitForClones(count=1,signal) {
    for (let attempt=0;attempt<100;attempt++) {
      if (gitCalls().length>=count) return
      await wait(10,undefined,{signal})
    }
    assert.fail('The cloned project did not reach the local Git fixture')
  }
  return {root,home,parent,origin,json,create,post,state,gitCalls,ghCalls:()=>logs(ghLog),
    waitForClones,releaseClone:()=>writeFileSync(gate,'release')}
}

test('directory and GitHub choices can be selected without opening an account or overwriting a local project',async t=>{
  const {root,home,parent,json,create,post,state,gitCalls,ghCalls}=await fixture(t)
  const local=join(parent,'existing')
  mkdirSync(local)
  mkdirSync(join(parent,'.hidden'))
  writeFileSync(join(parent,'plain.txt'),'fixture')
  symlinkSync(local,join(parent,'linked'))
  assert.deepEqual(await json('/api/directories?path='+encodeURIComponent(parent)),{status:200,body:{
    path:parent,parent:root,entries:[{name:'existing',path:local}]
  }})
  const homeListing=await json('/api/directories')
  assert.equal(homeListing.status,200)
  assert.equal(homeListing.body.path,root)
  assert.ok(homeListing.body.entries.some(entry=>entry.path===parent))
  assert.equal((await json('/api/directories?path=relative')).status,400)
  assert.deepEqual(await json('/api/github-repos'),{status:200,body:{repos:['fixture/same','fixture/auto']}})
  assert.deepEqual(ghCalls(),[{args:['repo','list','--json','nameWithOwner','--limit','100'],prompt:'1'}])

  const localResult=await post(create({name:'Local directory',path:local}))
  assert.equal(localResult.status,200)
  const blank=await post(create({name:'Blank project'}))
  assert.equal(blank.status,200)
  const automatic=create({name:'Automatic destination',repository:'fixture/auto',path:''})
  const imported=await post(automatic)
  assert.equal(imported.status,200)
  const projects=(await state()).projects
  assert.equal(projects.find(project=>project.id===localResult.body.id).path,local)
  assert.equal(projects.find(project=>project.id===blank.body.id).path,'')
  const checkout=projects.find(project=>project.id===imported.body.id).path
  assert.equal(checkout,join(home,'projects','fixture-auto-'+automatic.requestId))
  assert.equal(readFileSync(join(checkout,'fixture.txt'),'utf8'),'https://github.com/fixture/auto.git')
  assert.equal(gitCalls().length,1)
})

test('concurrent retries return one receipt and clone once into the chosen parent',async t=>{
  const {parent,create,post,state,gitCalls,waitForClones,releaseClone}=await fixture(t)
  const initial=await state()
  const request=create({repository:'https://github.com/fixture/same.git',path:parent})
  const inFlight=post(request)
  let duplicate,conflict
  try {
    await waitForClones()
    duplicate=post({...request,repository:'fixture/same'})
    conflict=await post({...request,name:'Different request body'})
  } finally { releaseClone() }
  const imported=await inFlight
  assert.equal(imported.status,200,imported.body.error)
  assert.equal(conflict.status,409)
  assert.deepEqual(await duplicate,imported)
  assert.deepEqual(await post(request),imported)
  assert.equal((await state()).projects.length,initial.projects.length+1)
  const target=join(parent,'same')
  assert.deepEqual(gitCalls(),[{args:['-c','core.hooksPath=/dev/null','-c','protocol.allow=never','-c',
    'protocol.https.allow=always','clone','--','https://github.com/fixture/same.git',target],prompt:'0'}])
  assert.equal(readFileSync(join(target,'fixture.txt'),'utf8'),'https://github.com/fixture/same.git')
})

test('different request IDs cannot clone into the same destination at the same time',async t=>{
  const {root,parent,create,post,state,gitCalls,waitForClones,releaseClone}=await fixture(t)
  const initial=await state()
  const alias=join(root,'projects-alias')
  symlinkSync(parent,alias)
  const first=post(create({repository:'fixture/same',path:parent}))
  const stop=new AbortController()
  let second
  try {
    await waitForClones()
    second=post(create({repository:'other-owner/same',path:alias}))
    await Promise.race([second,waitForClones(2,stop.signal)])
  } finally {
    stop.abort()
    releaseClone()
  }
  const [primary,conflict]=await Promise.all([first,second])
  assert.equal(gitCalls().length,1,'A second request must not start Git for the occupied destination')
  assert.equal(primary.status,200,primary.body.error)
  assert.equal(conflict.status,409)
  assert.equal((await state()).projects.length,initial.projects.length+1)
  assert.equal(readFileSync(join(parent,'same','fixture.txt'),'utf8'),'https://github.com/fixture/same.git')
})

test('a pending clone reserves its request ID against a non-import project action',async t=>{
  const {parent,create,post,state,gitCalls,waitForClones,releaseClone}=await fixture(t)
  const initial=await state()
  const request=create({repository:'fixture/same',path:parent})
  const inFlight=post(request)
  let conflict
  try {
    await waitForClones()
    conflict=await post(create({name:'Unrelated project'},request.requestId))
  } finally { releaseClone() }
  const imported=await inFlight
  assert.equal(conflict.status,409)
  assert.equal(imported.status,200,imported.body.error)
  assert.equal(gitCalls().length,1)
  const projects=(await state()).projects
  assert.equal(projects.length,initial.projects.length+1)
  assert.equal(projects.find(project=>project.id===imported.body.id).path,join(parent,'same'))
})

test('invalid repository URLs, existing paths and failed Git leave project records unchanged',async t=>{
  const {parent,create,post,state,gitCalls}=await fixture(t)
  const initial=await state()
  const occupied=join(parent,'existing')
  mkdirSync(occupied)
  writeFileSync(join(occupied,'sentinel'),'leave this unchanged')
  for (const repository of ['https://other.example/fixture/app','https://name:secret@github.com/fixture/app',
    'https://github.com/fixture/%2e%2e','git@github.com:fixture/app.git']) {
    const result=await post(create({repository,path:parent}))
    assert.equal(result.status,400)
    assert.doesNotMatch(JSON.stringify(result.body),/name:secret/u)
  }
  assert.equal((await post(create({repository:'fixture/existing',path:parent}))).status,400)
  assert.deepEqual(readdirSync(occupied),['sentinel'])
  assert.equal(readFileSync(join(occupied,'sentinel'),'utf8'),'leave this unchanged')
  assert.equal(gitCalls().length,0)

  const failure=await post(create({repository:'fixture/fails',path:parent}))
  assert.equal(failure.status,400)
  assert.doesNotMatch(JSON.stringify(failure.body),/fixture private diagnostic/u)
  assert.equal(gitCalls().length,1)
  assert.equal(existsSync(join(parent,'fails')),false)
  assert.deepEqual(await state(),initial)
  assert.deepEqual(readdirSync(parent),['existing'])
})

test('project-source endpoints reject a foreign origin, host or site before touching local tools',async t=>{
  const {parent,origin,json,create,post,state,gitCalls,ghCalls}=await fixture(t)
  const initial=await state()
  const directories='/api/directories?path='+encodeURIComponent(parent)
  const foreign={origin:'https://foreign.example'}
  assert.equal((await json(directories,{headers:foreign})).status,403)
  assert.equal((await json('/api/github-repos',{headers:{'sec-fetch-site':'cross-site'}})).status,403)
  const status=await new Promise((resolve,reject)=>{
    get(origin+'/api/github-repos',{headers:{host:'foreign.example'}},response=>{
      response.resume()
      resolve(response.statusCode)
    }).on('error',reject)
  })
  assert.equal(status,403)
  const action=create({repository:'fixture/forbidden',path:parent})
  assert.equal((await post(action,foreign)).status,403)
  assert.equal((await post(action,{})).status,403)
  assert.deepEqual(gitCalls(),[])
  assert.deepEqual(ghCalls(),[])
  assert.deepEqual(await state(),initial)
})
