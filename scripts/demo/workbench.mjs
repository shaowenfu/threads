import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdir,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {createWorkbenchServer} from '../../apps/web/src/index.ts'

export const memberModel='MiniMax-M4'
export const memberEffort='default'
const model='demo-coordinator'

const zh={
  goal:'创建 Issue 超时后重试，怎样避免重复建单？请两位成员并行评审接口规则和回归用例。',
  followUp:'再考虑两个请求同时到达。验收时要能查出到底创建了几条。',
  memberQuestion:'同一个请求键，重试时改了标题，应该覆盖原 Issue 吗？',
  summaryRequest:'把核对过的规则整理成一份回归清单。',
  started:'已并行派发两项评审。Claude Code 看 POST /issues 的幂等规则，Antigravity 设计重试和并发用例。',
  received:'会把并发提交单列一项。除了比对返回的 ID，还要检查数据库只新增一条 Issue。',
  memberAnswer:'不覆盖。建议返回 409，保留原标题。要创建另一个 Issue，请换一个请求键。',
  summaryTitle:'POST /issues · 回归清单',
  summary:'- **超时重试**　同键同内容，返回首次创建的 ID。\n- **并发提交**　同时发两次，核对 ID 相同，数据库只新增一条。\n- **标题冲突**　同键改标题，返回 409，原标题不变。\n\n以上是评审建议，尚未执行测试。',
  scope:'只评审合成接口场景，不修改代码，不执行测试。',
  jobs:[
    {title:'评审幂等规则',goal:'评审 POST /issues 的请求去重规则。',deliverable:'说明请求键的范围和重试结果。',acceptance:'能区分同一请求和两次独立创建。'},
    {title:'设计回归用例',goal:'为 Issue 创建接口设计超时重试和并发用例。',deliverable:'列出请求顺序与预期结果。',acceptance:'能用返回的 ID 和新增记录数判断是否重复。'},
  ],
  results:[
    '建议按项目、调用人和请求键去重。\n\n同键同内容重试时，返回原 Issue 的 ID。两个独立的创建请求各用一个新键。',
    '建议覆盖两种情况。\n\n1. 首次响应丢失后重试，核对 ID 相同。\n2. 同键同内容并发两次，等待两次返回后核对 ID 相同，且数据库只新增一条。',
  ],
  progress:['正在核对请求键和重试规则','正在整理超时和并发用例','正在核对重试时标题变化的处理方式'],
  done:'两份评审意见已交回，可在项目简报中逐项核验。',
  label:'模拟模型',environment:'离线演示',
  guide:{goal:'防止重试重复创建 Issue。',constraints:'只做文本评审，不改代码，不执行测试。',acceptance:'覆盖超时、并发和冲突，给出预期结果。'},
}

const en={
  goal:'Can retries create duplicate issues? Review the API and test plan in parallel.',
  followUp:'Include simultaneous requests. How do we count new issues?',
  memberQuestion:'What if I reuse the key but change the title? Should that overwrite the issue?',
  summaryRequest:'Turn the two reviews into a regression checklist.',
  started:'Claude Code is reviewing POST /issues. Antigravity is drafting regression tests.',
  received:'I’ll check for matching IDs and exactly one new row in the database.',
  memberAnswer:'No. Return 409 and keep the original title. To create a separate issue, use a new key.',
  summaryTitle:'POST /issues · Regression checklist',
  summary:'- **Timeout** — Retry with the same key and body. Expect the original ID.\n- **Concurrent requests** — Send both at once. Expect the same ID and one new row.\n- **Changed title** — Reuse the key. Expect 409 and no change to the title.\n\nProposed checks only. No tests have run.',
  scope:'Review this example only. Do not edit code or run tests.',
  jobs:[
    {title:'Review retry rules',goal:'Review idempotency for POST /issues.',deliverable:'Define key scope and retry behavior.',acceptance:'Distinguish a retry from a new issue.'},
    {title:'Draft regression tests',goal:'Cover timeouts and concurrent requests.',deliverable:'List requests and expected results.',acceptance:'Check response IDs and the number of new rows.'},
  ],
  results:[
    'Scope the idempotency key to the project and caller.\n\nA retry with the same key and body should return the original issue ID. Use a fresh key for a new issue.',
    '1. Drop the first response, then retry. Expect the original ID.\n2. Send two concurrent requests with the same key and body. Expect matching IDs and one new row.',
  ],
  progress:['Reviewing key scope and retries','Planning timeout and concurrency checks','Checking what happens when a retry changes the title'],
  done:'Both reviews are ready in the project brief.',
  label:'Simulated model',environment:'Offline demo',
  guide:{goal:'Prevent duplicate issues on retry.',constraints:'Review only. Do not edit code or run tests.',acceptance:'Specify expected results for timeouts, concurrent requests and conflicts.'},
}

