import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import {inspectChanges,commitChanges} from './changes.mjs'

const exec=promisify(execFile)
const branch='threads/default/1'
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'threads-test-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const main=join(root,'main'), path=join(root,'peer one')
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)))
  const run=async(cwd,...args)=>(await exec('git',args,{cwd,env})).stdout.trimEnd()
  const base=(...args)=>run(main,...args), git=(...args)=>run(path,...args)
  const write=(file,text)=>writeFile(join(path,file),text)
  await run(root,'init','-q','-b','main',main)
  await base('config','user.name','Test')
  await base('config','user.email','test@example.invalid')
  await base('config','core.hooksPath',join(main,'.git','hooks'))
  await writeFile(join(main,'task.txt'),'first\n')
  await writeFile(join(main,'.gitignore'),'*.cache\n')
  await base('add','.')
  await base('commit','-qm','base')
  await base('worktree','add','-qb',branch,path)
  const commit=token=>commitChanges(path,{token,message:'A reviewed change'})
  const hook=async(name,command)=>writeFile(join(main,'.git','hooks',name),'#!/bin/sh\n'+command+'\n',{mode:0o755})
  return {path,main,git,base,write,commit,hook}
}

test('review covers staged, unstaged and new files, preserves the index and commits only the worker branch',async t=>{
  const {path,write,git,base,commit,hook}=await fixture(t)
  const clean=await inspectChanges(path)
  assert.deepEqual(clean.files,[])
  await assert.rejects(commit(clean.token),/没有/)
  await write('reviewed.txt','staged\n')
  await git('add','reviewed.txt')
  await write('task.txt','second\n')
  await write('文 档.txt','more\n')
  await write('temp.cache','ignored')
  const index=await git('diff','--cached')
  const review=await inspectChanges(path)
  assert.equal(review.branch,branch)
  assert.deepEqual(review.files.sort(),['reviewed.txt','task.txt','文 档.txt'])
  for(const text of ['staged','second','more'])assert.ok(review.diff.includes(text))
  assert.doesNotMatch(review.diff,/ignored/)
  assert.equal((await inspectChanges(path)).token,review.token)
  assert.equal(await git('diff','--cached'),index)
  await hook('post-commit','echo done > post.cache')
  const result=await commit(review.token)
  assert.equal(result.commit,await git('rev-parse','HEAD'))
  assert.equal(await git('status','--porcelain'),'')
  assert.equal(await base('rev-parse','HEAD'),clean.head)
  assert.equal(await git('log','-1','--format=%s'),'A reviewed change')
  assert.equal(await readFile(join(path,'post.cache'),'utf8'),'done\n')
  assert.deepEqual((await inspectChanges(path)).files,[])
})

test('stale content, changed staging and partial staging never publish changes',async t=>{
  const {path,git,write,commit}=await fixture(t)
  await write('task.txt','first edit')
  const review=await inspectChanges(path)
  await write('task.txt','second edit')
  await assert.rejects(commit(review.token),/变化/)
  await write('task.txt','first edit')
  await git('add','task.txt')
  await assert.rejects(commit(review.token),/变化/)
  await write('task.txt','third edit')
  await assert.rejects(inspectChanges(path),/暂存/)
  assert.equal(await git('show',':task.txt'),'first edit')
  assert.equal(await git('rev-parse','HEAD'),review.head)
})

test('only one concurrent confirmation can commit a rename',async t=>{
  const {path,git,commit}=await fixture(t)
  await rename(join(path,'task.txt'),join(path,'done.txt'))
  const {token,files}=await inspectChanges(path)
  assert.deepEqual(files.sort(),['done.txt','task.txt'])
  const attempts=await Promise.allSettled([commit(token),commit(token)])
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1)
  assert.equal(await git('rev-list','--count','HEAD'),'2')
  assert.equal(await git('status','--porcelain'),'')
})

test('repository hooks can reject commits and cannot add unreviewed files to the commit',async t=>{
  const {path,git,write,commit,hook}=await fixture(t)
  await write('task.txt','change')
  const review=await inspectChanges(path)
  await hook('commit-msg','exit 1')
  await assert.rejects(commit(review.token),/钩子/)
  await hook('commit-msg','exit 0')
  await hook('pre-commit','echo extra > extra.txt && git add extra.txt')
  await assert.rejects(commit(review.token),/变化/)
  assert.equal(await git('diff','--cached'),'')
  assert.equal(await git('rev-parse','HEAD'),review.head)
})

test('sensitive, oversized or binary changes fail closed without staging',async t=>{
  const {path,git,write}=await fixture(t)
  for(const [file,text,reason] of [
    ['.env.local','DEMO=stub',/密钥/],
    ['cert.pem','stub',/密钥/],
    ['bad.txt','-----BEGIN OPENSSH PRIVATE KEY-----',/密钥/],
    ['too-big.txt','x'.repeat(50*1024),/48 KiB/],
    ['binary.txt',Buffer.from([0,1]),/二进制/]
  ]){
    await write(file,text)
    await assert.rejects(inspectChanges(path),reason)
    await rm(join(path,file))
  }
  assert.equal(await git('status','--porcelain'),'')
})

test('detached HEAD and non-worker branches cannot receive a commit',async t=>{
  const {path,main,git}=await fixture(t)
  await writeFile(join(main,'task.txt'),'main')
  const review=await inspectChanges(main)
  await assert.rejects(commitChanges(main,{token:review.token,message:'stop'}),/工作分支/)
  await git('switch','--detach')
  await assert.rejects(inspectChanges(path),/分离/)
})
