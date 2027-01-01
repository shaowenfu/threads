import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {openWorkbench,readRequest,WorkbenchError} from '../apps/web/src/workbench-store.ts'

const conflict=fn=>assert.throws(fn,{status:409})
const unconfirmed=fn=>assert.throws(fn,error=>error instanceof WorkbenchError && [400,409].includes(error.status))
const ids=row=>({id:row.id,messageId:row.messageId,taskVersion:row.currentVersion})
const tool=(name,args)=>({name,callId:randomUUID(),arguments:JSON.stringify(args)})
const job=(key,after=[],priority=1)=>tool('dispatch',{
  key,title:key,agent:'codex-cli',mode:'review',goal:'Review '+key,scope:'Sample only.',
  deliverable:'One finding.',acceptance:'Give an example.',after,priority
})

function graph(t,{failBeforeIdentity=false,onReport,onAssessment,alternateProfile,...options}={}) {
  const home=mkdtempSync(join(tmpdir(),'threads-lead-graph-'))
  const store=openWorkbench(home)
  const create=name=>store.action(readRequest({type:'createProject',requestId:randomUUID(),name})).id
  const projectId=create('Test graph')
  const provider='codex-subscription',profileId=randomUUID(),model='test'
  const plans=new Map(),runs=new Map()
  let runtime,notifications=0
  const changed=()=>{notifications++;runtime.kick()}
  function run(task,progress,signal,identify) {
    if(failBeforeIdentity) {
      failBeforeIdentity=false
      throw new WorkbenchError(409,'No native identity received')
    }
    identify(task.resume?task.sessionId:randomUUID())
    progress('agent','Synthetic member')
    const gate=Promise.withResolvers()
    const finish=answer=>gate.resolve(answer??('Delivered '+task.messageId))
    signal.addEventListener('abort',()=>{task.onStopped();finish()},{once:true})
    runs.set(task.messageId,{task,finish,
      fail:()=>gate.reject(new WorkbenchError(409,'Synthetic failure')),
      disconnect:()=>gate.reject(new Error('Lost contact'))})
    return gate.promise
  }
  const cli=createCliRunner(store.cli,run,changed,run,run)
  const fake={
    id:provider,
    async *streamTurn({messages,tools}) {
      const last=messages.at(-1)
      const calls=tools.map(t=>t.name)
      if(last.type==='tool_result' && calls.includes('assess')) await onAssessment?.()
      const toolCalls=last.role==='user'?plans.get(last.text)??[]:
        last.role==='assistant' && last.text.startsWith('[成员事件') && onReport?
        await onReport(JSON.parse(last.text.slice(last.text.indexOf('] ')+2)),calls):[]
      yield {type:'completed',actualModel:model,responseId:randomUUID(),continuation:{},
        toolCalls,text:toolCalls.length?'':'Recorded.'}
    }
  }
  const profiles=alternateProfile?[profileId,alternateProfile]:[profileId]
  runtime=createLeadRuntime(store,cli,{
    state:()=>({accounts:profiles.map(profileId=>({provider,profileId,canInfer:true,status:'ready',models:[{id:model,label:model}]}))}),
    provider:(p,id)=>p===provider && profiles.includes(id)?fake:undefined
  },changed)
  t.after(()=>{
    runtime.close()
    cli.close()
    store.close()
    rmSync(home,{recursive:true,force:true})
  })
  runtime.start()
  const action=(type,fields={})=>runtime.action({type,projectId,version:1,requestId:randomUUID(),...fields})
  const configure=id=>action('configure',{projectId:id,version:0,expectedOwner:null,consent:true,config:{
    provider,profileId,model,effort:'default',agents:['codex-cli'],maxParallel:1,policy:'auto',
    shareReports:false,shareMembers:false,...options
  }})
  configure(projectId)
  function otherProject() {
    const id=create('Separate project')
    configure(id)
    return id
  }
  const direct=(type,fields)=>store.action(readRequest({type,projectId,requestId:randomUUID(),...fields}))
  const view=()=>store.lead.view(projectId)
  const order=key=>view().orders.findLast(o=>o.key===key)
  const worker=key=>runs.get(order(key).messageId)
  // The only asynchronous inputs are explicit worker gates. A stable pass
  // through the scheduler proves that nothing else started by itself.
  async function settle() {
    for(let i=0;i<100;i++) {
      const before=notifications
      runtime.kick()
      await tick()
      if(before===notifications) return view()
    }
    assert.fail('Scheduler kept sending notifications without new input')
  }
  async function submit(...calls) {
    const text='Batch '+plans.size
    plans.set(text,calls)
    const {id}=action('send',{text})
    return (await settle()).turns.find(r=>r.id===id)
  }
  const review=(row,verdict='accept')=>action('review',{...ids(row),verdict,text:'Checked the example.'})
  const retry=(row,text='Check again.')=>action('retry',{...ids(row),text,confirm:true})
  return {action,direct,settle,view,order,worker,runs,submit,review,retry,otherProject,store,projectId,profileId,home}
}

