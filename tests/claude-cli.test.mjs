import assert from 'node:assert/strict'
import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {claudeSessionBusy} from '../packages/adapters/src/claude.ts'
import {claudeArgs,parseClaudeEvent,executeClaude} from '../packages/adapters/src/claude-cli.ts'
import {callBridgeRpc} from '../packages/adapters/src/antigravity-session.ts'

test('CLI launches a specific session with no interactive tools and filters internal events',()=>{
  const sessionId=randomUUID()
  const job={sessionId,model:'sonnet',effort:'medium'}
  const args=claudeArgs(job)
  assert.deepEqual(args.slice(-2),['--session-id',sessionId])
  assert.deepEqual(claudeArgs({...job,resume:true}).slice(-2),['--resume',sessionId])
  assert.equal(args[args.indexOf('--tools')+1],'')
  const profile=join(tmpdir(),'settings.json')
  const gateway=claudeArgs(job,profile)
  assert.equal(gateway[gateway.indexOf('--settings')+1],profile)
  assert.ok(gateway.includes('--restricted'))
  assert.equal(args.includes('--settings'),false)
  assert.throws(()=>claudeArgs(job,'./untrusted.json'))
  for(const model of ['--help','../leak','MiniMax-M4 --settings','MiniMax-M4\n','https://api.example','MiniMax-'+ 'x'.repeat(122)]) {
    assert.throws(()=>claudeArgs({...job,model}))
  }
  const local=claudeArgs({...job,resume:true,model:'default',effort:'default'},profile)
  assert.ok(!local.includes('--model') && !local.includes('--effort'))
  assert.deepEqual(local.slice(-2),['--resume',sessionId])
  for(const model of ['MiniMax-M4','MiniMax-M4-Highspeed','MiniMax-M2.5','claude-sonnet-4-6','minimax/MiniMax-M3']) {
    const flags=claudeArgs({...job,resume:true,model},profile)
    assert.equal(flags[flags.indexOf('--model')+1],model)
    assert.equal(flags[flags.indexOf('--settings')+1],profile)
    assert.deepEqual(flags.slice(-2),['--resume',sessionId])
  }
  const delta = type=>parseClaudeEvent({type:'stream_event',session_id:sessionId,event:{
    type:'content_block_delta',delta:{type,text:'public',thinking:'never'}}})
  assert.equal(delta('thinking_delta'),undefined)
  assert.equal(delta('input_json_delta'),undefined)
  assert.deepEqual(delta('text_delta'),{kind:'delta',text:'public',sessionId})
  assert.equal(parseClaudeEvent({type:'result',subtype:'success',is_error:true,result:'bad'}).kind,'error')
})

async function fixture(t,run) {
  const home=mkdtempSync(join(tmpdir(),'th-cli-'))
  const coordinatorId=randomUUID()
  const store=openWorkbench(home)
  const {id:projectId,path}=store.state().projects[0]
  store.action(readRequest({type:'bindCoordinator',projectId,sessionId:coordinatorId,requestId:randomUUID()}),
    {path,session:{id:coordinatorId,name:'Demo'}})
  store.close()
  const jobs=[]
  let service,origin
  async function stop() {
    const closed=once(service.server,'close')
    service.close()
    await closed
  }
  async function start() {
    service=createWorkbenchServer(home,join(home,'no-codex'),{dir:join(home,'absent')},undefined,
      run ?? ((job,progress,signal)=>new Promise((resolve,reject)=>jobs.push({job,progress,signal,resolve,reject}))))
    service.server.listen(0,'127.0.0.1')
    await once(service.server,'listening')
    origin='http://127.0.0.1:'+service.server.address().port
  }
  t.after(async()=>{await stop();rmSync(home,{recursive:true,force:true})})
  await start()
  const rpc=(method,params={})=>callBridgeRpc(service.antigravitySocketPath,method,{coordinatorId,requestId:randomUUID(),...params})
  const post=async data=>(await fetch(origin+'/api/action',{method:'POST',headers:{origin,'content-type':'application/json'},
    body:JSON.stringify({requestId:randomUUID(),projectId,...data})})).status
  const state=async()=>(await (await fetch(origin+'/api/state')).json()).projects[0]
  const request={requestId:randomUUID(),title:'Review',model:'sonnet',effort:'medium',text:'Check #1'}
  return {rpc,post,state,jobs,request,restart:async()=>{await stop();await start()}}
}

