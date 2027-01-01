import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {lstat,mkdir,mkdtemp,realpath,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,isAbsolute,join} from 'node:path'
import {runWorkspaceTest} from '../apps/web/src/task-workspace-test.ts'

const gitEnvironment={PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0',GIT_AUTHOR_NAME:'Threads benchmark',GIT_AUTHOR_EMAIL:'benchmark@example.invalid',
  GIT_COMMITTER_NAME:'Threads benchmark',GIT_COMMITTER_EMAIL:'benchmark@example.invalid',
  GIT_AUTHOR_DATE:'2026-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-01-01T00:00:00Z'}

export function git(path,...args) {
  return execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{
    cwd:path,env:gitEnvironment,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:10000,
  }).trim()
}

export async function makeRoot() {
  const root=await mkdtemp(join(await realpath(tmpdir()),'threads-member-benchmark-'))
  const info=await lstat(root)
  if (!info.isDirectory() || info.uid!==process.getuid?.() || (info.mode&0o077)) throw Error('需要当前用户独占的测试目录。')
  return root
}

export async function seed(root,files,message) {
  const path=join(root,'baseline')
  await mkdir(path,{mode:0o700})
  for (const [file,text] of Object.entries(files)) {
    assert.ok(file && !isAbsolute(file) && !file.split('/').some(part=>part==='..' || part==='.git'), 'invalid baseline path')
    const target=join(path,file)
    await mkdir(dirname(target),{recursive:true,mode:0o700})
    await writeFile(target,text,{flag:'wx',mode:0o600})
  }
  git(path,'init','--quiet','--template=','--initial-branch=main','--object-format=sha1')
  git(path,'add','--all')
  git(path,'commit','--quiet','-m',message)
  assert.equal(git(path,'remote'),'', 'synthetic Git repository must have no remote')
  return path
}

export function testSummary(result) {
  if (!result) return
  const counts={}
  for (const key of ['tests','pass','fail','skipped','todo']) {
    const count=result.detail.match(new RegExp(`^# ${key} (\\d+)$`,'mu'))?.[1]
    if (count!==undefined) counts[key]=Number(count)
  }
  return {status:result.status,...counts}
}

export async function replay(path,script) {
  await writeFile(join(path,'.threads-acceptance.mjs'),'',{flag:'wx',mode:0o600})
  const acceptance=await runWorkspaceTest(path,'acceptance',script)
  const authored=await runWorkspaceTest(path,'node')
  return {acceptance,authored}
}