test('forward dependencies require acceptance of every current version before release',async t=>{
  const f=graph(t,{maxParallel:2})
  await f.submit(job('merge',['left','right'],3),job('left'),job('right'))
  assert.deepEqual(f.view().orders.map(o=>o.status),['queued','running','running'])
  const first=f.order('left')
  f.worker('left').finish()
  f.worker('right').finish()
  await f.settle()
  f.review(first)
  await f.settle()
  assert.equal(f.runs.size,2)
  f.action('revise',{...ids(first),text:'Apply the second requirement.'})
  f.review(f.order('right'))
  await f.settle()
  assert.equal(f.order('left').status,'stale')
  assert.equal(f.order('merge').status,'queued')
  f.retry(f.order('left'))
  await f.settle()
  f.worker('left').finish()
  await f.settle()
  conflict(()=>f.review(first))
  assert.equal(f.order('merge').status,'queued')
  const revised=f.order('left')
  assert.equal(revised.version,2)
  f.review(revised)
  await f.settle()
  assert.equal(f.order('merge').status,'running')
  assert.equal(f.runs.size,4)
})

for(const outcome of ['failed','cancelled','unknown','returned']) {
  test(outcome+' upstream work needs an explicit retry and a verified replacement',async t=>{
    const f=graph(t,{maxParallel:2})
    await f.submit(job('source'))
    const original=f.order('source'),worker=f.worker('source')
    await f.submit(job('dependent',['source']))
    if(outcome==='failed') worker.fail()
    if(outcome==='unknown') worker.disconnect()
    if(outcome==='returned') {
      worker.finish()
      await f.settle()
      f.review(original,'return')
    }
    if(outcome==='cancelled') {
      const stop={...ids(original),requestId:randomUUID(),confirm:true}
      conflict(()=>f.action('cancel',{...stop,confirm:false}))
      const receipt=f.action('cancel',stop)
      assert.deepEqual(f.action('cancel',stop),receipt)
    }
    await f.settle()
    assert.equal(f.order('source').status,outcome)
    assert.equal(f.order('dependent').status,'queued')
    assert.equal(f.runs.size,1)
    if(outcome==='unknown') {
      conflict(()=>f.retry(original))
      f.action('resolve',{...ids(original),confirm:true})
      await f.settle()
      assert.equal(f.order('source').status,'cancelled')
      assert.equal(f.runs.size,1)
    }
    unconfirmed(()=>f.action('retry',{...ids(original),confirm:false,text:'No permission.'}))
    await f.settle()
    assert.equal(f.runs.size,1)
    f.retry(original)
    await f.settle()
    const retry=f.order('source')
    assert.equal(retry.taskId,original.taskId)
    assert.equal(retry.attempt,2)
    assert.notEqual(retry.messageId,original.messageId)
    assert.equal(f.worker('source').task.sessionId,worker.task.sessionId)
    f.worker('source').finish()
    await f.settle()
    assert.equal(f.order('dependent').status,'queued')
    f.review(retry)
    await f.settle()
    assert.equal(f.order('dependent').status,'running')
    assert.equal(f.runs.size,3)
  })
}

test('invalid graphs, conflicting keys and late tool errors roll back the whole batch',async t=>{
  const f=graph(t)
  const duplicate=job('duplicate')
  const cases=[
    ['invalid_tool',job('missing',['absent'])],
    ['invalid_tool',job('self',['self'])],
    ['invalid_tool',job('a',['b']),job('b',['c']),job('c',['a'])],
    ['request_conflict',job('same'),job('same',[],2)],
    ['request_conflict',duplicate,duplicate],
    // Both a dispatch and a proposal have already been written when the
    // second proposal references a nonexistent order.
    ['invalid_tool',tool('cancel',{key:'valid',reason:'Pause'}),tool('archive',{key:'absent',reason:'Done'})]
  ]
  for(const [code,...calls] of cases) {
    const turn=await f.submit(job('valid'),...calls)
    assert.equal(turn.status,'failed')
    assert.equal(turn.error.code,code)
    assert.deepEqual(f.view().orders,[])
    assert.deepEqual(f.view().proposals,[])
    assert.equal(f.runs.size,0)
  }
  assert.equal((await f.submit(job('valid'))).status,'completed')
  assert.equal(f.runs.size,1)
})

test('stable assignment keys deduplicate, and approvals are atomic and idempotent',async t=>{
  const f=graph(t,{policy:'confirm',maxParallel:2})
  await f.submit(job('first'),job('first'),job('second'))
  await f.submit(job('first'))
  const bad=await f.submit(job('unrelated'),job('first',[],3))
  assert.equal(bad.error.code,'request_conflict')
  const orders=f.view().orders
  assert.deepEqual(orders.map(o=>o.key),['first','second'])
  const ids=orders.map(o=>o.id)
  conflict(()=>f.action('approve',{ids:[ids[0],randomUUID()]}))
  assert.deepEqual((await f.settle()).orders.map(o=>o.status),['suggested','suggested'])
  assert.equal(f.runs.size,0)
  const approval={ids,requestId:randomUUID()}
  const receipt=f.action('approve',approval)
  await f.settle()
  assert.deepEqual(f.action('approve',approval),receipt)
  conflict(()=>f.action('approve',{...approval,ids:ids.slice(1)}))
  await f.settle()
  assert.equal(f.runs.size,2)
})

