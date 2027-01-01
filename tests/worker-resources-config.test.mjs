import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {test} from 'node:test'
import {promisify} from 'node:util'

const run=promisify(execFile)
const repository=new URL('../',import.meta.url)

test('an automatically selected Claude worker passes through the synthetic MiniMax gateway configuration',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'threads-gateway-selection-'))
  t.after(()=>rm(folder,{force:true,recursive:true}))
  const profile=join(folder,'synthetic-settings.json')
  const binary=join(folder,'synthetic-claude.mjs')
  const driver=join(folder,'synthetic-driver.mjs')
  await writeFile(profile,JSON.stringify({env:{ANTHROPIC_MODEL:'MiniMax-M4'},effortLevel:'medium'}),{mode:0o600})
  await writeFile(binary,`#!${process.execPath}
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
const args=process.argv.slice(2)
const arg=name=>args.includes(name)?args[args.indexOf(name)+1]:undefined
assert.ok(arg('--settings'))
const profile=JSON.parse(await readFile(arg('--settings'),'utf8'))
const model=arg('--model')??profile.env.ANTHROPIC_MODEL
const effort=arg('--effort')??profile.effortLevel
const expectedModel=arg('--model')??'MiniMax-M4'
const expectedEffort=arg('--effort')??'medium'
const sessionId=arg('--session-id')
for await (const _chunk of process.stdin) { /* Only the synthetic prompt enters this process. */ }
assert.equal(model,expectedModel)
assert.equal(effort,expectedEffort)
console.log(JSON.stringify({type:'system',subtype:'init',session_id:sessionId}))
console.log(JSON.stringify({type:'result',subtype:'success',session_id:sessionId,result:model+' '+effort,
  usage:{input_tokens:12,output_tokens:5},modelUsage:{[model]:{inputTokens:12,outputTokens:5}}}))
`,{mode:0o700})
  await writeFile(driver,`
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {chooseWorker} from ${JSON.stringify(new URL('apps/web/src/worker-routing.ts',repository).href)}
import {settings} from ${JSON.stringify(new URL('apps/web/src/cli-tasks.ts',repository).href)}
import {executeClaude} from ${JSON.stringify(new URL('packages/adapters/src/claude-cli.ts',repository).href)}
const [binary,path]=process.argv.slice(2)
const allowed=['claude-cli']
const cases=[
  [{agent:'auto',difficulty:'complex',preference:'quality'},'MiniMax-M4','medium'],
  [{agent:'claude-cli',effort:'low'},'MiniMax-M4','low'],
  [{agent:'claude-cli',model:'MiniMax-M3'},'MiniMax-M3','medium'],
]
for(const [request,expectedModel,expectedEffort] of cases) {
  const selected=chooseWorker(request,allowed,{})
  assert.equal(selected.agent,'claude-cli')
  let usage
  const output=await executeClaude(binary,{
    ...settings(selected.model,selected.effort,selected.agent),path,execution:'review',
    sessionId:randomUUID(),resume:false,text:'Synthetic gateway selection on fixture data only.',
    onUsage:value=>{usage=value},
  },()=>{},new AbortController().signal)
  assert.equal(output,expectedModel+' '+expectedEffort)
  assert.deepEqual(usage,{model:expectedModel,input:12,output:5})
}
console.log('Verified the synthetic MiniMax gateway launch settings.')
`,{mode:0o600})
  // An empty child environment except for these fixture-owned inputs ensures
  // the demonstration subprocess cannot inherit any provider credentials.
  const {stdout}=await run(process.execPath,[driver,binary,folder],{
    cwd:folder,env:{HOME:folder,THREADS_CLAUDE_SETTINGS:profile,PATH:dirname(process.execPath)},timeout:8000,
  })
  assert.match(stdout,/Verified the synthetic MiniMax gateway launch settings/)
})
