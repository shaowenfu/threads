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
  project:'深色模式',
  goal:'深色模式刷新后重置了。请一位成员想想可能原因，另一位帮我列回归用例。',
  followUp:'再考虑一下：开着两个标签页时，切换主题也要同步。',
  memberQuestion:'另一个标签页收到主题变化时，也要再写一遍偏好吗？',
  summaryRequest:'把修复思路和要检查的情况一起总结一下。',
  started:'Claude Code 在想刷新后重置的原因，Antigravity 在整理回归用例。',
  received:'可以。除了检查刷新后是否保留主题，也要检查另一个标签页会不会及时更新。',
  memberAnswer:'只更新另一个标签页的界面就行。把写入留给用户主动切换的那一刻，避免两个标签页互相重复写入。',
  summaryTitle:'让主题设置在刷新和跨标签时生效',
  summary:'- **刷新**　页面首次绘制前读取保存的主题。\n- **同步**　用户切换时保存偏好，其他标签页收到变化后更新界面。\n- **回归用例**　深色模式下刷新。双标签页里切换一次，观察另一个是否跟上。',
  scope:'只根据对话里的现象提出建议。',
  jobs:[
    {title:'主题为什么会重置？',goal:'给出主题刷新后重置的一个可能原因。',deliverable:'一个可尝试的修复思路。'},
    {title:'主题切换怎么测？',goal:'为刷新后主题重置整理少量回归用例。',deliverable:'两条可在浏览器里尝试的用例。'},
  ],
  results:[
    '可能只切换了页面里的状态。试试把主题偏好保存到本地存储，刷新时在首次绘制前读取。这样也能避免页面先闪成另一种主题。',
    '先切到深色再刷新，检查是不是仍为深色。再打开两个标签页，在第一个切回浅色，观察另一个是否同步更新。',
  ],
  progress:['在想主题偏好可能存在哪里','在整理刷新和双标签用例','在想另一个标签页怎样响应'],
  done:'两位成员都回了。一个建议保存主题偏好，另一个列了刷新和双标签用例。',
  label:'模拟模型',environment:'离线演示',
}

const en={
  project:'Dark mode',
  goal:'Dark mode resets on reload. Can one member suggest a cause and the other propose regression checks?',
  followUp:'One more thing. Theme changes should sync across two open tabs.',
  memberQuestion:'When another tab sees the theme change, should it save that preference again?',
  summaryRequest:'Sum up the possible fix and the checks we should try.',
  started:'Claude Code is thinking through the reset. Antigravity is drafting regression checks.',
  received:'I’ll include both reload persistence and whether the other tab updates after a change.',
  memberAnswer:'Just update the other tab’s UI. Write the preference when a user toggles the theme, so tabs don’t echo updates back and forth.',
  summaryTitle:'Keep the theme across reloads and tabs',
  summary:'- **Reload** — Read the saved theme before the first paint.\n- **Sync** — Save on a user toggle. Other tabs update when they see the change.\n- **Checks to try** — Reload in dark mode, then switch themes with two tabs open.',
  scope:'Make suggestions based on the behavior described in chat.',
  jobs:[
    {title:'Why does the theme reset?',goal:'Suggest a possible reason the theme resets on reload.',deliverable:'One potential fix to try.'},
    {title:'How can we check theme switching?',goal:'Suggest a couple of regression checks for theme settings.',deliverable:'Two cases to try in a browser.'},
  ],
  results:[
    'The toggle may only change in-memory state. Try saving the theme in local storage and loading it before the first paint. That can also prevent a flash of the wrong theme.',
    'Switch to dark mode and reload. It should stay dark. Then open two tabs, switch the first back to light, and check whether the other tab updates.',
  ],
  progress:['Thinking through where the theme preference might live','Drafting reload and two-tab checks','Thinking through how the other tab should react'],
  done:'Both members replied. One suggested saving the theme preference. The other proposed checks for reloads and two tabs.',
  label:'Simulated model',environment:'Offline demo',
}

export async function startDemo(english=false) {
  const scene=english?en:zh
  const {goal,followUp,memberQuestion,summaryRequest,started,received,memberAnswer,summaryTitle,results}=scene
  const finalAnswer='**'+summaryTitle+'**\n\n'+scene.summary
  // Dispatch requires a response description and criteria even for an ordinary
  // chat task. Use the same plain expectation for both fields.
  const jobs=scene.jobs.map((job,index)=>({...job,key:index?'checks':'cause',agent:index?'agy-cli':'claude-cli',
    mode:'review',model:'default',effort:'default',scope:scene.scope,acceptance:job.deliverable}))
  const home=await mkdtemp(join(tmpdir(),'threads-record-demo-'))
  const path=join(home,'theme-preference')
  await mkdir(path)
  const profileId=randomUUID()
  const dispatches=[]
  const gates=jobs.map(()=>Promise.withResolvers())
  function run(index) {
    return async (job,progress,signal,identify)=>{
      const sessionId=!job.resume && identify?randomUUID():job.sessionId
      identify?.(sessionId)
      dispatches.push({index,resume:job.resume,sessionId,model:job.model,effort:job.effort})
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
    await post('/api/action',{type:'editProject',projectId,path,name:scene.project,environment:scene.environment})
    await post('/api/lead',{type:'configure',projectId,version:0,expectedOwner:null,consent:true,
      config:{provider:provider.id,profileId,model,effort:'default',policy:'auto',maxParallel:2,
        agents:jobs.map(job=>job.agent),shareReports:false,shareMembers:false}})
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
