import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir,mkdtemp,readFile,rm,stat,symlink,writeFile} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {assembleDelivery,prepareDelivery,verifyDelivery} from '../apps/web/src/code-delivery.ts'

const oldClaim=`export async function claim(task,name) {
  if (task.owner) return false
  await Promise.resolve()
  task.owner=name
  return true
}`
const newClaim=oldClaim.replace('  await Promise.resolve()\n','')
const suite=`import {test} from 'node:test'
import assert from 'node:assert/strict'
import {claim} from '../src/claim.mjs'
test('one winner',async()=>{
  const task={}
  const results=await Promise.all([claim(task,'a'),claim(task,'b')])
  assert.equal(results.filter(Boolean).length,1)
  assert.equal(task.owner,'a')
})`

const member=(id,path,content,role='code')=>({
  taskId:'task-'+id,threadId:'thread-'+id,messageId:'message-'+id,version:1,role,paths:[path],
  text:JSON.stringify({files:[{path,content}]})
})
const author=member(1,'src/claim.mjs',newClaim)
const reviewer=member(2,'test/claim.test.mjs',suite,'test')

async function fixture(t) {
  const tmp=await mkdtemp(join(tmpdir(),'threads-delivery-test-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const home=join(tmp,'workbench')
  const root=join(tmp,'project')
  await mkdir(home,{mode:0o700})
  await mkdir(join(root,'src'),{recursive:true})
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:root,encoding:'utf8',
    env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}}).trim()
  git('init','-q')
  await writeFile(join(root,'src/claim.mjs'),oldClaim)
  await writeFile(join(root,'src/binary.mjs'),Buffer.of(0xff,0))
  await symlink('src',join(root,'alias'))
  await symlink('claim.mjs',join(root,'src/link.mjs'))
  git('add','src','alias')
  git('-c','user.email=fixture@example.invalid','-c','user.name=Fixture','commit','-q','-m','Synthetic baseline')
  const base=git('rev-parse','HEAD')
  await writeFile(join(root,'src/claim.mjs'),'local unsaved edits')
  return {root,base,home,members:[author,reviewer]}
}

test('delivery reads only pinned Git blobs and assembles independent scoped copies',async t=>{
  const input=await fixture(t)
  const {root,base}=input
  const paths=['src/claim.mjs','src/new.mjs']
  assert.deepEqual(await prepareDelivery({root,base,paths}),{base,files:[
    {path:paths[0],content:oldClaim},{path:paths[1],content:null}
  ]})
  const other=member(3,paths[1],'export const added=1')
  other.text='```json\n'+other.text+'\n```'
  const result=await assembleDelivery({...input,members:[author,other]})
  const [a,b]=result.members
  const read=(dir,path)=>readFile(join(dir,path),'utf8')
  assert.equal(await read(a.directory,paths[0]),newClaim)
  await assert.rejects(read(a.directory,paths[1]),{code:'ENOENT'})
  assert.equal(await read(b.directory,paths[0]),oldClaim)
  assert.equal(await read(b.directory,paths[1]),'export const added=1')
  assert.equal(await read(result.directory,paths[0]),newClaim)
  assert.equal(await read(result.directory,paths[1]),'export const added=1')
  assert.equal((await stat(result.directory)).mode&0o777,0o700)
  assert.equal((await stat(join(result.directory,paths[0]))).mode&0o777,0o600)
  assert.equal(await read(root,paths[0]),'local unsaved edits')
  await assert.rejects(read(root,paths[1]),{code:'ENOENT'})
  assert.deepEqual(JSON.parse(await read(dirname(result.directory),'evidence.json')),result)
  const retry=await assembleDelivery({...input,members:[author,other]})
  assert.equal(retry.digest,result.digest)
  assert.notEqual(retry.directory,result.directory)
  const next=await assembleDelivery({...input,members:[{...author,version:2},other]})
  assert.notEqual(next.digest,result.digest)
})

