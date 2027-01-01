import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

const provider='codex-subscription'
const picture='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFz0AAAAASUVORK5CYII='
const job=(key,extra={})=>({
  key,title:key,agent:'codex-cli',mode:'review',goal:'Review '+key,scope:'Synthetic text only.',
  deliverable:'A short report.',acceptance:'Give a supported finding.',...extra,
})
const tool=(name,args)=>({name,callId:randomUUID(),arguments:JSON.stringify(args)})
const reviewArgs=row=>({id:row.id,messageId:row.messageId,taskVersion:row.currentVersion})

function fixture(t,{duplicate=false,deferAssessment=false,shareSources=false,deferIteratorClose=false,expire=false}={}) {
  const home=mkdtempSync(join(tmpdir(),'threads-automatic-review-boundaries-'))
  const store=openWorkbench(home)
  const projectId=store.state().projects[0].id
  const profileId=randomUUID(), model='fixture'
  const workers=new Map(), plans=new Map(), calls=[], assessed=[]
  const reportCompletion=Promise.withResolvers()
  const lease=new AbortController()
  let runtime, changes=0, staged=false, closing=false
  function changed() {
    changes++
    runtime.kick()
  }
  function run(task,progress,signal,identify) {
    identify(task.resume?task.sessionId:randomUUID())
    progress('agent','Synthetic worker')
    const gate=Promise.withResolvers()
    workers.set(task.messageId,{task,reply:gate.resolve})
    signal.addEventListener('abort',()=>{task.onStopped?.();gate.resolve('Stopped.')},{once:true})
    return gate.promise
  }
  const cli=createCliRunner(store.cli,run,changed,run,run)
  const simulated={
    id:provider,sessionSignal:lease.signal,
    async *streamTurn({messages,tools}) {
      const last=messages.at(-1)
      calls.push(messages.slice())
      if(expire) {
        lease.abort()
        yield {type:'failed',error:{code:'auth_invalid',message:'Authorization expired.'}}
        return
      }
      const assessmentContinuation=last.type==='tool_result' && JSON.parse(last.output).status==='staged'
      if(deferAssessment && assessmentContinuation) {
        staged=true
        await reportCompletion.promise
      }
      const dispatches=last.role==='user'?(plans.get(last.text)??[]).map(spec=>tool('dispatch',spec)):[]
      const eligible=last.type!=='tool_result' && tools.find(item=>item.name==='assess')?.inputSchema.properties.messageId.enum
      const decisions=eligible?eligible.flatMap(messageId=>{
        assessed.push(messageId)
        const args={messageId,verdict:'accept',evidence:'Checked the synthetic result against the requirements.'}
        return duplicate?[tool('assess',args),tool('assess',args)]:[tool('assess',args)]
      }):[]
      const toolCalls=[...dispatches,...decisions]
      yield {type:'completed',responseId:randomUUID(),actualModel:model,continuation:{},toolCalls,
        text:toolCalls.length?'':'Recorded synthetic status.'}
      if(deferIteratorClose && assessmentContinuation) {
        closing=true
        await reportCompletion.promise
      }
    },
  }
  runtime=createLeadRuntime(store,cli,{
    state:()=>({accounts:lease.signal.aborted?[]:[{provider,profileId,canInfer:true,status:'ready',models:[{id:model,label:model,imageInput:true}]}]}),
    provider:(p,id)=>p===provider && id===profileId && !lease.signal.aborted?simulated:undefined,
  },changed)
  t.after(()=>{
    reportCompletion.resolve()
    runtime.close()
    cli.close()
    store.close()
    rmSync(home,{recursive:true,force:true})
  })
  runtime.start()
  const action=(type,fields={})=>runtime.action({type,projectId,requestId:randomUUID(),version:store.lead.get(projectId)?.version??0,...fields})
  action('configure',{expectedOwner:null,consent:true,config:{
    provider,profileId,model,effort:'default',agents:['codex-cli'],maxParallel:1,policy:'cli',
    shareReports:false,shareMembers:shareSources,shareDetails:true,shareSources,autoReview:true,
  }})
  const view=()=>store.lead.view(projectId)
  const order=key=>view().orders.find(o=>o.key===key)
  async function settle() {
    for(let pass=0;pass<100;pass++) {
      const before=changes
      runtime.kick()
      await tick()
      if(before===changes) return view()
    }
    assert.fail('Scheduler did not settle')
  }
  async function submit(jobs,withPicture=false) {
    const text='Synthetic task group '+plans.size
    plans.set(text,jobs)
    action('send',{text,...(withPicture?{pictures:[picture]}:{})})
    await settle()
  }
  const reply=(key,text='The synthetic reference contains the required value.')=>workers.get(order(key).messageId).reply(text)
  function answerQuestion(key,text,result) {
    const row=order(key)
    const project=store.state().projects[0]
    const thread=project.threads.find(item=>item.id===row.threadId)
    const question=project.messages.find(m=>m.threadId===thread.id && m.questionOpen)
    assert.ok(question)
    const pending=store.action(readRequest({type:'sendMemberChat',requestId:randomUUID(),projectId,
      threadId:thread.id,sessionId:thread.sessionId,questionId:question.id,text}))
    cli.drain()
    const turn=workers.get(pending.id)
    assert.equal(turn.task.resume,true)
    assert.equal(turn.task.sessionId,thread.sessionId)
    turn.reply(result)
  }
  return {action,view,order,settle,submit,reply,answerQuestion,workers,calls,assessed,
    staged:()=>staged,completeAssessment:reportCompletion.resolve,
    closing:()=>closing,revokeAccount:()=>{lease.abort();changed()}}
}

