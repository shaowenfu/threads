// Explicit, paid opt-in only. Never pass a user repository, title or previous
// conversation. The first and second answers must contain unseen random data.
import {execFileSync} from 'node:child_process'
import {randomUUID,randomInt} from 'node:crypto'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {checkResearch,prepareWorkspace} from '../apps/web/src/task-workspace.ts'
import {researchPrompt} from '../apps/web/src/research-citations.ts'
import {runAgy,AgyFailure} from '../packages/adapters/src/agy-run.ts'
import {runClaude,ClaudeFailure} from '../packages/adapters/src/claude-cli.ts'
import {WorkspaceIsolationFailure} from '../packages/adapters/src/native-workspace.ts'

const agent=process.argv[3]
if(process.argv.length!==4 || process.argv[2]!=='--live-member' || !['agy','claude'].includes(agent)) {
  console.error('An explicit --live-member agy|claude is required. Runs two real turns on synthetic data.')
  process.exit(2)
}
const dir=await mkdtemp(join(tmpdir(),'research-member-'))
const repo=join(dir,'repo')
const result={agent,real:true,turns:[],ok:false}
const agy=agent==='agy'
let sessionId=randomUUID()
const quantities=[randomInt(1001,4999),randomInt(5001,9999)]
try {
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:repo,stdio:'ignore',env:{PATH:'/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:''}})
  await mkdir(join(repo,'src'),{recursive:true})
  const source=join(repo,'src/stock.js')
  const fields=['reserveUnits','maxIssueUnits']
  await writeFile(source,fields.map((field,n)=>'export const '+field+' = '+quantities[n]+';').join('\n')+'\n')
  git('init','-q')
  git('add','src/stock.js')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','Fixture')
  await writeFile(source,'// UNCOMMITTED_EXAMPLE\n')
  const ws=await prepareWorkspace(dir,repo,randomUUID(),{research:true})
  for(const [index,field] of fields.entries()) {
    await checkResearch(ws)
    const start=Date.now()
    const turn={resume:index>0,tools:0,matched:0,answered:false}
    result.turns.push(turn)
    const signal=AbortSignal.timeout(100_000)
    const job={execution:'research',path:ws.path,sessionId,resume:turn.resume,model:agy?'default':'sonnet',effort:agy?'default':'medium',
      text:researchPrompt(ws.base,'合成发料题。请仅用内置文件读取工具查看当前目录下的 src/stock.js，查明 '+field+
        ' 的具体值。只给出一行可核对的依据，格式为 src/stock.js:行号 | 文件内该行完整原文 。不要运行命令或修改。'),
      onUsage:u=>{turn.input=u.input;turn.output=u.output}}
    try {
      const progress=kind=>{if(kind==='tool') turn.tools++}
      turn.phase='member'
      const answer=agy?await runAgy(job,progress,signal,id=>{
        if(turn.resume && id!==sessionId) throw Error('Unexpected new conversation')
        sessionId=id
      }):await runClaude(job,progress,signal)
      turn.phase='check'
      const checked=await checkResearch(ws,answer)
      turn.phase='done'
      turn.answered=true
      turn.matched=checked.matched.length
      turn.mismatched=checked.mismatched
      turn.correct=answer.includes(String(quantities[index])) && !answer.includes('UNCOMMITTED_EXAMPLE') &&
        checked.matched.some(r=>r.path==='src/stock.js' && r.line===index+1) && !checked.mismatched && !checked.truncated
      if(!turn.correct) break
    } finally {turn.ms=Date.now()-start}
  }
  result.ok=result.turns.length===2 && result.turns.every(turn=>turn.correct)
} catch(error) {
  result.failure=error instanceof WorkspaceIsolationFailure?error.message:error instanceof AgyFailure?
    error.reason:error instanceof ClaudeFailure?error.message:'unconfirmed'
} finally {
  await rm(dir,{recursive:true,force:true})
}
console.log(JSON.stringify(result))
if(!result.ok) process.exitCode=1