test('delivery rejects aliases, binaries, overlapping scopes and any authority in member text',async t=>{
  const input=await fixture(t)
  const prepare=path=>prepareDelivery({...input,paths:[path]})
  for (const path of ['../x.mjs','/x.mjs','a//x.mjs','.git/index.mjs','x\\y.mjs','a/../x.mjs',
    'file.mjs\0','node_modules/x.mjs','src/binary.mjs','alias/claim.mjs','src/link.mjs','src/link.mjs/x.mjs']) {
    await assert.rejects(prepare(path),undefined,path)
  }
  await assert.rejects(prepareDelivery({...input,base:'HEAD',paths:author.paths}),/基线/)
  await assert.rejects(assembleDelivery({...input,home:input.root}),/私有目录/)
  const rejected=(...members)=>assert.rejects(assembleDelivery({...input,members}))
  await rejected(author,member(3,'src/Claim.mjs','overlap'))
  await rejected(author,member(3,'src/claim.mjs/other.mjs','nested'))
  await rejected(author,{...reviewer,threadId:author.threadId})
  await rejected({...author,paths:['different.mjs']})
  await rejected({...author,text:JSON.stringify({...JSON.parse(author.text),command:'untrusted'})})
  await rejected({...author,text:JSON.stringify({files:[{path:'../x.mjs',content:'bad'}]})})
  await rejected(member(1,'src/claim.mjs','\0'))
  await rejected(member(1,'src/claim.mjs','x'.repeat(65537)))
  await rejected(member(1,'src/claim.mjs',oldClaim))
  await assert.rejects(verifyDelivery({...input,members:[author]}),/独立测试/)
})

function replayAvailable() {
  if (process.platform!=='linux' || process.arch!=='x64') return false
  try {
    const help=execFileSync('/usr/bin/setpriv',['--help'],{encoding:'utf8'})
    return help.includes('--landlock-access') && help.includes('--seccomp-filter')
  } catch { return false }
}
const isolated={skip:replayAvailable()?false:'需要支持 Landlock 和 seccomp 的 Linux x86-64 环境'}

test('independent test reproduces a double claim at the pinned commit and passes on the candidate',isolated,async t=>{
  const input=await fixture(t)
  const result=await verifyDelivery(input)
  assert.equal(result.before.status,'fail',result.before.detail)
  assert.match(result.before.detail,/one winner/)
  assert.equal(result.after.status,'pass',result.after.detail)
  assert.equal(result.passed,true)
  assert.equal(result.base,input.base)
  assert.equal(result.testDigest,result.members[1].digest)
  assert.deepEqual(JSON.parse(await readFile(join(dirname(result.directory),'evidence.json'),'utf8')),result)
  const weak=member(2,reviewer.paths[0],suite.replace(/  assert.equal[^]+/, '  assert.ok(task.owner)\n})'),'test')
  const unchanged=await verifyDelivery({...input,members:[author,weak]})
  assert.equal(unchanged.before.status,'pass')
  assert.equal(unchanged.passed,false)
  assert.notEqual(unchanged.testDigest,result.testDigest)
  assert.notEqual(unchanged.digest,result.digest)
})

test('a missing baseline, setup failure, untested code or prohibited APIs cannot pass as a reproduction',isolated,async t=>{
  const input=await fixture(t)
  const verify=(code,body)=>verifyDelivery({...input,members:[code,member(2,reviewer.paths[0],body,'test')]})
  const missing=await verify(member(1,'new.mjs',newClaim),suite.replace('src/claim','new'))
  assert.equal(missing.before.status,'error')
  assert.equal(missing.after.status,'pass')
  assert.equal(missing.passed,false)
  for (const extra of [
    "import 'node:fs'","import 'node:net'","import 'node:child_process'","import 'node:worker_threads'",
    "import '../../other.mjs'","throw Error('fake failure')","process.exit(0)","fetch('invalid:')"
  ]) {
    const result=await verify(author,extra+'\n'+suite)
    assert.equal(result.before.status,'error',extra)
    assert.equal(result.after.status,'error',extra)
    assert.equal(result.passed,false)
  }
  const noChecks=await verify(author,suite.replace(/  assert.equal[^]+/,'})'))
  assert.equal(noChecks.after.status,'error')
  const broken=await verify(member(1,author.paths[0],"import 'node:fs'\n"+newClaim),suite)
  assert.equal(broken.before.status,'fail')
  assert.equal(broken.after.status,'error')
  assert.equal(broken.passed,false)
})
