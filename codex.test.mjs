import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {run} from './adapters.mjs'

// Give the adapter a synthetic CLI with no real Codex installation on PATH.
async function fakeCLI(t){
  const root=await mkdtemp(join(tmpdir(),'threads-cli-'))
  const repo=join(root,'a checkout')
  await mkdir(repo)
  const config={PATH:root,THREADS_REPO:root,GIT_DIR:'synthetic',GIT_WORK_TREE:'synthetic',GIT_INDEX_FILE:'synthetic',
    CHAT_URL:'https://example.invalid',CHAT_KEY:'synthetic',GITHUB_TOKEN:'synthetic',OPENAI_API_KEY:'synthetic',
    OTHER_SECRET:'synthetic',HTTPS_PROXY:'https://name:key@example.invalid'}
  const oldEnv={...process.env}
  t.after(async()=>{
    for(const key of Object.keys(config)){
      if(key in oldEnv)process.env[key]=oldEnv[key]
      else delete process.env[key]
    }
    await rm(root,{recursive:true,force:true})
  })
  const bin=join(root,'codex')
  await writeFile(bin,'#!/bin/sh\nexec "'+process.execPath+'" "$0.cjs" "$@"\n',{mode:0o700})
  await writeFile(bin+'.cjs',`
    const {readFileSync,writeFileSync}=require('node:fs')
    const args=process.argv.slice(2)
    const input=readFileSync(0,'utf8')
    const output=args[args.indexOf('-o')+1]
    const context=JSON.parse(input.split('\\n').at(-1))
    const keys=Object.keys(process.env)
    const data=context.fixture??{reply:'ok',args,input,keys}
    writeFileSync(output,typeof data==='string'?data:JSON.stringify(data))
  `)
  Object.assign(process.env,config)
  return {repo,root,config}
}

test('Codex runs read-only in the selected checkout, with an explicit opt-out from the fallback',{skip:process.platform==='win32'},async t=>{
  const {repo,root}=await fakeCLI(t)
  const signal=new AbortController().signal
  for(const [options,expected] of [[{repo},repo],[undefined,root],[{repo:null},null]]){
    const {args}=await run('codex',{id:1,request:'inspect'},signal,options)
    assert.equal(args.includes('-C')?args[args.indexOf('-C')+1]:null,expected)
    assert.equal(args[args.indexOf('-s')+1],'read-only')
  }
  await assert.rejects(run('codex',{id:1},signal,{repo:'relative'}),/绝对路径/)
})

test('only an explicitly authorized Codex worker gets workspace-write',{skip:process.platform==='win32'},async t=>{
  const {repo,config}=await fakeCLI(t)
  const signal=new AbortController().signal
  const context={id:1,request:'change and test',development:{enabled:true},writable:true}
  const read=await run('codex',context,signal,{repo})
  assert.ok(read.args.includes('read-only'))
  const main=await run('codex',{...context,id:0},signal,{repo})
  assert.ok(main.args.includes('read-only'))
  assert.match(main.input,/主会话只读/)
  const {args,input,keys}=await run('codex',context,signal,{repo,writable:true})
  assert.equal(args[args.indexOf('-C')+1],repo)
  assert.equal(args[args.indexOf('-s')+1],'workspace-write')
  assert.ok(args.includes('--ephemeral'))
  assert.ok(args.includes('--ignore-user-config'))
  assert.match(input,/运行相关本地测试/)
  assert.deepEqual(keys.filter(k=>k!=='PATH'&&k in config),[])
  await assert.rejects(run('codex',{id:0},signal,{repo,writable:true}),/子会话/)
  await assert.rejects(run('codex',context,signal,{writable:true}),/指定仓库/)
  await assert.rejects(run('codex',context,signal,{writable:true,repo:'relative'}),/绝对路径/)
  await assert.rejects(run('codex',context,signal,{repo,writable:true,review:true}),/子会话/)
  await assert.rejects(run('demo',context,signal,{repo,writable:true}),/Codex/)
})

test('read-only Codex review requires a verdict and excludes routing fields',{skip:process.platform==='win32'},async t=>{
  const {repo}=await fakeCLI(t)
  const signal=new AbortController().signal
  const review=fixture=>run('codex',{id:1,fixture},signal,{repo,review:true})
  const approve={reply:'reviewed',verdict:'approve'}
  assert.deepEqual(await review({...approve,actions:[{to:'new',text:'extra'}],answer:'extra'}),approve)
  const changes={reply:'missing tests',verdict:'changes'}
  assert.deepEqual(await review(changes),changes)
  for(const unknown of ['approve',{reply:'ok'},{...approve,verdict:'yes'},{...approve,reply:' '}])
    await assert.rejects(review(unknown),/复核未返回/)
})

test('pre-cancelled Codex turn does not start the executable',{skip:process.platform==='win32'},async t=>{
  const {repo}=await fakeCLI(t)
  const signal=AbortSignal.abort()
  await assert.rejects(run('codex',{id:1},signal,{repo,writable:true}),{name:'AbortError'})
})
