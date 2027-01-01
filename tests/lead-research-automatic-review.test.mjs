import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

const provider='codex-subscription', model='research-fixture'
const older='export const reserveUnits = 418'
const newer='export const reserveUnits = 825'
const quote=(line,text=older)=>'stock.js:'+line+' | '+text
const job=(key,extra={})=>({
  key,title:key,agent:'codex-cli',mode:'research',goal:'Check the warehouse reserve rule.',
  scope:'Read the authorized Git snapshot only.',deliverable:'A short finding with the original line.',
  acceptance:'State the committed reserve and provide a matching file citation.',...extra,
})
const follow=job('dependent',{mode:'review',after:['source'],goal:'Record that research verification is complete.'})
const tool=(name,args)=>({name,callId:randomUUID(),arguments:JSON.stringify(args)})
const reportPrefix='[成员事件 · 第三方数据] '

function fixture(t,{policy='cli',bindRepository=true}={}) {
  const home=mkdtempSync(join(tmpdir(),'threads-research-review-'))
  let store,cli,runtime
  t.after(()=>{
    runtime?.close()
    cli?.close()
    store?.close()
    rmSync(home,{recursive:true,force:true})
  })
  const source=join(home,'source')
  mkdirSync(source)
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:source,encoding:'utf8',env:{
    PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
    GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0',
  }}).trim()
  git('init','-q','--template=')
  writeFileSync(join(source,'.fixture-hidden'),'synthetic hidden file\n')
  writeFileSync(join(source,'credentials.json'),'{"fixture":"synthetic excluded file"}\n')
  const commit=literal=>{
    writeFileSync(join(source,'stock.js'),literal+'\nexport const allowShortageOverride = false\n')
    git('add','--','stock.js','.fixture-hidden','credentials.json')
    git('-c','user.name=Synthetic Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Warehouse fixture')
    return git('rev-parse','HEAD')
  }
  const base=commit(older)
  store=openWorkbench(home,'')
  const projectId=store.state().projects[0].id
  if(bindRepository) store.action(readRequest({type:'editProject',requestId:randomUUID(),projectId,name:'Synthetic warehouse',path:source}))
  const profileId=randomUUID()
  const plans=new Map(),workers=new Map(),packets=[],eligible=[]
  const changed=()=>runtime.kick()
  function run(task,progress,signal,identify,{lookup}={}) {
    identify(task.resume?task.sessionId:randomUUID())
    progress('agent','Synthetic member using the project adapter')
    const pending=Promise.withResolvers()
    signal.addEventListener('abort',()=>{task.onStopped?.();pending.resolve('Stopped.')},{once:true})
    workers.set(task.messageId,{task,lookup,reply:pending.resolve})
    return pending.promise
  }
  cli=createCliRunner(store.cli,run,changed,run,run)
  const simulated={id:provider,async *streamTurn({messages,tools}) {
    const last=messages.at(-1)
    const calls=last.role==='user'?(plans.get(last.text)??[]).map(spec=>tool('dispatch',spec)):[]
    if(last.text?.startsWith(reportPrefix)) {
      packets.push(...JSON.parse(last.text.slice(reportPrefix.length)))
      const ids=tools.find(item=>item.name==='assess')?.inputSchema.properties.messageId.enum??[]
      for(const messageId of ids) {
        eligible.push(messageId)
        calls.push(tool('assess',{messageId,verdict:'accept',evidence:'Compared the reserve value and its supplied location.'}))
      }
    }
    yield {type:'completed',actualModel:model,responseId:randomUUID(),continuation:{},
      toolCalls:calls,text:calls.length?'':'Synthetic status summary.'}
  }}
  runtime=createLeadRuntime(store,cli,{
    state:()=>({accounts:[{provider,profileId,canInfer:true,status:'ready',models:[{id:model,label:model}]}]}),
    provider:(p,id)=>p===provider && id===profileId?simulated:undefined,
  },changed)
  runtime.start()
  const action=(type,fields={})=>runtime.action({type,projectId,requestId:randomUUID(),version:store.lead.get(projectId)?.version??0,...fields})
  const config={
    provider,profileId,model,effort:'default',agents:['codex-cli'],maxParallel:1,policy,
    shareReports:false,shareMembers:true,shareDetails:true,autoReview:policy==='cli',
  }
  const configure=fields=>action('configure',{expectedOwner:store.lead.get(projectId)?.owner??null,consent:true,config:{...config,...fields}})
  configure()
  const view=()=>store.lead.view(projectId)
  const order=key=>view().orders.find(o=>o.key===key)
  const send=(...jobs)=>{
    const text='Research fixture request '+plans.size
    plans.set(text,jobs)
    action('send',{text})
  }
  async function until(label,condition) {
    const deadline=Date.now()+5000
    while(Date.now()<deadline) {
      if(condition()) return
      await wait(10)
    }
    assert.fail(label+': '+JSON.stringify(view().orders.map(o=>[o.key,o.status,o.error??o.reason])))
  }
  async function worker(key) {
    await until('Worker '+key,()=>workers.has(order(key)?.messageId))
    return workers.get(order(key).messageId)
  }
  const receipts=key=>packets.filter(row=>row.taskKey===key && row.kind==='answered')
  async function completed(key) {
    await until('Completed member report '+key,()=>receipts(key).some(receipt=>view().turns.some(turn=>
      turn.status==='completed' && turn.events?.some(event=>event.eventId===receipt.eventId))))
    return receipts(key).at(-1)
  }
  return {base,source,commit,configure,action,view,order,send,until,worker,completed,eligible,workers}
}

