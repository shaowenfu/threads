import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdir,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {createWorkbenchServer} from '../../apps/web/src/index.ts'

export const goal='创建 Issue 超时后重试，怎样避免重复建单？请两位成员并行评审接口规则和回归用例。'
export const followUp='再考虑两个请求同时到达。验收时要能查出到底创建了几条。'
export const memberQuestion='同一个请求键，重试时改了标题，应该覆盖原 Issue 吗？'
export const memberModel='MiniMax-M4'
export const memberEffort='default'
export const summaryRequest='把核对过的规则整理成一份回归清单。'
export const started='已并行派发两项评审。Claude Code 看 POST /issues 的幂等规则，Antigravity 设计重试和并发用例。'
export const received='会把并发提交单列一项。除了比对返回的 ID，还要检查数据库只新增一条 Issue。'
export const memberAnswer='不覆盖。建议返回 409，保留原标题。要创建另一个 Issue，请换一个请求键。'
export const summaryTitle='POST /issues · 回归清单'
export const finalAnswer='**'+summaryTitle+'**\n\n- **超时重试**　同键同内容，返回首次创建的 ID。\n- **并发提交**　同时发两次，核对 ID 相同，数据库只新增一条。\n- **标题冲突**　同键改标题，返回 409，原标题不变。\n\n以上是评审建议，尚未执行测试。'

const model='demo-coordinator'
const jobs=[
  {key:'rules',title:'评审幂等规则',agent:'claude-cli',
    goal:'评审 POST /issues 的请求去重规则。',deliverable:'说明请求键的范围和重试结果。',acceptance:'能区分同一请求和两次独立创建。'},
  {key:'cases',title:'设计回归用例',agent:'agy-cli',
    goal:'为 Issue 创建接口设计超时重试和并发用例。',deliverable:'列出请求顺序与预期结果。',acceptance:'能用返回的 ID 和新增记录数判断是否重复。'},
].map(job=>({...job,mode:'review',model:'default',effort:'default',scope:'只评审合成接口场景，不修改代码，不执行测试。'}))
const results=[
  '建议按项目、调用人和请求键去重。\n\n同键同内容重试时，返回原 Issue 的 ID。两个独立的创建请求各用一个新键。',
  '建议覆盖两种情况。\n\n1. 首次响应丢失后重试，核对 ID 相同。\n2. 同键同内容并发两次，等待两次返回后核对 ID 相同，且数据库只新增一条。',
]

export async function startDemo() {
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
        assert.ok(job.text.includes(memberQuestion))
        assert.equal(job.model,memberModel)
        assert.equal(job.effort,memberEffort)
        progress('agent','正在核对重试时标题变化的处理方式')
        job.onUsage?.({model:memberModel,input:113,output:37})
        await delay(650,undefined,{signal})
        return memberAnswer
      }
      progress('agent',index===0?'正在核对请求键和重试规则':'正在整理超时和并发用例')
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
      else if(last.role==='assistant') text='两份评审意见已交回，可在项目简报中逐项核验。'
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
        models:[{id:model,label:'模拟模型'}]}]}),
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
    await post('/api/action',{type:'editProject',projectId,path,name:'Issue API',environment:'离线演示'})
    const configured=await post('/api/lead',{type:'configure',projectId,version:0,expectedOwner:null,consent:true,
      config:{provider:provider.id,profileId,model,effort:'default',policy:'auto',maxParallel:2,
        agents:jobs.map(job=>job.agent),shareReports:false,shareMembers:false}})
    await post('/api/lead',{type:'saveGuide',projectId,version:configured.version,guideVersion:0,confirm:true,
      goal:'防止重试重复创建 Issue。',constraints:'只做文本评审，不改代码，不执行测试。',acceptance:'覆盖超时、并发和冲突，给出预期结果。'})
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
    return {origin,dispatches,until,close,release:()=>gates.forEach(gate=>gate.resolve())}
  } catch (error) {
    await close()
    throw error
  }
}