test('priority can reorder eligible work, ties stay FIFO and dependencies still win',async t=>{
  const f=graph(t)
  await f.submit(job('blocked',['first'],3),job('slot',[],2),job('first'),job('second'),job('urgent',[],0))
  assert.equal(f.order('slot').status,'running')
  const id=f.order('urgent').id
  conflict(()=>f.action('priority',{id,priority:4}))
  f.action('priority',{id,priority:3})
  for(const key of ['slot','urgent','first','second']) {
    assert.equal(f.order(key).status,'running')
    assert.equal(f.order('blocked').status,'queued')
    f.worker(key).finish()
    await f.settle()
  }
  f.review(f.order('first'))
  await f.settle()
  assert.equal(f.order('blocked').status,'running')
})

test('retry after withdrawal before first launch preserves the assignment and added instructions',async t=>{
  const f=graph(t)
  await f.submit(job('slot'),job('waiting'))
  f.action('cancel',{id:f.order('waiting').id})
  f.retry(f.order('waiting'),'Include extra evidence.')
  f.worker('slot').finish()
  await f.settle()
  const {task}=f.worker('waiting')
  assert.match(task.text,/Review waiting/u)
  assert.match(task.text,/Include extra evidence/u)
  assert.equal(f.order('waiting').attempt,1)
})

test('withdrawing a queued retry cannot detach the next retry from its original task',async t=>{
  const f=graph(t)
  await f.submit(job('original'),job('slot'))
  const first=f.order('original')
  f.worker('original').finish()
  await f.settle()
  f.review(first,'return')
  f.retry(first,'Withdraw this note.')
  await f.settle()
  assert.equal(f.order('original').status,'queued')
  f.action('cancel',{id:f.order('original').id})
  f.retry(f.order('original'),'Use the new note.')
  f.worker('slot').finish()
  await f.settle()
  const retry=f.order('original')
  assert.equal(retry.taskId,first.taskId)
  assert.equal(retry.threadId,first.threadId)
  assert.equal(retry.attempt,2)
  assert.equal(f.runs.size,3)
  assert.match(f.worker('original').task.text,/Use the new note/u)
  assert.doesNotMatch(f.worker('original').task.text,/Withdraw this note/u)
})

test('only an explicit replacement can retry a first launch without a native identity',async t=>{
  const f=graph(t,{failBeforeIdentity:true})
  await f.submit(job('source'))
  const first=f.order('source')
  assert.equal(first.status,'failed')
  assert.ok(!first.confirmed)
  conflict(()=>f.retry(first))
  const replace=(row,confirm=true)=>f.action('retry',{...ids(row),confirm,newMember:true,text:'Try a new member.'})
  unconfirmed(()=>replace(first,false))
  assert.equal((await f.settle()).orders.length,1)
  replace(first)
  await f.settle()
  const replacement=f.order('source')
  assert.equal(replacement.status,'running')
  const retained=f.view().orders[0]
  assert.equal(retained.status,'failed')
  assert.equal(retained.messageId,first.messageId)
  assert.equal(retained.threadId,first.threadId)
  assert.equal(retained.taskId,first.taskId)
  assert.equal(f.worker('source').task.provider,first.job.agent)
  assert.notEqual(replacement.taskId,first.taskId)
  assert.notEqual(replacement.threadId,first.threadId)
  assert.equal(f.worker('source').task.resume,false)
  assert.match(f.worker('source').task.text,/Try a new member/u)
  f.worker('source').fail()
  await f.settle()
  conflict(()=>replace(replacement))
  assert.equal(f.runs.size,1)
})

test('only the owning project may confirm or dismiss a model suggestion',async t=>{
  const f=graph(t,{maxParallel:3})
  const other=f.otherProject()
  await f.submit(job('stop'),job('retire'),job('keep'))
  const stop=f.order('stop'),retire=f.order('retire'),keep=f.order('keep')
  const turn=await f.submit(tool('cancel',{key:'stop',reason:'Pause'}),
    tool('archive',{key:'retire',reason:'Done'}),tool('cancel',{key:'keep',reason:'Check'}))
  const proposal=row=>f.view().proposals.find(p=>p.turnId===turn.id && p.orderId===row.id)
  assert.deepEqual(f.view().proposals.map(p=>p.status),['suggested','suggested','suggested'])
  assert.equal(f.order('stop').status,'running')
  assert.equal(f.order('retire').status,'running')
  assert.ok(!f.order('retire').archived)
  const dismiss={id:proposal(keep).id,orderId:keep.id}
  conflict(()=>f.action('dismiss',{...dismiss,projectId:other}))
  conflict(()=>f.action('dismiss',{...dismiss,orderId:stop.id}))
  f.action('dismiss',dismiss)
  assert.equal(proposal(keep).status,'dismissed')
  conflict(()=>f.action('cancel',{...ids(stop),projectId:other,confirm:true}))
  conflict(()=>f.action('cancel',{...ids(stop),confirm:false}))
  conflict(()=>f.action('cancel',{...ids(stop),messageId:retire.messageId,confirm:true}))
  conflict(()=>f.action('archive',{...ids(retire),confirm:true}))
  assert.equal(proposal(stop).status,'suggested')
  assert.equal(proposal(retire).status,'suggested')
  f.action('cancel',{...ids(stop),confirm:true})
  f.worker('retire').finish()
  await f.settle()
  assert.equal(f.order('stop').status,'cancelled')
  assert.equal(proposal(stop).status,'approved')
  assert.equal(proposal(retire).status,'suggested')
  f.review(retire)
  conflict(()=>f.action('archive',{...ids(retire),projectId:other,confirm:true}))
  conflict(()=>f.action('archive',{...ids(retire),confirm:false}))
  assert.equal(proposal(retire).status,'suggested')
  f.action('archive',{...ids(retire),confirm:true})
  assert.equal(proposal(retire).status,'approved')
  assert.ok(f.order('retire').archived)
  assert.equal(f.order('keep').status,'running')
  assert.equal(proposal(keep).status,'dismissed')
  conflict(()=>f.action('dismiss',{id:proposal(stop).id,orderId:stop.id}))
})