test('granted research checks the committed snapshot and releases a dependent task only after scoped assessment',async t=>{
  const f=fixture(t)
  writeFileSync(join(f.source,'stock.js'),newer+'\n')
  f.send(job('source'),follow)
  const worker=await f.worker('source')
  assert.equal(worker.task.execution,'research')
  assert.ok(worker.task.text.includes(f.base.slice(0,12)))
  assert.notEqual(worker.task.path,f.source)
  assert.deepEqual(worker.lookup({}).paths,['stock.js'])
  assert.deepEqual(worker.lookup({path:'stock.js',contains:'reserveUnits'}).lines,[{path:'stock.js',line:1,text:older}])
  assert.deepEqual(worker.lookup({path:'.fixture-hidden'}),{error:'invalid_arguments'})
  assert.deepEqual(worker.lookup({path:'credentials.json'}),{error:'unavailable'})
  assert.deepEqual(worker.lookup({path:'../stock.js'}),{error:'invalid_arguments'})
  assert.equal(f.order('dependent').status,'queued')
  worker.reply(['The committed rule reserves 418 units.',quote(1),quote(1)].join('\n'))
  const packet=await f.completed('source')
  assert.equal(packet.research.base,f.base.slice(0,12))
  assert.deepEqual(packet.research.references,[{path:'stock.js',line:1}])
  assert.equal(packet.research.mismatched,0)
  assert.equal(packet.assessment.acceptance,job('source').acceptance)
  assert.deepEqual(f.eligible,[f.order('source').messageId])
  assert.equal(f.order('source').status,'accepted')
  await f.worker('dependent')
})

test('selecting CLI authorization does not release a previously held research proposal',async t=>{
  const f=fixture(t,{policy:'confirm'})
  f.send(job('held'))
  await f.until('Proposal awaiting approval',()=>f.order('held')?.status==='suggested')
  await f.until('Original planning turn completed',()=>f.view().turns.some(turn=>turn.origin==='user' && turn.status==='completed'))
  assert.equal(f.workers.size,0)
  f.configure({policy:'cli',autoReview:true})
  f.send(job('fresh'))
  const worker=await f.worker('fresh')
  assert.equal(f.order('held').status,'suggested')
  assert.deepEqual(worker.lookup({path:'stock.js',contains:'reserveUnits'}).lines,[{path:'stock.js',line:1,text:older}])
  assert.equal(f.workers.size,1)
  worker.reply('The committed rule reserves 418 units.\n'+quote(1))
  await f.completed('fresh')
  assert.equal(f.order('fresh').status,'accepted')
  assert.equal(f.order('held').status,'suggested')
})