test('coordinator owns dispatch, streamed progress, report, archive, restart and named follow-up',async t=>{
  const {rpc,post,state,jobs,request,restart}=await fixture(t)
  await assert.rejects(rpc('team/start',{...request,coordinatorId:randomUUID()}))
  assert.equal(await post({type:'team/start',...request}),400)
  const receipt=await rpc('team/start',request)
  const {threadId,messageId}=receipt
  assert.deepEqual(await rpc('team/start',request),receipt)
  await assert.rejects(rpc('team/start',{...request,text:'changed'}))
  assert.equal(jobs.length,1)
  const first=jobs[0]
  await assert.rejects(rpc('team/archive',{threadId}))
  await assert.rejects(rpc('team/follow',{threadId,text:'collision'}))
  first.progress('agent','ready')
  first.progress('commentary','two')
  first.progress('commentary',' words')
  await delay(125)
  const current=await state()
  assert.equal(current.messages.find(m=>m.activity).activity.steps.at(-1).text,'two words')
  assert.equal(await post({type:'setStatus',threadId,status:'done'}),403)
  assert.equal(await post({type:'bindThread',threadId,sessionId:null}),403)
  assert.equal(await post({type:'cliSettings',threadId,model:'opus',effort:'high'}),200)
  assert.equal(first.job.model,'sonnet')
  first.resolve('ready to review')
  await delay(5)
  assert.equal((await rpc('threads/result',{messageId})).reply,'ready to review')
  assert.equal(await rpc('threads/result',{messageId,coordinatorId:randomUUID()}),null)
  await rpc('team/archive',{threadId})
  await assert.rejects(rpc('team/follow',{threadId,text:'after archive'}))
  await restart()
  const saved=await state()
  assert.equal(saved.threads[0].status,'done')
  assert.equal(saved.messages.filter(m=>!m.threadId && m.text==='ready to review').length,1)
  assert.equal(saved.messages.find(m=>m.activity).activity.status,'completed')
  assert.deepEqual(await rpc('team/start',request),receipt)
  assert.equal(jobs.length,1)
  await rpc('team/restore',{threadId})
  await rpc('team/follow',{threadId,text:'Review #2'})
  assert.equal(jobs[1].job.resume,true)
  assert.equal(jobs[1].job.sessionId,first.job.sessionId)
  assert.equal(jobs[1].job.effort,'high')
  assert.equal(jobs[1].job.model,'opus')
})

test('restart interrupts a partial answer, ignores late completion and never auto-replays',async t=>{
  const {rpc,jobs,restart,request,state}=await fixture(t)
  const original=await rpc('team/start',request)
  jobs[0].progress('agent','ready')
  jobs[0].progress('commentary','partial')
  await restart()
  assert.ok(jobs[0].signal.aborted)
  jobs[0].resolve('late')
  const {threadId}=original
  assert.equal((await rpc('threads/result',original)).delivery,'unknown')
  assert.deepEqual(await rpc('team/start',request),original)
  await assert.rejects(rpc('team/follow',{threadId,text:'again'}))
  await assert.rejects(rpc('team/archive',{threadId}))
  assert.equal(jobs.length,1)
  await assert.rejects(rpc('team/resolve',{threadId,messageId:randomUUID()}))
  await rpc('team/resolve',original)
  await rpc('team/archive',{threadId})
  assert.equal((await state()).messages.some(m=>m.text==='late'),false)
})

