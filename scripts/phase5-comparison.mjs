// Node.js 24, Linux. All arms have scripted decisions. --live-members
// additionally calls the chosen installed CLI for the three assigned roles.
// It never connects to an existing workbench, desktop session or lead account.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {cp,mkdir,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {parseArgs} from 'node:util'
import {AgyFailure,runAgy} from '../packages/adapters/src/agy-run.ts'
import {ClaudeFailure,runClaude} from '../packages/adapters/src/claude-cli.ts'
import {WorkspaceIsolationFailure} from '../packages/adapters/src/native-workspace.ts'
import {assignmentText} from '../packages/coordinator/src/commands.ts'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {git,makeRoot,seed as makeSeed} from './bench-workspace.mjs'
import {controls,evaluate} from './phase5-bench/candidate.mjs'
import {baselineFiles,requirementV1,requirementV2,solutionV2,targetFile} from './phase5-bench/fixture.mjs'

const arms=['builtin','serial','desktop-route']
const {values}=parseArgs({options:{'live-members':{type:'boolean'},reverse:{type:'boolean'},arm:{type:'string'},member:{type:'string',default:'claude'}}})
if(values.arm!==undefined && !arms.includes(values.arm)) throw Error('Unknown arm')
const live=!!values['live-members']
if(!['claude','agy'].includes(values.member)) throw Error('Unknown member')
const agy=values.member==='agy'
const provider='codex-subscription',model='fixture',agent=agy?'agy-cli':'claude-cli'
const noAccess='不得联网、访问凭据、改 Git、增加依赖、再派任务或访问其他目录。'
const start='调查原始代码，暂不动文件。'
const implement='规则更改了。依照现在固定的第二版规则实现，不沿用原来整单发料的约定。'
const verify='独立复核第二版实现，不修改任何文件。'
const roles={
  investigate:{key:'investigate',mode:'review',agent,title:'调查发料规则',
    goal:start+'\n'+requirementV1+'\n待核对的源码\n'+baselineFiles[targetFile],
    scope:'仅就所给源码分析。只读，不运行命令。'+noAccess,
    deliverable:'用 FIFO 或 PRIORITY 以及 PARTIAL 或 FULL 标注源码当前顺序和缺货处理。给出代码依据。',
    acceptance:'实际发料顺序与缺货策略均有依据。'},
  implement:{key:'implement',mode:'workspace',agent,title:'实现新发料规则',after:['investigate'],
    goal:implement+'\n'+requirementV2,scope:'仅改 '+targetFile+'。'+noAccess,
    deliverable:'源文件及测试结论。命令受限可使用 node --test，明确报告未运行的测试。',
    acceptance:'紧急单优先，同级稳定、部分缺货正确，公开测试通过。',projectTest:'node'},
  verify:{key:'verify',mode:'review',agent,title:'独立核对实际实现',after:['implement'],
    goal:verify+'\n'+requirementV2,scope:'仅用所给源码分析，不运行任何命令。'+noAccess,
    deliverable:'检查排序、部分发货和重复订单。在库存 x=4 时，先来 a 要 3 件、优先级 1，再来 b 要 2 件、优先级 7。按实际发货顺序在单独一行写出“第一个编号及数量-第二个编号及数量-short总缺货量”。只用字母、连字符和阿拉伯数字。若发现问题明确写 FAIL。',
    acceptance:'结论有代码依据和按顺序列出的数量。'}
}
const ids=r=>({id:r.id,messageId:r.messageId,taskVersion:r.version})
const conflict=fn=>assert.throws(fn,{status:409})
const reference=spec=>({name:'dispatch',callId:randomUUID(),arguments:JSON.stringify(spec)})
const forbidden=()=>{throw Error('Unexpected provider')}
const deny=()=>assert.fail('Unexpected benchmark path or scope')
async function runArm({root,seed,testPath},arm) {
  const builtIn=arm==='builtin',serial=arm==='serial'
  root=join(root,arm)
  const path=join(root,'project'),home=join(root,'home')
  await mkdir(root,{mode:0o700})
  await cp(seed,path,{recursive:true,errorOnExist:true,force:false})
  await mkdir(home,{mode:0o700})
  const privateMarker=randomUUID(),profileId=randomUUID(),sessionId=randomUUID()
  const began=performance.now(),ms=()=>Math.round(performance.now()-began)
  let runtime,store,cli,coordinatorId,projectId,stage,source,parked=false
  const activity=[],requests=[],visits=new Set(),reports=[],hold=Promise.withResolvers()
  const startCall=reference(roles.investigate),plan=new Map([[start,[startCall]],[implement,[reference(roles.implement)]]])
  const summary={arm,agent,realMembers:live,simulatedOwner:true,simulatedResident:true,manualInterventions:0,
    scriptedApprovals:0,scriptedVerdicts:0,ownerRequests:0,restarts:0,activity}
  const messages=new Map()
  function privacy(text) {
    if(text.includes(privateMarker)||text.includes('safe-integer stock is neither rounded nor wrapped')) deny()
  }
  // Keep the first model turn open *after* dispatch. The process is then
  // stopped before its next response. A committed dispatch must be found.
  const fake={id:provider,async *streamTurn({messages:items,tools}) {
    summary.ownerRequests++
    privacy(JSON.stringify(items))
    const last=items.at(-1)
    if(last.callId===startCall.callId) {parked=true;await hold.promise}
    if(last.role==='user') requests.push(last.text)
    if(last.role==='assistant') {
      assert.deepEqual(tools.map(t=>t.name),['inspect'])
      const events=JSON.parse(last.text.slice(last.text.indexOf('[',1)))
      reports.push(...events)
    }
    const toolCalls=last.role==='user'?plan.get(last.text)??[]:[]
    yield {type:'completed',actualModel:model,responseId:randomUUID(),continuation:{},toolCalls,
      text:toolCalls.length?'':'已核对当前任务记录。'}
  }}
  const accounts={state:()=>({accounts:[{provider,profileId,status:'ready',canInfer:true,models:[{id:model}]}]}),
    provider:(p,id)=>p===provider && id===profileId?fake:undefined}

  async function member(task,progress,signal,identify) {
    const where=task.execution==='workspace'
      ?join(home,'task-workspaces',createHash('sha256').update(task.threadId).digest('hex'),'work'):path
    if(await realpath(task.path)!==where || task.provider!==agent || task.projectId!==projectId) return deny()
    privacy(task.text)
    if(visits.has(task.messageId)) throw Error('Repeated dispatch or unexpected repair turn')
    visits.add(task.messageId)
    const entry={role:stage,startedMs:ms(),resumed:task.resume}
    activity.push(entry)
    const context=stage==='verify' && builtIn?JSON.parse(task.text.split('\n').at(-1)):null
    const prompt=context?.task??task.text
    if(!prompt.includes(roles[stage].goal)) return deny()
    if(stage!=='investigate' && prompt.includes(requirementV1)) return deny()
    if(stage==='verify' && (context?context.sharedContext?.body!==source:!prompt.includes(source))) return deny()
    try {
      if(live) {
        console.error(arm+' '+stage+' started')
        try {
          const run=agy?runAgy:runClaude
          return await run(task,(kind,text)=>{
            if(kind==='agent') entry.acknowledged=true
            progress(kind,text)
          },signal,identify)
        } catch(error) {
          // Never copy CLI stderr, tool input or native replies into diagnostics.
          entry.failure=error instanceof AgyFailure?error.reason:error instanceof ClaudeFailure?'rejected':error instanceof WorkspaceIsolationFailure?'isolation':
            signal.aborted?'cancelled':'unconfirmed'
          throw error
        }
      }
      if(agy) identify(task.resume?task.sessionId:randomUUID())
      progress('agent','Synthetic member')
      if(stage==='investigate') return 'FIFO PARTIAL. 原顺序遍历并用 Math.min 发放。'
      if(stage==='implement') {
        assert.equal(task.execution,'workspace')
        await writeFile(join(where,targetFile),solutionV2)
        return '按优先级排列后发放。'
      }
      return 'b2-a2-short1。排序后逐笔扣减，a 少一件。'
    } finally {entry.endedMs=ms()}
  }
  const changed=()=>runtime?.kick()
  function open() {
    store=openWorkbench(home)
    store.cli.recover()
    cli=createCliRunner(store.cli,agy?forbidden:member,changed,agy?member:forbidden,forbidden)
    if(builtIn) {
      runtime=createLeadRuntime(store,cli,accounts,changed)
      runtime.start()
    }
  }
  function close() {runtime?.close();cli.close();store.close()}
  function restart() {close();open();summary.restarts++}
  const direct=(type,fields,checked)=>store.action(readRequest({requestId:randomUUID(),type,projectId,...fields}),checked).id
  const view=()=>store.lead.view(projectId)
  const act=(type,fields)=>runtime.action({type,requestId:randomUUID(),projectId,
    version:store.lead.get(projectId)?.version??0,...fields})
  const card=key=>view().orders.find(r=>r.key===key)
  const pin=(constraints,guideVersion)=>act('saveGuide',{guideVersion,confirm:true,goal:'单仓发料',
    constraints,acceptance:'独立核对顺序、数量、剩余库存和重复订单。'})
  const approve=key=>{act('approve',{ids:[card(key).id]});summary.scriptedApprovals++}
  async function until(fn,label) {
    const expiry=performance.now()+(live?900000:90000)
    while(!fn()) {
      if(performance.now()>expiry) throw Error('Timed out during '+label)
      await wait(live?50:10)
    }
  }
  async function waitCard(key,state) {
    await until(()=>{
      const row=card(key)
      if(row?.status===state) return true
      if(row && ['unknown','failed','stale','cancelled'].includes(row.status)) throw Error('Card '+key+' '+row.status)
      return false
    },key+' '+state)
    return card(key)
  }
  function dispatch(spec,threadId) {
    const params={requestId:randomUUID(),coordinatorId,text:assignmentText(spec),
      ...(threadId?{threadId}:{title:spec.title,provider:agent,model:agy?'default':'sonnet',effort:agy?'default':'medium',
        execution:serial?'workspace':spec.mode,...(serial||spec.projectTest?{projectTest:'node'}:{})})}
    const send=()=>cli.request(threadId?'follow':'start',params)
    return {receipt:send(),repeat:send}
  }
  async function delivered(receipt) {
    const result=()=>store.result(coordinatorId,receipt.messageId)
    await until(()=>result()?.delivery!=='running','delivery '+stage)
    const row=result()
    if(row.delivery!=='answered' || !row.reply) throw Error('No usable '+stage+' delivery ('+row.delivery+')')
    assert.ok(!row.stale)
    const {usage}=store.cli.jobs.read({coordinatorId,messageId:receipt.messageId})
    const entry=activity.find(x=>x.role===stage)
    assert.ok(entry)
    entry.usage=usage??null
    entry.returnedMs=ms()
    messages.set(stage,receipt)
    if(builtIn) await waitCard(stage,'review')
    return row.reply
  }
  function verdict(ok) {
    if(!builtIn) return
    const row=card(stage)
    act('review',{...ids(row),verdict:ok?'accept':'return',text:ok?'合成案例已满足本步检查项。':'本步核对未通过。'})
    summary.scriptedVerdicts++
  }
  open()
  try {
    projectId=store.state().projects[0].id
    direct('editProject',{name:'Synthetic parts allocation',path})
    const threadId=direct('inviteMember',{provider:'antigravity',sessionId},
      {path,session:{id:sessionId,name:'Synthetic day shift'}})
    const resident={provider:'antigravity',threadId,sessionId}
    const sendResident=text=>direct('sendThread',{...resident,text,mode:'queue'})
    sendResident(privateMarker)
    const pending=()=>store.pending().find(d=>d.sessionId===sessionId)
    assert.ok(store.update(store.claim(pending()),{delivery:'answered',reply:privateMarker}))
    const offline='请按原来的规则复查。'
    const lost='联系白班复查，暂不进行其他工作。'
    if(builtIn) {
      act('configure',{expectedOwner:null,consent:true,config:{provider,profileId,model,effort:'default',maxParallel:2,
        agents:[agent],policy:'auto',shareReports:true,shareMembers:true,shareDetails:true,shareSources:true,residents:[resident]}})
      coordinatorId=store.lead.get(projectId).owner
      direct('setMode',{mode:'work'})
      pin(requirementV1,0)
      plan.set(lost,[reference({key:'offline',title:'白班复查',mode:'desktop',agent:resident.provider,member:threadId,
        goal:offline,scope:'合成数据',acceptance:'核对已知情况',deliverable:'简要反馈'})])
      act('send',{text:lost})
      await waitCard('offline','suggested')
      approve('offline')
      await waitCard('offline','scheduled')
    } else {
      coordinatorId=randomUUID()
      direct('bindCoordinator',{sessionId:coordinatorId},{path,session:{id:coordinatorId,name:'Synthetic route owner'}})
      direct('setMode',{mode:'work'})
      sendResident(offline)
    }
    const undelivered=pending()
    assert.equal(undelivered.delivery,'scheduled')
    stage='investigate'
    let analysis
    if(builtIn) {
      const {id}=act('send',{text:start})
      await until(()=>parked,'commit boundary')
      const first=await waitCard(stage,'review')
      analysis=await delivered(first)
      restart()
      hold.resolve()
      assert.equal(view().turns.find(t=>t.id===id).status,'unknown')
      conflict(()=>act('retryTurn',{id,confirm:true}))
      const recovery=act('reconcileTurn',{id,confirm:true})
      await until(()=>view().turns.some(t=>t.id===recovery.id && t.status==='completed'),'reconciliation')
      assert.ok(reports.some(e=>e.kind==='recovery' && e.effects[0].orderId===first.id))
      assert.equal(card(stage).messageId,first.messageId)
      assert.equal(requests.filter(i=>i===start).length,1)
      summary.recovered='read-only'
    } else {
      const first=dispatch(roles.investigate)
      analysis=await delivered(first.receipt)
      restart()
      assert.deepEqual(first.repeat(),first.receipt)
      summary.recovered='same-request-id'
    }
    summary.analysis=/\bFIFO\b/iu.test(analysis) && /\bPARTIAL\b/iu.test(analysis)
    verdict(summary.analysis)
    if(!summary.analysis) throw Error('The original implementation was not correctly identified')
    stage='implement'
    let implementation
    if(builtIn) {
      pin(requirementV2,1)
      assert.equal(card('offline').status,'withdrawn')
      act('send',{text:implement})
      await waitCard(stage,'suggested')
      approve(stage)
      await until(()=>card(stage)?.status==='queued' && card(stage)?.reason?.includes('investigate'),'outdated basis')
      assert.equal(visits.size,1)
      const again={...ids(card('investigate')),confirm:true}
      conflict(()=>act('confirmBasis',{...again,guideVersion:1}))
      act('confirmBasis',{...again,guideVersion:2})
      summary.recheckedAfterRevision=true
      implementation=await waitCard(stage,'review')
    } else {
      direct('cancelCoordinator',{messageId:undelivered.messageId})
      const follow=serial?messages.get('investigate').threadId:undefined
      implementation=dispatch(roles.implement,follow).receipt
    }
    assert.equal(store.claim(undelivered,runtime?.readyToDispatch),undefined)
    assert.equal(pending(),undefined)
    summary.unclaimedWithdrawn=true
    await delivered(implementation)
    const reviewed=await evaluate({root,seed,testPath,jobs:store.cli.jobs,coordinatorId,messageId:implementation.messageId})
    source=reviewed.source.trim()
    summary.candidate=reviewed.result
    verdict(reviewed.result.passed)
    if(!reviewed.result.passed) return {...summary,passed:false}
    stage='verify'
    let review
    if(builtIn) {
      const name='本次候选实现'
      const saved=act('saveSource',{name,text:source,sourceVersion:0,confirm:true})
      const actual=act('readSource',{name,sourceVersion:saved.sourceVersion})
      assert.equal(actual.text,source)
      plan.set(verify,[reference({...roles.verify,context:{name,version:saved.sourceVersion}})])
      act('send',{text:verify})
      await waitCard(stage,'suggested')
      approve(stage)
      review=await waitCard(stage,'review')
    } else {
      const goal=roles.verify.goal+'\n候选源码\n'+source
      review=dispatch({...roles.verify,goal},serial?implementation.threadId:undefined).receipt
    }
    const answer=await delivered(review)
    summary.checkedExample=/\bb2\s*-\s*a2\s*-\s*short\s*1(?!\d)/iu.test(answer) && !/\bFAIL\b/u.test(answer)
    verdict(summary.checkedExample)
    if(builtIn) {
      await until(()=>view().turns.every(t=>!['running','queued'].includes(t.status)),'remaining reports')
      const expected=['withdrawn','accepted','accepted',summary.checkedExample?'accepted':'returned']
      assert.deepEqual(view().orders.map(r=>r.status),expected)
      assert.equal(new Set(reports.map(e=>e.eventId)).size,reports.length)
      summary.reportEvents=reports.length
    } else if(serial) {
      // The review member can still write to its *own* isolated copy.
      // Never silently accept a different patch than the one just tested.
      const patch=id=>store.cli.jobs.patch(id)
      assert.ok((await patch(review.messageId)).equals(await patch(implementation.messageId)))
    }
    assert.equal(git(path,'status','--porcelain'),'')
    assert.equal(await readFile(join(path,targetFile),'utf8'),baselineFiles[targetFile])
    summary.members=new Set([...messages.values()].map(receipt=>receipt.threadId)).size
    assert.equal(summary.members,serial?1:3)
    assert.equal(visits.size,3)
    assert.equal(activity.length,3)
    return {...summary,passed:summary.checkedExample,totalMs:ms()}
  } catch(error) {
    if(!live) throw error
    // Keep independent arms runnable after a single provider/worker failure.
    const failure=error instanceof assert.AssertionError?'assertion':
      /^(No usable (investigate|implement|verify) delivery|Card \w+ (failed|cancelled|unknown))/.test(error.message)?'delivery':
      error.message.startsWith('Timed out')?'timeout':'incomplete'
    return {...summary,stage,failure,passed:false,totalMs:ms()}
  } finally {hold.resolve();close()}
}

const root=await makeRoot()
try {
  const seed=await makeSeed(root,baselineFiles,'Synthetic allocation baseline')
  const {testPath,control}=await controls(root,seed)
  console.log(JSON.stringify({baseline:git(seed,'rev-parse','HEAD').slice(0,12),control}))
  const selected=values.arm?[values.arm]:arms
  for(const arm of values.reverse?selected.reverse():selected) {
    const result=await runArm({root,seed,testPath},arm)
    console.log(JSON.stringify(result))
    if(!result.passed) process.exitCode=1
  }
} finally {await rm(root,{recursive:true,force:true})}