test('a private member-question continuation supplies status only and cannot unlock automatic acceptance',async t=>{
  const f=fixture(t)
  await f.submit([job('question'),job('dependent',{after:['question']})])
  const first=f.order('question')
  const privateQuestion='【待回复】私下问用户选哪一份样例？'
  const privateAnswer='选择只在成员对话里共享的样例甲。'
  const privateResult='已按私下选择核对，样例甲的字段和值如下。'
  f.reply('question',privateQuestion)
  await f.settle()
  assert.equal(f.order('question').status,'waiting_user')
  f.answerQuestion('question',privateAnswer,privateResult)
  await f.settle()
  const requests=JSON.stringify(f.calls)
  for(const marker of [privateQuestion,privateAnswer,privateResult]) assert.ok(!requests.includes(marker))
  assert.equal(f.order('question').messageId,first.messageId)
  assert.equal(f.order('dependent').status,'queued')
  assert.equal(f.order('question').status,'review')
  assert.deepEqual(f.assessed,[])
})

test('a started descendant cannot be auto-accepted after a prerequisite is revised without a replacement run',async t=>{
  const f=fixture(t)
  await f.submit([job('prerequisite'),job('child',{after:['prerequisite']}),job('grandchild',{after:['child']})])
  f.reply('prerequisite')
  await f.settle()
  const original=f.order('prerequisite')
  assert.equal(original.status,'accepted')
  assert.equal(f.order('child').status,'running')
  f.action('revise',{...reviewArgs(original),text:'Check the revised synthetic requirements.'})
  await f.settle()
  assert.equal(f.order('prerequisite').status,'stale')
  assert.equal(f.order('prerequisite').id,original.id)
  f.reply('child')
  await f.settle()
  assert.equal(f.order('grandchild').status,'queued')
  assert.equal(f.order('child').status,'review')
  assert.deepEqual(f.assessed,[original.messageId])
})

for(const hasPicture of [false,true]) {
  test('a manually launched '+(hasPicture?'image-derived':'explicitly held')+' task still requires human acceptance',async t=>{
    const f=fixture(t)
    await f.submit([job('protected',hasPicture?{}:{requireApproval:true}),job('secondary',{after:['protected']})],hasPicture)
    assert.equal(f.order('protected').status,'suggested')
    assert.equal(f.workers.size,0)
    f.action('approve',{ids:[f.order('protected').id],confirm:true})
    await f.settle()
    assert.equal(f.order('protected').status,'running')
    f.reply('protected')
    await f.settle()
    assert.equal(f.order('protected').status,'review')
    assert.deepEqual(f.assessed,[])
  })
}