function fakeCli(t) {
  const dir=mkdtempSync(join(tmpdir(),'claude-stream-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const executable=join(dir,'claude')
  writeFileSync(executable,`#!/usr/bin/env node
const session_id=process.argv.at(-1)
function emit(data){console.log(JSON.stringify({session_id,...data}))}
let prompt=''
process.stdin.on('data',x=>prompt+=x)
process.stdin.on('end',()=>{
  if (prompt==='no-init') process.exit(1)
  console.log('test banner')
  emit({type:'system',subtype:'init'})
  if(prompt==='quota'){
    emit({type:'result',is_error:true,subtype:'error_during_execution',errors:['429 rate limit SECRET-REJECT']})
    process.exitCode=1
    return
  }
  if(prompt==='gateway') {
    if(!process.argv.includes('--resume') || process.argv[process.argv.indexOf('--model')+1]!=='MiniMax-M4' ||
      process.argv.includes('--effort')) process.exit(1)
    emit({type:'assistant',message:{model:'gateway-minimax-m4'}})
  }
  if(prompt==='many') {
    for(let i=0;i<90;i++) emit({type:'user',result:'discarded-'+('0'.repeat(100000))})
  }
  if(prompt==='denied'){
    emit({type:'result',subtype:'success',is_error:true,result:'Your account is on hold. INTERNAL'})
    process.exitCode=1
    return
  }
  emit({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'partial'}}})
  if (prompt==='cut') return
  emit({type:'result',subtype:'success',session_id:prompt==='mismatch'?'elsewhere':session_id,
    result:prompt==='long'?'📋'.repeat(55000):process.argv.includes('--resume')?'following up':'initial answer'})
})
`,{mode:0o700})
  return (job,progress,signal)=>executeClaude(executable,job,progress,signal)
}

async function outcome(rpc,receipt){
  for(let i=0;i<100;i++){
    const out=await rpc('threads/result',receipt)
    if(out.delivery!=='running') return out
    await delay(25)
  }
  assert.fail('CLI did not exit')
}

test('an explicit rejection can be archived and restored without fabricating a successful reply',async t=>{
  const {rpc,state,request,restart}=await fixture(t,fakeCli(t))
  const initial=await rpc('team/start',{...request,text:'denied'})
  const receipt=await outcome(rpc,initial)
  assert.equal(receipt.delivery,'failed')
  assert.match(receipt.error,/账号暂停/)
  assert.equal(receipt.reply,null)
  assert.doesNotMatch(JSON.stringify(await state()),/INTERNAL/)
  const {threadId}=initial
  const original=(await state()).threads[0].sessionId
  await rpc('team/archive',{threadId})
  await restart()
  await rpc('team/restore',{threadId})
  const next=await rpc('team/follow',{threadId,text:'recheck'})
  assert.equal((await outcome(rpc,next)).reply,'following up')
  assert.equal((await state()).threads[0].sessionId,original)
  assert.deepEqual(await rpc('threads/result',initial),receipt)
})

test('process exits and mismatched sessions cannot submit partial results or re-run on retry',async t=>{
  const {rpc,state,request}=await fixture(t,fakeCli(t))
  for(const text of ['no-init','cut','mismatch']){
    const data={...request,requestId:randomUUID(),text}
    const task=await rpc('team/start',data)
    const outcomeRow=await outcome(rpc,task)
    assert.equal(outcomeRow.delivery,text==='no-init'?'failed':'unknown')
    assert.equal(outcomeRow.reply,null)
    if(text==='cut') assert.match(outcomeRow.error,/完整结果/)
    if(text==='mismatch') assert.match(outcomeRow.error,/会话编号/)
    assert.deepEqual(await rpc('team/start',data),task)
  }
  const p=await state()
  assert.equal(p.threads.length,3)
  assert.equal(p.messages.filter(m=>m.kind==='reply').length,0)
  const notifications=p.messages.filter(m=>m.kind==='report')
  assert.deepEqual(notifications.map(m=>m.reportStatus),['failed','unknown','unknown'])
  assert.ok(notifications.every(m=>!m.text.includes('partial')))
})

test('a long confirmed result stays answered with a clearly labelled preview and can resume',async t=>{
  const {rpc,request}=await fixture(t,fakeCli(t))
  const task=await rpc('team/start',{...request,text:'long'})
  const {delivery,reply}=await outcome(rpc,task)
  assert.equal(delivery,'answered')
  assert.match(reply,/仅为节选/)
  assert.ok(reply.length<=100_000 && reply.isWellFormed())
  const next=await rpc('team/follow',{threadId:task.threadId,text:'continue'})
  assert.equal((await outcome(rpc,next)).reply,'following up')
})

test('a separate live CLI owner blocks recovery even without a desktop socket',t=>{
  const dir=mkdtempSync(join(tmpdir(),'cli-owner-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const sessionId=randomUUID()
  writeFileSync(join(dir,'9.json'),JSON.stringify({pid:9,sessionId,entrypoint:'cli',procStart:'123'}),{mode:0o600})
  assert.equal(claudeSessionBusy(sessionId,{dir,isRunning:(pid,start)=>pid===9&&start==='123'}),true)
  assert.equal(claudeSessionBusy(sessionId,{dir,isRunning:()=>false}),false)
})

test('switch a confirmed member to MiniMax, keep the session and expose the gateway receipt separately',async t=>{
  const {rpc,post,state,request,restart}=await fixture(t,fakeCli(t))
  const task=await rpc('team/start',request)
  assert.equal((await outcome(rpc,task)).delivery,'answered')
  const {threadId}=task, {sessionId}=(await state()).threads[0]
  const settings={type:'cliSettings',threadId,model:'MiniMax-M4',effort:'default'}
  assert.equal(await post({...settings,model:'--settings'}),400)
  assert.equal(await post(settings),200)
  await restart()
  const next=await rpc('team/follow',{threadId,text:'gateway'})
  assert.equal((await outcome(rpc,next)).delivery,'answered')
  const member=(await state()).threads[0]
  assert.equal(member.sessionId,sessionId)
  assert.equal(member.model,'MiniMax-M4')
  assert.equal(member.usage.model,'gateway-minimax-m4')
  assert.equal(member.effort,'default')
  assert.equal(await post({...settings,model:'default'}),200)
  assert.equal((await state()).threads[0].model,'default')
})

test('discard large tool streams incrementally and report an explicit provider limit without raw errors',async t=>{
  const {rpc,state,request}=await fixture(t,fakeCli(t))
  const task=await rpc('team/start',{...request,text:'many'})
  assert.equal((await outcome(rpc,task)).delivery,'answered')
  const next=await rpc('team/follow',{threadId:task.threadId,text:'quota'})
  const result=await outcome(rpc,next)
  assert.equal(result.delivery,'failed')
  assert.match(result.error,/额度/)
  assert.doesNotMatch(JSON.stringify(await state()),/SECRET-REJECT|discarded-/)
})