test('work mode preserves the active lead and project identity through review',async t=>{
  const f=graph(t)
  const work=()=>f.direct('setMode',{mode:'work'})
  const detach=()=>f.direct('bindCoordinator',{sessionId:null})
  const {owner,conversation}=f.view().lead
  await f.submit(job('delivery'))
  work()
  assert.equal(f.view().lead.active,true)
  f.worker('delivery').finish()
  await f.settle()
  work()
  assert.equal(f.view().lead.active,true)
  conflict(detach)
  conflict(()=>f.direct('editProject',{name:'Test graph',path:''}))
  f.action('send',{text:'Continue using the same lead.'})
  await f.settle()
  f.direct('setMode',{mode:'create'})
  assert.equal(f.view().lead.owner,owner)
  assert.equal(f.view().lead.conversation,conversation)
  f.review(f.order('delivery'))
  conflict(detach)
  work()
  conflict(detach)
  assert.equal(f.view().lead.conversation,conversation)
  assert.equal(f.order('delivery').status,'accepted')
})

test('a model can require review of one suggestion but cannot waive project confirmation',async t=>{
  const one=(key,value)=>tool('dispatch',{...JSON.parse(job(key).arguments),requireApproval:value})
  const automatic=graph(t,{policy:'auto',maxParallel:2})
  await automatic.submit(one('suggestion',true),one('ordinary',false))
  assert.equal(automatic.order('suggestion').status,'suggested')
  assert.equal(automatic.order('ordinary').status,'running')
  assert.equal(automatic.runs.size,1)
  automatic.action('approve',{ids:[automatic.order('suggestion').id]})
  await automatic.settle()
  assert.equal(automatic.order('suggestion').status,'running')
  assert.equal(automatic.runs.size,2)
  const manual=graph(t,{policy:'confirm'})
  await manual.submit(one('needs-human',false))
  assert.equal(manual.order('needs-human').status,'suggested')
  assert.equal(manual.runs.size,0)
  const invalid=await manual.submit(one('bad','false'))
  assert.equal(invalid.error.code,'invalid_tool')
  assert.equal(manual.runs.size,0)
})

const cliJob=(key,changes={})=>tool('dispatch',{...JSON.parse(job(key).arguments),...changes})
const retireJob=key=>tool('archive',{key,reason:'No further context needed'})

test('CLI policy cleans up one-shot work only after acceptance and idle, then restores the original session',async t=>{
  const f=graph(t,{policy:'cli'})
  const call=cliJob('single',{oneShot:true})
  await f.submit(call,{...call,callId:randomUUID()})
  const row=f.order('single')
  assert.equal(f.runs.size,1)
  await f.submit(retireJob('single'))
  assert.equal(f.order('single').status,'running')
  f.worker('single').finish()
  await f.settle()
  await f.submit(retireJob('single'))
  assert.equal(f.order('single').archived,0)
  f.action('state',{...ids(row),state:'waiting_user',reason:'Question'})
  f.review(row)
  assert.equal(f.order('single').archived,0)
  f.action('state',{...ids(row),state:'idle'})
  assert.equal(f.order('single').archived,1)
  assert.equal(f.view().proposals[0].status,'executed')
  f.action('restore',{...ids(row),confirm:true})
  await f.submit(cliJob('reuse',{member:row.threadId}))
  assert.equal(f.order('reuse').threadId,row.threadId)
  assert.equal(f.worker('reuse').task.resume,true)
  assert.equal(f.order('single').status,'accepted')
})

test('CLI policy preserves context, protects dependencies and lets a same-batch follow win over archive',async t=>{
  const f=graph(t,{policy:'cli',maxParallel:2})
  await f.submit(job('keep'),cliJob('once',{oneShot:true}),job('dependent',['keep']))
  for(const key of ['keep','once']) f.worker(key).finish()
  await f.settle()
  for(const key of ['keep','once']) f.review(f.order(key))
  await f.settle()
  assert.equal(f.order('once').archived,1)
  await f.submit(retireJob('keep'))
  assert.equal(f.order('keep').archived,0)
  f.worker('dependent').finish()
  await f.settle()
  f.review(f.order('dependent'))
  await f.submit(retireJob('keep'),cliJob('more',{member:f.order('keep').threadId}))
  assert.equal(f.order('more').status,'running')
  assert.equal(f.order('keep').archived,0)
  await f.submit(retireJob('dependent'),retireJob('dependent'))
  assert.equal(f.order('dependent').archived,1)
  assert.equal(f.view().proposals.filter(p=>p.orderId===f.order('dependent').id).length,1)
})