test('accepting the prerequisite does not revive a withdrawn dependent order',async t=>{
  const f=fixture(t)
  await f.submit([job('prerequisite'),job('withdrawn',{after:['prerequisite']})])
  assert.equal(f.order('withdrawn').status,'queued')
  f.action('cancel',{id:f.order('withdrawn').id,confirm:true})
  f.reply('prerequisite')
  await f.settle()
  assert.equal(f.order('prerequisite').status,'accepted')
  assert.equal(f.order('withdrawn').status,'withdrawn')
  assert.equal(f.workers.size,1)
})

test('a duplicate assessment is rejected and report replay remains read-only',async t=>{
  const f=fixture(t,{duplicate:true})
  await f.submit([job('prerequisite'),job('dependent',{after:['prerequisite']})])
  f.reply('prerequisite')
  let view=await f.settle()
  const failed=view.turns.findLast(turn=>turn.origin==='reports')
  assert.ok(['failed','unknown'].includes(failed.status))
  assert.equal(f.order('prerequisite').status,'review')
  assert.equal(f.order('dependent').status,'queued')
  f.action('retryTurn',{id:failed.id,confirm:true})
  view=await f.settle()
  assert.equal(view.turns.at(-1).status,'completed')
  assert.equal(f.order('prerequisite').status,'review')
  assert.equal(f.order('dependent').status,'queued')
  assert.deepEqual(f.assessed,[f.order('prerequisite').messageId])
})

test('pausing after an assessment is staged invalidates it even after the project resumes',async t=>{
  const f=fixture(t,{deferAssessment:true})
  await f.submit([job('prerequisite'),job('dependent',{after:['prerequisite']})])
  f.reply('prerequisite')
  await f.settle()
  assert.equal(f.staged(),true)
  assert.equal(f.order('prerequisite').status,'review')
  f.action('holdProject')
  f.completeAssessment()
  let view=await f.settle()
  assert.equal(f.order('prerequisite').status,'review')
  assert.equal(f.order('dependent').status,'queued')
  const stamp=view.projectPause.stamp
  assert.ok(stamp)
  f.action('continueProject',{stamp,confirm:true})
  view=await f.settle()
  assert.equal(view.projectPause,undefined)
  assert.equal(f.order('prerequisite').status,'review')
  assert.equal(f.order('dependent').status,'queued')
  assert.equal(f.workers.size,1)
  assert.deepEqual(f.assessed,[f.order('prerequisite').messageId])
})

test('an approved named attachment does not enter automatic assessment or report context',async t=>{
  const f=fixture(t,{shareSources:true})
  const name='Synthetic attachment', source='Only the approved worker receives this synthetic source body.'
  f.action('saveSource',{name,sourceVersion:0,confirm:true,text:source})
  await f.submit([job('attachment',{context:{name,version:1}})])
  assert.equal(f.order('attachment').status,'suggested')
  f.action('approve',{ids:[f.order('attachment').id],confirm:true})
  await f.settle()
  const worker=f.workers.get(f.order('attachment').messageId)
  assert.ok(worker.task.text.includes(source))
  f.reply('attachment')
  await f.settle()
  assert.equal(f.order('attachment').status,'review')
  assert.ok(!JSON.stringify(f.calls).includes(source))
  assert.deepEqual(f.assessed,[])
})

test('revoking the model account before its final iterator closes cannot commit a staged assessment',async t=>{
  const f=fixture(t,{deferIteratorClose:true})
  await f.submit([job('prerequisite'),job('dependent',{after:['prerequisite']})])
  f.reply('prerequisite')
  await f.settle()
  assert.equal(f.closing(),true)
  assert.equal(f.order('prerequisite').status,'review')
  f.revokeAccount()
  f.completeAssessment()
  await f.settle()
  assert.equal(f.order('prerequisite').status,'review')
  assert.equal(f.order('dependent').status,'queued')
  assert.equal(f.workers.size,1)
})

test('retiring a provider lease to report a login failure pauses rather than cancelling the queue',async t=>{
  const f=fixture(t,{expire:true})
  await f.submit([job('prerequisite')])
  const view=await f.settle()
  assert.equal(view.turns.at(-1).status,'failed')
  assert.equal(view.turns.at(-1).error.code,'auth_invalid')
  assert.equal(f.workers.size,0)
})