export async function startDemo(english=false) {
  const scene=english?en:zh
  const {goal,followUp,memberQuestion,summaryRequest,started,received,memberAnswer,summaryTitle,results}=scene
  const finalAnswer='**'+summaryTitle+'**\n\n'+scene.summary
  const jobs=scene.jobs.map((job,index)=>({...job,key:index?'cases':'rules',agent:index?'agy-cli':'claude-cli',
    mode:'review',model:'default',effort:'default',scope:scene.scope}))
  const home=await mkdtemp(join(tmpdir(),'threads-record-demo-'))
  const path=join(home,'issue-api')
  await mkdir(path)
  const profileId=randomUUID()
  const dispatches=[]
  const gates=jobs.map(()=>Promise.withResolvers())
  function run(index) {
    return async (job,progress,signal,identify)=>{
      identify?.(job.resume?job.sessionId:randomUUID())
      dispatches.push({index,resume:job.resume,sessionId:job.sessionId,model:job.model,effort:job.effort})
      if (job.resume) {
        assert.equal(index,0)
        assert.ok(job.sessionId)
        assert.equal(job.sessionId,dispatches.find(item=>item.index===0 && !item.resume)?.sessionId)
        assert.ok(job.text.includes(memberQuestion))
        assert.equal(job.model,memberModel)
        assert.equal(job.effort,memberEffort)
        progress('agent',scene.progress[2])
        job.onUsage?.({model:memberModel,input:113,output:37})
        await delay(650,undefined,{signal})
        return memberAnswer
      }
      progress('agent',scene.progress[index])
      await gates[index].promise
      signal.throwIfAborted()
      return results[index]
    }
  }
  const provider={
    id:'openrouter',
    async *streamTurn(turn) {
      const last=turn.messages.at(-1)
      let text
      let toolCalls=[]
      if(last.type==='tool_result') text=started
      else if(last.role==='assistant') text=scene.done
      else if(last.text===goal) toolCalls=jobs.map(job=>({callId:randomUUID(),name:'dispatch',arguments:JSON.stringify(job)}))
      else if(last.text===followUp) text=received
      else if(last.text===summaryRequest) text=finalAnswer
      else assert.fail('Unexpected synthetic Coordinator input')
      await delay(280,undefined,{signal:turn.signal})
      yield {type:'completed',responseId:randomUUID(),actualModel:model,continuation:{},toolCalls,text:text??''}
    },
  }
  // The recording has no account configuration, including settings the
  // invoking shell may normally supply to Claude Code.
  delete process.env.THREADS_CLAUDE_SETTINGS
  const app=createWorkbenchServer(home,join(home,'unused-codex.sock'),{dir:join(home,'empty-registry')},
    {claudeProjects:join(home,'empty-claude'),antigravityBrain:join(home,'empty-agy')},
    run(0),run(1),()=>({
      state:()=>({accounts:[{provider:provider.id,profileId,status:'ready',canInfer:true,
        models:[{id:model,label:scene.label}]}]}),
      provider:(name,profile)=>name===provider.id && profile===profileId?provider:undefined,
      close() {},
    }))
  async function close() {
    gates.forEach(gate=>gate.resolve())
    const closed=once(app.server,'close')
    app.close()
    await closed
    await rm(home,{recursive:true,force:true})
  }
  try {
    app.server.listen(0,'127.0.0.1')
    await once(app.server,'listening')
    const origin='http://127.0.0.1:'+app.server.address().port
    const project=async()=>(await (await fetch(origin+'/api/state')).json()).projects[0]
    async function post(route,input) {
      const response=await fetch(origin+route,{method:'POST',
        headers:{Origin:origin,'Content-Type':'application/json'},
        body:JSON.stringify({requestId:randomUUID(),...input})})
      const value=await response.json()
      assert.equal(response.status,200,value.error)
      return value
    }
    await fetch(origin+'/api/lead/accounts')
    const {id:projectId}=await project()
    await post('/api/action',{type:'editProject',projectId,path,name:'Issue API',environment:scene.environment})
    const configured=await post('/api/lead',{type:'configure',projectId,version:0,expectedOwner:null,consent:true,
      config:{provider:provider.id,profileId,model,effort:'default',policy:'auto',maxParallel:2,
        agents:jobs.map(job=>job.agent),shareReports:false,shareMembers:false}})
    await post('/api/lead',{type:'saveGuide',projectId,version:configured.version,guideVersion:0,confirm:true,...scene.guide})
    async function until(condition,label) {
      const end=Date.now()+6000
      let current
      while(Date.now()<end) {
        current=await project()
        const problem=current.coordination?.turns.find(turn=>turn.error)
        assert.ok(!problem,problem?.error?.message)
        if(condition(current)) return current
        await delay(45)
      }
      assert.fail('Timed out waiting for '+label+' '+JSON.stringify({
        turns:current?.coordination?.turns.map(turn=>[turn.status,turn.input,turn.error?.code]),
        orders:current?.coordination?.orders.map(order=>[order.key,order.status,order.reason]),
        dispatches,
      }))
    }
    return {origin,dispatches,until,close,scene,finalAnswer,release:()=>gates.forEach(gate=>gate.resolve())}
  } catch (error) {
    await close()
    throw error
  }
}