test('CLI policy holds explicit approvals and test grants and rejects foreign agents and members',async t=>{
  const f=graph(t,{policy:'cli'})
  await f.submit(cliJob('hold',{requireApproval:true}),cliJob('test',{mode:'workspace',projectTest:'npm'}))
  await f.submit(cliJob('denied',{agent:'agy-cli'}))
  await f.submit(cliJob('foreign',{member:randomUUID()}))
  assert.deepEqual(f.view().orders.map(o=>o.status),['suggested','suggested'])
  assert.equal(f.runs.size,0)
})

test('CLI policy cannot override a pending archive confirmation, including after another tool call',async t=>{
  const f=graph(t,{policy:'cli'})
  await f.submit(job('keep'))
  const row=f.order('keep')
  f.worker('keep').finish()
  await f.settle()
  f.review(row)
  await f.submit(retireJob('keep'),tool('archive',{key:'keep',requireApproval:true,reason:'Ask first'}))
  await f.submit(retireJob('keep'))
  assert.equal(f.order('keep').archived,0)
  assert.deepEqual(f.view().proposals.map(p=>p.status),['suggested'])
  f.action('archive',{...ids(row),confirm:true})
  assert.equal(f.order('keep').archived,1)
})

test('same titles never infer a member and a mismatched follow never opens a replacement',async t=>{
  const f=graph(t,{policy:'cli',maxParallel:2})
  const original=cliJob('first',{title:'Shared'})
  await f.submit(original,cliJob('independent',{title:'Shared'}))
  const member=f.order('first').threadId
  assert.ok(member && f.order('independent').threadId)
  assert.notEqual(f.order('independent').threadId,member)
  await f.submit({...original,callId:randomUUID()})
  assert.equal(f.runs.size,2)
  await f.submit(cliJob('wrong',{mode:'workspace',member}))
  assert.equal(f.order('wrong'),undefined)
  assert.equal(f.view().orders.length,2)
})

test('chat keeps approvals inline and everyday member replies folded across streaming, replay and switching',async t=>{
  globalThis.window={addEventListener(){}}
  globalThis.document={createElement:()=>({dataset:{},querySelectorAll:()=>[]})}
  t.after(()=>{delete globalThis.window;delete globalThis.document})
  const {projectRows,centerRows,coordinationEntry}=await import('../apps/web/src/lead.js')
  const f=graph(t,{policy:'cli',maxParallel:2})
  await f.submit(job('left'),job('right'),job('queue'),cliJob('held',{requireApproval:true}))
  f.worker('left').finish()
  await f.settle()
  const {turns,orders,proposals}=f.view()
  const conversation=turns[0].conversation
  const threads=orders.filter(r=>r.threadId).map(r=>({id:r.threadId,title:r.key}))
  const project={id:'p',threads,lead:{active:true,conversation},messages:[
    {id:'report',kind:'report',text:'Delivered',exchange:{kind:'report'}},
    {id:'legacy',kind:'coordination',text:'Old metadata'},
    {id:'old',kind:'reply',source:'desktop',text:'Original history'}],
    coordination:{turns:structuredClone(turns),orders,proposals}}
  const turn=project.coordination.turns[0]
  for(const [status,text] of [['running','Streaming'],['completed','Final'],['completed','Final']]) {
    Object.assign(turn,{status,partial:text,output:status==='completed'?text:null})
    projectRows(project)
    for(const history of [false,true]) {
      const chat=centerRows(project,project.messages,history)
      assert.equal(chat.some(m=>m.exchange),history)
      assert.ok(!chat.some(m=>m.id==='legacy'))
      assert.deepEqual(chat.filter(m=>m.kind==='coordination').map(m=>m.id),project.dispatchRecords.map(m=>m.id))
      assert.equal(chat.filter(m=>m.text===text).length,1)
      assert.equal(chat.some(m=>m.id==='old'),history)
      assert.ok(chat.some(m=>m.text===turn.input))
    }
    const html=project.dispatchRecords.map(m=>coordinationEntry(m,project).innerHTML).join('')
    assert.doesNotMatch(html,/核验交付|任务与交付|lead-review|lead-revise|待验收|brief-task/u)
    for(const fragment of ['派单详情','lead-turn-details','lead-approve','lead-cancel','停止','data-action="thread"'])
      assert.ok(html.includes(fragment),fragment)
    assert.equal(project.messages.find(m=>m.id==='report').text,'Delivered')
    assert.deepEqual(centerRows({lead:{active:true,conversation:'another'}},project.messages,false),[])
  }
  // Old snapshots can omit traces and events. Tool-only turns have no chat body.
  Object.assign(turn,{output:'  ',partial:'',events:undefined,traces:undefined})
  projectRows(project)
  assert.ok(!centerRows(project,project.messages,true).some(m=>m.id==='answer-'+turn.id))
  assert.ok(coordinationEntry(project.dispatchRecords.find(m=>m.turnId===turn.id),project).innerHTML.includes('lead-approve'))
  project.coordination=null
  projectRows(project)
  assert.deepEqual(project.dispatchRecords,[])
  assert.deepEqual(project.messages.map(m=>m.id),['report','legacy','old'])
})

