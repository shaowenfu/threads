import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {access,chmod,link,mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises'
import {createServer} from 'node:net'
import {join} from 'node:path'
import {checkResearch,inspectWorkspace,prepareWorkspace,projectBlockedOnBoth,researchHead,verifyWorkspace} from '../apps/web/src/task-workspace.ts'

const git=(cwd,...args)=>execFileSync('/usr/bin/git',args,{cwd,stdio:['ignore','pipe','pipe']}).toString().trim()

async function fixture(t) {
  const temp=await mkdtemp('/tmp/threads-task-workspace-')
  t.after(()=>rm(temp,{recursive:true,force:true}))
  const root=join(temp,'project'),home=join(temp,'home')
  await mkdir(root)
  await mkdir(home)
  return {root,home,temp}
}

function commit(root) {
  git(root,'init','--quiet','--template=')
  git(root,'add','--all')
  git(root,'-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','Baseline')
  return git(root,'rev-parse','HEAD')
}

test('task patch pins committed files, preserves dirty files and can be independently applied',async t=>{
  const {root,home,temp}=await fixture(t)
  await writeFile(join(root,'main.mjs'),'export const result = 1\n')
  await writeFile(join(root,'.env'),'FIXTURE_CREDENTIAL=yes\n')
  await writeFile(join(root,'credentials.json'),'{}')
  await mkdir(join(root,'tree'))
  await writeFile(join(root,'tree','leaf.txt'),'old leaf\n')
  const base=commit(root)
  await writeFile(join(root,'main.mjs'),'export const result = 100\n')
  await writeFile(join(root,'private-draft.txt'),'draft')
  const [task,again]=await Promise.all([prepareWorkspace(home,root,'task'),prepareWorkspace(home,root,'task')])
  assert.deepEqual(task,again)
  assert.equal(task.base,base)
  assert.equal(await readFile(join(task.path,'main.mjs'),'utf8'),'export const result = 1\n')
  for (const file of ['.env','.git','credentials.json','private-draft.txt']) await assert.rejects(access(join(task.path,file)))
  await writeFile(join(task.path,'main.mjs'),'export const result = 2\n')
  await chmod(join(task.path,'main.mjs'),0o700)
  await writeFile(join(task.path,'asset.bin'),Buffer.from([0,255,5]))
  await rm(join(task.path,'tree'),{recursive:true})
  await writeFile(join(task.path,'tree'),'replacement\n')
  await writeFile(join(task.path,'.env'),'PRIVATE_WORKSPACE_CONTENT')
  const checked=await inspectWorkspace(task)
  assert.deepEqual(checked.paths,['asset.bin','main.mjs','tree','tree/leaf.txt'])
  assert.doesNotMatch(checked.diff,/PRIVATE_WORKSPACE_CONTENT|private-draft/)
  assert.equal(await readFile(checked.patchPath,'utf8'),checked.diff)
  assert.deepEqual(await inspectWorkspace(task),checked)
  assert.equal((await verifyWorkspace(task)).status,'unverified')
  assert.equal(await readFile(join(root,'main.mjs'),'utf8'),'export const result = 100\n')
  const review=join(temp,'check')
  git(temp,'clone','--quiet','--no-hardlinks',root,review)
  git(review,'apply','--check',checked.patchPath)
  git(review,'apply',checked.patchPath)
  assert.equal(await readFile(join(review,'main.mjs'),'utf8'),'export const result = 2\n')
  assert.deepEqual(await readFile(join(review,'asset.bin')),Buffer.from([0,255,5]))
  assert.equal(await readFile(join(review,'tree'),'utf8'),'replacement\n')
  assert.deepEqual(await prepareWorkspace(home,root,'task'),task)
  await writeFile(join(root,'tree','.env'),'keep private')
  await assert.rejects(inspectWorkspace(task),/未纳入基线/)
  await rm(join(root,'tree','.env'))
  await writeFile(join(task.path,'private-draft.txt'),'overwrite')
  await assert.rejects(inspectWorkspace(task),/未纳入基线/)
})

test('empty workspaces allow the first file and reject links and later collisions',async t=>{
  const {root,home,temp}=await fixture(t)
  const task=await prepareWorkspace(home,root,'new')
  assert.equal(task.base,'empty')
  assert.deepEqual((await inspectWorkspace(task)).paths,[])
  await writeFile(join(task.path,'index.mjs'),'export default 1\n')
  assert.deepEqual((await inspectWorkspace(task)).paths,['index.mjs'])
  const privateFile=join(temp,'outside.txt')
  await writeFile(privateFile,'private fixture')
  await symlink(privateFile,join(task.path,'outside.txt'))
  await assert.rejects(inspectWorkspace(task),/链接或特殊文件/)
  await rm(join(task.path,'outside.txt'))
  await link(privateFile,join(task.path,'outside.txt'))
  await assert.rejects(inspectWorkspace(task),/普通文件/)
  await rm(join(task.path,'outside.txt'))
  await writeFile(join(root,'index.mjs'),'occupied')
  await assert.rejects(inspectWorkspace(task),/未纳入基线/)
  assert.equal(await readFile(join(root,'index.mjs'),'utf8'),'occupied')
})

test('only empty directories and empty unborn repositories can start without a commit',async t=>{
  const {root,home}=await fixture(t)
  await writeFile(join(root,'.env'),'fixture secret')
  await assert.rejects(prepareWorkspace(home,root,'no-git'),/提交现有文件，或选择空目录/)
  await rm(join(root,'.env'))
  git(root,'init','--quiet','--initial-branch=fixture','--template=')
  assert.equal((await prepareWorkspace(home,root,'unborn')).base,'empty')

  await writeFile(join(root,'draft.txt'),'user draft')
  await assert.rejects(prepareWorkspace(home,root,'unborn-files'),/提交现有文件，或选择空目录/)
  git(root,'add','draft.txt')
  await rm(join(root,'draft.txt'))
  await assert.rejects(prepareWorkspace(home,root,'unborn-index'),/提交现有文件，或选择空目录/)
  git(root,'rm','--cached','--force','draft.txt')

  await writeFile(join(root,'.git','refs','heads','fixture'),'1'.repeat(40)+'\n')
  await assert.rejects(prepareWorkspace(home,root,'damaged'),/Git/)
})

test('verification replays pinned acceptance and npm workspaces in clean copies',async t=>{
  const {root,home,temp}=await fixture(t)
  const lib=join(root,'packages','lib')
  await mkdir(lib,{recursive:true})
  const pkg={name:'fixture',private:true,type:'module',workspaces:['packages/*'],scripts:{test:'node --test smoke.test.mjs'}}
  await writeFile(join(root,'package.json'),JSON.stringify(pkg))
  await writeFile(join(lib,'package.json'),JSON.stringify({name:'@fixture/lib',type:'module',exports:'./index.mjs'}))
  await writeFile(join(lib,'index.mjs'),'export default 1\n')
  await writeFile(join(root,'smoke.test.mjs'),`import assert from 'node:assert/strict'
import entry from '@fixture/lib'
import dep from 'fixture-dependency'
assert.equal(typeof entry, 'number')
assert.equal(dep, 'reused dependency')
`)
  commit(root)
  const names=join(root,'node_modules','@fixture')
  const dep=join(root,'node_modules','fixture-dependency')
  await mkdir(names,{recursive:true})
  await mkdir(dep)
  await symlink('../../packages/lib',join(names,'lib'))
  await writeFile(join(dep,'index.js'),"module.exports = 'reused dependency'\n")
  const secret=join(temp,'host-fixture.txt')
  await writeFile(secret,'host private fixture')
  const server=createServer(socket=>socket.end())
  let port
  try {
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
    port=server.address().port
    t.after(()=>new Promise(resolve=>server.close(resolve)))
  } catch (error) {
    if (process.env.THREADS_REQUIRE_ISOLATION || !['EPERM','EACCES'].includes(error.code)) throw error
  }
  const script=join(temp,'accept.mjs')
  await writeFile(script,`import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {createConnection} from 'node:net'
import result from '@fixture/lib'
assert.equal(new WebAssembly.Memory({initial:1}).buffer.byteLength,65536)
assert.equal(existsSync(${JSON.stringify(secret)}), false, 'host filesystem visible')
assert.equal(process.env.THREADS_TEST_CANARY, undefined, 'host environment inherited')
const port = ${port ?? 0}
const reachable = port && await new Promise(resolve => {
  const socket = createConnection(port, '127.0.0.1')
  socket.setTimeout(1000, () => { socket.destroy(); resolve(false) })
  socket.once('error', () => resolve(false))
  socket.once('connect', () => { socket.destroy(); resolve(true) })
})
assert.equal(Boolean(reachable), false, 'host loopback reachable')
assert.equal(result, 2, 'requested behavior')
`)
  const task=await prepareWorkspace(home,root,'accept',{acceptanceScript:script,projectTest:'npm'})
  await writeFile(join(task.path,'packages','lib','index.mjs'),'export default 2\n')
  await writeFile(join(task.path,'node_modules','fixture-dependency','index.js'),"module.exports = 'task-only mutation'\n")
  await assert.rejects(prepareWorkspace(home,root,'accept',{projectTest:'npm'}),/不同/)
  await writeFile(script,'throw new Error("not the pinned acceptance")\n')
  const result=await verifyWorkspace(task)
  assert.deepEqual(result.paths,['packages/lib/index.mjs'])
  assert.equal(await readFile(join(dep,'index.js'),'utf8'),"module.exports = 'reused dependency'\n")
  if (result.baseline?.status==='unavailable') {
    assert.equal(result.status,'unverified')
    assert.match(result.reason,/隔离/)
    assert.ok(!process.env.THREADS_REQUIRE_ISOLATION,'host must support isolated verification')
    return
  }
  assert.equal(result.baseline.status,'assertion',result.baseline.detail)
  assert.match(result.baseline.detail,/requested behavior/)
  assert.equal(result.candidate.status,'pass',result.candidate.detail)
  assert.equal(result.project.baseline.status,'pass',result.project.baseline.detail)
  assert.equal(result.project.candidate.status,'pass',result.project.candidate.detail)
  assert.equal(result.status,'passed')
  await writeFile(join(task.path,'packages','lib','index.mjs'),'export default 7\n')
  const failed=await verifyWorkspace(task)
  assert.equal(failed.status,'failed')
  assert.match(failed.candidate.detail,/requested behavior/)
})

test('empty-project acceptance distinguishes the missing feature from infrastructure failure',async t=>{
  const {root,home,temp}=await fixture(t)
  const script=join(temp,'accept.mjs')
  await writeFile(script,`import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
const entry = new URL('./index.mjs', import.meta.url)
assert.equal(existsSync(entry), true, 'first entry missing')
assert.equal((await import(entry)).default, 3)
`)
  const task=await prepareWorkspace(home,root,'first',{acceptanceScript:script})
  await writeFile(join(task.path,'index.mjs'),'export default 3\n')
  const result=await verifyWorkspace(task)
  if (result.baseline.status==='unavailable') {
    assert.equal(result.status,'unverified')
    assert.ok(!process.env.THREADS_REQUIRE_ISOLATION,'host must support isolated verification')
    return
  }
  assert.equal(result.baseline.status,'assertion',result.baseline.detail)
  assert.equal(result.candidate.status,'pass',result.candidate.detail)
  assert.equal(result.status,'passed')
})

test('read-only members never use the working tree, its modules, tests or later commits',async t=>{
  const {root,home}=await fixture(t)
  await assert.rejects(prepareWorkspace(home,root,'empty',{research:true}),/提交/)
  await assert.rejects(researchHead(''))
  const source='export const issueQuota = 45\n'
  await writeFile(join(root,'stock.js'),source)
  await writeFile(join(root,'.local'),'synthetic')
  await writeFile(join(root,'credentials.json'),'synthetic')
  const base=commit(root)
  assert.equal(await researchHead(root),base)
  await mkdir(join(root,'node_modules'))
  await writeFile(join(root,'node_modules','demo'),'synthetic')
  await writeFile(join(root,'stock.js'),'uncommitted')
  await writeFile(join(root,'untracked'),'untracked')
  const options={research:true,researchBase:base}
  const ws=await prepareWorkspace(home,root,'research',options)
  assert.equal(ws.research,true)
  assert.equal(await readFile(join(ws.path,'stock.js'),'utf8'),source)
  for(const name of ['node_modules','untracked','.local','credentials.json','.git']) await assert.rejects(access(join(ws.path,name)))
  const result=await checkResearch(ws,'stock.js:1 | export const issueQuota = 45\nstock.js:2 | invented value')
  assert.deepEqual(result,{matched:[{path:'stock.js',line:1}],mismatched:1,truncated:false})
  await assert.rejects(verifyWorkspace(ws),/只读/)
  await assert.rejects(inspectWorkspace(ws),/只读/)
  await assert.rejects(prepareWorkspace(home,root,'research',{}),/固定/)
  for(const option of [{projectTest:'npm'},{acceptanceScript:'/private/script'}]) {
    await assert.rejects(prepareWorkspace(home,root,'denied',{...options,...option}),/只读/)
  }
  const newer=commit(root)
  assert.notEqual(newer,base)
  await assert.rejects(prepareWorkspace(home,root,'never-open',options),/批准/)
  assert.deepEqual(await prepareWorkspace(home,root,'research',options),ws)
  await assert.rejects(prepareWorkspace(home,root,'research',{...options,researchBase:newer}),/固定/)
  await checkResearch(ws)
  await assert.rejects(checkResearch({...ws,seal:'incorrect'}),/基线/)
  await assert.rejects(checkResearch({...ws,research:undefined}),/权限/)
  for(const entry of ['.new-file','node_modules','other','empty-dir','symlink']) {
    const file=join(ws.path,entry)
    if(entry==='empty-dir') await mkdir(file)
    else if(entry==='symlink') await symlink(join(root,'untracked'),file)
    else await writeFile(file,'test')
    await assert.rejects(checkResearch(ws))
    await rm(file,{recursive:true})
  }
  await writeFile(join(ws.path,'stock.js'),'untrusted')
  await assert.rejects(checkResearch(ws),/变化/)
  assert.equal(await readFile(join(root,'stock.js'),'utf8'),'uncommitted')
})

test('a project cannot be a private copy directory, even if it has a commit',async t=>{
  const {home}=await fixture(t)
  const parent=join(home,'task-workspaces')
  await mkdir(parent)
  await writeFile(join(parent,'example'),'a')
  commit(parent)
  await assert.rejects(prepareWorkspace(home,parent,'copy',{research:true}),/重叠/)
  await assert.rejects(prepareWorkspace(home,parent,'copy'),/重叠/)
})

test('a failing project control blocks blind repair, without accepting the candidate',async t=>{
  const fail={status:'fail',exitCode:1}, pass={status:'pass',exitCode:0}
  assert.equal(projectBlockedOnBoth({project:{baseline:fail,candidate:fail}}),true)
  assert.equal(projectBlockedOnBoth({project:{baseline:pass,candidate:fail}}),false)
  assert.equal(projectBlockedOnBoth({project:{baseline:{...fail,exitCode:0},candidate:fail}}),false)
  assert.equal(projectBlockedOnBoth({project:{baseline:fail,candidate:fail},candidate:{status:'assertion'}}),false)
  const {home,root}=await fixture(t)
  await writeFile(join(root,'example.test.mjs'),"import assert from 'node:assert/strict'\nassert.fail('fixture')\n")
  commit(root)
  const task=await prepareWorkspace(home,root,'broken-control',{projectTest:'node'})
  await writeFile(join(task.path,'feature.mjs'),'export default 42\n')
  const result=await verifyWorkspace(task)
  assert.equal(result.passed,false)
  if(result.project.baseline.status==='unavailable') {
    assert.equal(result.status,'unverified')
    assert.ok(!process.env.THREADS_REQUIRE_ISOLATION)
    return
  }
  assert.equal(result.status,'failed')
  assert.equal(projectBlockedOnBoth(result),true)
  assert.match(result.reason,/原始版本和工作副本/)
})
