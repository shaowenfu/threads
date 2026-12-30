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
  const oldEnv={...process.env}
  t.after(async()=>{
    for(const key of ['PATH','THREADS_REPO']){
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
    writeFileSync(output,JSON.stringify({reply:'ok',args,input}))
  `)
  process.env.PATH=root
  process.env.THREADS_REPO=root
  return {repo,root}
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