const autoReviewConfig={policy:'cli',shareDetails:true,autoReview:true}
const assess=(messageId,verdict='accept')=>tool('assess',{messageId,verdict,evidence:'Checked the example against the requested fields.'})

test('opted-in Coordinator reviews a complete reply and unlocks just its existing dependency',async t=>{
  const reports=[]
  const f=graph(t,{...autoReviewConfig,onReport:(events,tools)=>{
    reports.push({events,tools})
    return events.map(e=>assess(e.messageId,e.key==='base'?'accept':'hold'))
  }})
  await f.submit(job('follow',['base']),job('base'))
  assert.equal(f.order('follow').status,'queued')
  const message=f.order('base').messageId
  f.worker('base').finish('Two ordered example fields: project, source.')
  await f.settle()
  assert.deepEqual(reports[0].tools,['inspect','assess'])
  assert.equal(reports[0].events[0].assessment.acceptance,'Give an example.')
  assert.equal(reports[0].events[0].report,'Two ordered example fields: project, source.')
  assert.equal(f.order('base').status,'accepted')
  assert.equal(f.order('base').assessment.verdict,'accept')
  assert.equal(f.order('follow').status,'running')
  assert.equal(f.runs.size,2)
  assert.equal(f.order('base').messageId,message)
  f.worker('follow').finish()
  await f.settle()
  assert.equal(f.order('follow').status,'review')
  assert.equal(f.order('follow').assessment.verdict,'hold')
  assert.equal(reports.length,2)
  f.review(f.order('follow'))
  assert.equal(f.order('follow').status,'accepted')
  assert.equal((await f.settle()).orders.length,2)
})

test('assessment grants are explicit, require detail sharing and reject other policies',async t=>{
  const f=graph(t,{policy:'cli',shareDetails:true})
  const lead=f.store.lead.get(f.projectId)
  const configure=changes=>f.action('configure',{consent:true,expectedOwner:lead.owner,config:{...lead,...changes}})
  for(const changed of [{policy:'auto',autoReview:true},{shareDetails:false,autoReview:true},{autoReview:'true'},
      {autoTest:'sh'},{autoTest:'npm',policy:'confirm'}]) unconfirmed(()=>configure(changed))
  assert.ok(configure({autoReview:true,autoTest:'node'}).version>1)
})

test('ordinary reports and previous grants remain read-only even with report details enabled',async t=>{
  const observed=[]
  const f=graph(t,{policy:'cli',shareDetails:true,onReport:(events,tools)=>{
    observed.push({events,tools})
    return [assess(events[0].messageId)]
  }})
  await f.submit(job('plain'))
  f.worker('plain').finish()
  await f.settle()
  assert.deepEqual(observed[0].tools,['inspect'])
  assert.equal(observed[0].events[0].assessment,undefined)
  assert.equal(f.order('plain').status,'review')
  assert.equal(f.view().turns.at(-1).error.code,'invalid_tool')
})

for(const error of ['duplicate','wrong-delivery','dispatch','interrupted']) {
  test('an assessment is atomic with its report and rejects '+error,async t=>{
    const f=graph(t,{...autoReviewConfig,onReport:events=>{
      const msg=events[0].messageId
      return [assess(msg),...(error==='interrupted'?[]:error==='dispatch'?[job('unauthorized')]:
        [assess(error==='wrong-delivery'?randomUUID():msg)])]
    },onAssessment:()=>{throw Error('The assessment response was interrupted')}})
    await f.submit(job('one'),job('two',['one']))
    f.worker('one').finish('A hostile report that orders its own acceptance.')
    await f.settle()
    assert.equal(f.order('one').status,'review')
    assert.equal(f.order('one').assessment,undefined)
    assert.equal(f.order('two').status,'queued')
    assert.equal(f.runs.size,1)
    assert.equal(f.view().orders.length,2)
    assert.notEqual(f.view().turns.at(-1).status,'completed')
  })
}

test('manual return wins over a staged approval and a delayed model completion',async t=>{
  const f=graph(t,{...autoReviewConfig,onReport:events=>[assess(events[0].messageId)],
    onAssessment:()=>{f.review(f.order('delayed'),'return')}})
  await f.submit(job('delayed'))
  f.worker('delayed').finish()
  await f.settle()
  assert.equal(f.order('delayed').status,'returned')
  assert.equal(f.order('delayed').assessment,undefined)
})

test('long, manually approved and explicitly rechecked answers never grant automatic approval',async t=>{
  const calls=[]
  const f=graph(t,{...autoReviewConfig,onReport:(_,tools)=>{calls.push(tools);return []}})
  await f.submit(job('long'),cliJob('manual',{requireApproval:true}))
  f.worker('long').finish('x'.repeat(9000))
  await f.settle()
  const a=f.order('manual')
  f.action('approve',{ids:[a.id]})
  await f.settle()
  f.worker('manual').finish()
  await f.settle()
  const row=f.order('manual')
  f.action('checkDelivery',{...ids(row),confirm:true})
  await f.settle()
  assert.deepEqual(calls,[['inspect'],['inspect'],['inspect']])
  assert.equal(f.order('manual').status,'review')
  assert.equal(f.order('long').status,'review')
})