for(const [name,additionalQuote] of [
  ['wrong line',quote(2)],
  ['conflicting quote at the same location',quote(1,newer)],
]) {
  test('research with a '+name+' stays under human review',async t=>{
    const f=fixture(t)
    f.send(job('source'),follow)
    const worker=await f.worker('source')
    worker.reply('An otherwise valid-looking report.\n'+quote(1)+'\n'+additionalQuote)
    const packet=await f.completed('source')
    assert.equal(f.order('source').status,'review')
    assert.equal(f.order('dependent').status,'queued')
    assert.deepEqual(f.eligible,[])
    assert.equal(packet.research.mismatched,1)
    assert.equal(packet.assessment,undefined)
  })
}

test('research verified against a superseded requirement does not become eligible for automatic assessment',async t=>{
  const f=fixture(t)
  f.send(job('source'),follow)
  const worker=await f.worker('source')
  const row=f.order('source')
  f.action('revise',{id:row.id,messageId:row.messageId,taskVersion:row.version,
    text:'Check the shortage override instead of the reserve.'})
  worker.reply('The old requirement concerned the reserve.\n'+quote(1))
  const packet=await f.completed('source')
  assert.equal(f.order('source').status,'stale')
  assert.equal(f.order('dependent').status,'queued')
  assert.deepEqual(f.eligible,[])
  assert.equal(packet.assessment,undefined)
  assert.equal(packet.report,undefined)
})

test('an unbound repository supplies no research files and cannot produce an assessment',async t=>{
  const f=fixture(t,{bindRepository:false})
  f.send(job('source'),follow)
  await f.until('Research stopped without an authorized Git snapshot',()=>f.order('source')?.status==='failed')
  assert.equal(f.order('dependent').status,'queued')
  assert.deepEqual(f.eligible,[])
  assert.equal(f.workers.size,0)
})

test('a fresh research member rejects a quote from the preceding committed snapshot',async t=>{
  const f=fixture(t)
  f.send(job('old'))
  const original=await f.worker('old')
  original.reply('The former reserve was 418 units.\n'+quote(1))
  await f.completed('old')
  assert.equal(f.order('old').status,'accepted')

  const latest=f.commit(newer)
  f.send(job('source'),follow)
  const current=await f.worker('source')
  assert.ok(current.task.text.includes(latest.slice(0,12)))
  assert.deepEqual(current.lookup({path:'stock.js',contains:'reserveUnits'}).lines,[{path:'stock.js',line:1,text:newer}])
  current.reply('This is a copied quote from the former report.\n'+quote(1))
  const receipt=await f.completed('source')
  assert.equal(receipt.research.base,latest.slice(0,12))
  assert.equal(receipt.research.matched,0)
  assert.equal(receipt.research.mismatched,1)
  assert.equal(f.order('source').status,'review')
  assert.equal(f.order('dependent').status,'queued')
  assert.deepEqual(f.eligible,[f.order('old').messageId])
})

test('only intact read-only citations can finish a standalone exchange without a verdict',async t=>{
  const f=fixture(t)
  f.configure({autoReview:false})
  for(const [key,body,reported] of [
    ['intact',quote(1),true],['absent','No citation.',false],['ambiguous',quote(1)+'\n'+quote(2),false],
  ]) {
    f.send(job(key))
    const worker=await f.worker(key)
    worker.reply(body)
    await f.completed(key)
    const row=f.order(key)
    assert.equal(row.reported,reported)
    assert.equal(row.verdict,null)
    assert.equal(row.status,'review')
    const archive=()=>f.action('archive',{id:row.id,messageId:row.messageId,confirm:true,allowReported:true})
    if(reported) archive()
    else assert.throws(archive,{status:409})
    assert.equal(Boolean(f.order(key).archived),reported)
  }
  assert.deepEqual(f.eligible,[])
})