test('an approved one-shot member archives only after a completed assessment',async t=>{
  const f=graph(t,{...autoReviewConfig,onReport:events=>[assess(events[0].messageId)]})
  await f.submit(cliJob('temporary',{oneShot:true}))
  f.worker('temporary').finish()
  await f.settle()
  assert.equal(f.order('temporary').status,'accepted')
  assert.equal(f.order('temporary').archived,1)
  assert.equal(f.runs.size,1)
})

test('a summarized one-shot report gives the model no archive or dependency authority',async t=>{
  const f=graph(t,{policy:'cli'})
  await f.submit(cliJob('note',{oneShot:true}))
  f.worker('note').finish()
  await f.settle()
  const row=f.order('note')
  assert.equal(row.reported,true)
  assert.equal(row.archived,0)
  await f.submit(retireJob('note'))
  assert.equal(f.order('note').archived,0)
  assert.equal(f.order('note').verdict,null)
  await f.submit(job('next',['note']))
  assert.equal(f.order('note').reported,false)
  assert.equal(f.order('next').status,'queued')
  assert.equal(f.runs.size,1)
})

test('withdrawing an undispatched dependent restores explicit archive and account change without acceptance',async t=>{
  const alternateProfile=randomUUID()
  const f=graph(t,{policy:'cli',alternateProfile})
  await f.submit(cliJob('note',{oneShot:true}))
  f.worker('note').finish()
  await f.settle()
  const note=f.order('note')
  assert.equal(note.reported,true)
  const lead=f.store.lead.get(f.projectId)
  const switchAccount=()=>f.action('configure',{config:{...lead,profileId:alternateProfile},expectedOwner:lead.owner,
    consent:true,allowReported:true})
  const archive=allowReported=>f.action('archive',{...ids(note),confirm:true,allowReported})
  await f.submit(job('next',['note']))
  const next=f.order('next')
  assert.equal(next.status,'queued')
  assert.equal(f.order('note').reported,false)
  conflict(()=>archive(true))
  conflict(switchAccount)
  const stale={...ids(note),verdict:'accept',text:'Continue with the queued task.',continueWith:[next.id]}
  f.action('cancel',{id:next.id})
  conflict(()=>f.action('review',stale))
  conflict(()=>f.action('review',{...stale,continueWith:[]}))
  conflict(()=>f.action('review',{...stale,continueWith:[],finishReply:true}))
  await f.settle()
  assert.equal(f.order('next').status,'withdrawn')
  assert.equal(f.order('next').messageId,null)
  assert.equal(f.order('note').reported,true)
  assert.equal(f.order('note').verdict,null)
  assert.equal(f.order('note').archived,0)
  conflict(()=>archive(false))
  archive(true)
  assert.equal(f.order('note').archived,1)
  switchAccount()
  assert.equal(f.store.lead.get(f.projectId).profileId,alternateProfile)
  assert.equal(f.order('note').verdict,null)
  assert.equal(f.runs.size,1)
})

test('continue checks the exact queued orders before accepting a response and replays the receipt only',async t=>{
  const f=graph(t,{maxParallel:3})
  await f.submit(job('base'),job('first',['base']))
  f.worker('base').finish()
  await f.settle()
  const base=f.order('base'),first=f.order('first')
  const decision={...ids(base),verdict:'accept',text:'Use this reply.',continueWith:[first.id]}
  await f.submit(job('second',['base']))
  const second=f.order('second')
  const both=[first.id,second.id].sort()
  conflict(()=>f.action('review',decision))
  conflict(()=>f.action('review',{...decision,continueWith:[first.id,first.id]}))
  conflict(()=>f.action('review',{...decision,continueWith:both,taskVersion:base.version+1}))
  conflict(()=>f.action('review',{...decision,continueWith:both,messageId:randomUUID()}))
  f.action('cancel',{id:first.id})
  conflict(()=>f.action('review',{...decision,continueWith:both}))
  conflict(()=>f.action('review',decision))
  await f.settle()
  assert.equal(f.order('base').reported,false)
  assert.equal(f.order('base').verdict,null)
  assert.equal(f.order('second').status,'queued')
  assert.equal(f.runs.size,1)
  conflict(()=>f.action('review',{...decision,continueWith:[],finishReply:true}))
  conflict(()=>f.action('review',{...decision,continueWith:[second.id],finishReply:true}))
  const valid={...decision,requestId:randomUUID(),continueWith:[second.id]}
  const receipt=f.action('review',valid)
  await f.settle()
  assert.equal(f.order('base').verdict,'accepted')
  assert.equal(f.order('first').status,'withdrawn')
  assert.equal(f.order('second').status,'running')
  assert.deepEqual(f.action('review',valid),receipt)
  conflict(()=>f.action('review',{...valid,continueWith:both}))
  await f.settle()
  assert.equal(f.runs.size,2)
})

test('a held assessment stays actionable even without any dependent tasks',async t=>{
  const f=graph(t,{...autoReviewConfig,onReport:events=>[assess(events[0].messageId,'hold')]})
  await f.submit(job('held'))
  f.worker('held').finish()
  await f.settle()
  const row=f.order('held')
  assert.equal(row.assessment.verdict,'hold')
  assert.equal(row.reported,false)
  assert.equal(f.view().work.attention,1)
  conflict(()=>f.action('archive',{...ids(row),confirm:true,allowReported:true}))
  assert.equal(f.order('held').verdict,null)
})

test('adopting a protected reply is explicit and never archives a one-shot member',async t=>{
  const f=graph(t,{...autoReviewConfig,onReport:events=>[assess(events[0].messageId,'hold')]})
  await f.submit(cliJob('held',{oneShot:true}))
  f.worker('held').finish()
  await f.settle()
  const row=f.order('held')
  assert.equal(row.assessment.verdict,'hold')
  const finish={...ids(row),requestId:randomUUID(),verdict:'accept',text:'Checked the held reply.',finishReply:true,continueWith:[]}
  conflict(()=>f.action('review',{...finish,finishReply:false}))
  conflict(()=>f.action('review',{...finish,continueWith:undefined}))
  conflict(()=>f.action('review',{...finish,taskVersion:row.version+1}))
  assert.equal(f.order('held').verdict,null)
  const receipt=f.action('review',finish)
  await f.settle()
  assert.deepEqual(f.action('review',finish),receipt)
  assert.equal(f.order('held').verdict,'accepted')
  assert.equal(f.order('held').archived,0)
  assert.equal(f.runs.size,1)
})

test('changing a prerequisite invalidates a pending decision on the dependent reply',async t=>{
  const f=graph(t)
  await f.submit(job('source'),job('dependent',['source']))
  f.worker('source').finish()
  await f.settle()
  const source=f.order('source')
  f.review(source)
  await f.settle()
  f.worker('dependent').finish()
  await f.settle()
  const dependent=f.order('dependent')
  assert.equal(dependent.status,'review')
  assert.equal(dependent.reported,false)
  const decision={...ids(dependent),verdict:'accept',text:'Use the dependent reply.',finishReply:true,continueWith:[]}
  f.action('revise',{...ids(source),text:'The source requirements changed.'})
  conflict(()=>f.action('review',decision))
  assert.equal(f.order('dependent').verdict,null)
  assert.equal(f.runs.size,2)
})

// Inject verification outcomes into the temporary workbench. The scheduler,
// delivery, receipt lookup and review still run against its actual tables.
function workspaceFixture(f,...checks) {
  f.store.cli.jobs.prepare=async ()=>({path:f.home})
  f.store.cli.jobs.verify=async messageId=>{
    const status=checks.shift()
    const result={status,paths:['sample.txt'],passed:status==='passed'}
    if(status) {
      const db=new DatabaseSync(join(f.home,'workbench.sqlite'))
      try {
        db.prepare('INSERT INTO run_evidence(message_id,verification) VALUES(?,?)').run(messageId,JSON.stringify(result))
      } finally {db.close()}
    }
    return result
  }
}

test('only the original workspace check and explicit confirmation can release a dependency',async t=>{
  const f=graph(t,{policy:'cli'})
  workspaceFixture(f,'unverified')
  await f.submit(cliJob('change',{mode:'workspace'}),job('dependent',['change']))
  f.worker('change').finish()
  await f.settle()
  const original=f.order('change')
  assert.equal(original.status,'review')
  const accept={...ids(original),verdict:'accept',text:'Checked the patch.',continueWith:[f.order('dependent').id]}
  conflict(()=>f.action('review',accept))
  conflict(()=>f.action('review',{...accept,workspaceChecked:'true'}))
  conflict(()=>f.action('review',{...accept,workspaceChecked:true,finishReply:true,continueWith:[]}))
  assert.equal(f.order('dependent').status,'queued')
  assert.equal(f.order('change').verdict,null)
  f.action('review',{...accept,workspaceChecked:true})
  await f.settle()
  assert.equal(f.order('dependent').status,'running')
  assert.equal(f.order('change').verdict,'accepted')
})

test('a later passing check cannot replace missing, failed or invalid evidence on the original run',async t=>{
  const f=graph(t,{policy:'cli'})
  workspaceFixture(f,null,'failed','invalid','passed')
  let member
  for(const key of ['missing','failed','invalid','passed']) {
    await f.submit(cliJob(key,{mode:'workspace',member}))
    f.worker(key).finish()
    await f.settle()
    const row=f.order(key)
    assert.equal(row.status,'review')
    member??=row.threadId
    assert.equal(row.threadId,member)
  }
  const finish={verdict:'accept',text:'Checked the files.',continueWith:[],finishReply:true,workspaceChecked:true}
  for(const key of ['missing','failed','invalid']) {
    conflict(()=>f.action('review',{...finish,...ids(f.order(key))}))
    assert.equal(f.order(key).verdict,null)
  }
  const passed=f.order('passed')
  conflict(()=>f.action('review',{...finish,...ids(passed),workspaceChecked:false}))
  f.action('review',{...finish,...ids(passed)})
  assert.equal(f.order('passed').verdict,'accepted')
  assert.equal(f.order('passed').archived,0)
})
