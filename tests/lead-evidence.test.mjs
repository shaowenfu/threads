import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {readRunEvidence,readSharedSource} from '../apps/web/src/lead-evidence.ts'
import {openWorkbench} from '../apps/web/src/workbench-store.ts'

const sourceBody='# 合成资料\n本次样例的约定。'
const hiddenSentinel='PRIVATE-FIXTURE-ONLY'
const report=`成员自报 ${hiddenSentinel}`

function fixture(t,{desktop=false}={}) {
  const home=mkdtempSync(join(tmpdir(),'threads-evidence-'))
  const store=openWorkbench(home)
  const projectId=store.state().projects[0].id
  store.close()
  const db=new DatabaseSync(join(home,'workbench.sqlite'))
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true})})
  const owner=randomUUID(),conversation=randomUUID(),profileId=randomUUID(),thread=randomUUID(),session=randomUUID()
  const turn=randomUUID(),order=randomUUID(),task=randomUUID(),message=randomUUID(),reply=randomUUID()
  const agent=desktop?'codex-desktop':'codex-cli', mode=desktop?'desktop':'workspace'
  const name='Café', context={name:name.normalize('NFD'),version:3}
  const spec={agent,mode,...(desktop?{member:thread,targetSession:session,targetName:hiddenSentinel}:{context})}
  const lead={projectId,owner,conversation,profileId,provider:'openrouter',version:7,active:true,local:true,
    agents:desktop?[]:[agent],shareSources:true,shareMembers:true,shareDetails:true,
    ...(desktop?{residents:[{threadId:thread,provider:agent,sessionId:session}]}:{})}
  const run=(sql,...args)=>db.prepare(sql).run(...args)
  const patchConfig=(field,value)=>run('UPDATE lead_settings SET config=json_set(config,?,json(?))','$.'.concat(field),JSON.stringify(value))
  const scope=check=>{
    db.exec('SAVEPOINT synthetic_case')
    try {check()} finally {db.exec('ROLLBACK TO synthetic_case; RELEASE synthetic_case')}
  }
  run('INSERT INTO coordinators VALUES (?,?,?)',projectId,owner,'Local fixture')
  run("INSERT INTO lead_control(project_id,role,kind) VALUES (?,'member','local')",projectId)
  run('INSERT INTO lead_settings VALUES (?,?,?,?,?,?)',projectId,owner,1,conversation,lead.version,JSON.stringify(lead))
  run("INSERT INTO lead_turns(id,project_id,owner,conversation,origin,status,created,updated) VALUES (?,?,?,?,'user','completed',0,0)",
    turn,projectId,owner,conversation)
  run("INSERT INTO lead_orders(id,turn_id,conversation,task_key,revision,spec,state,priority,created,updated) VALUES (?,?,?,'fixture',1,?,'sent',1,0,0)",
    order,turn,conversation,JSON.stringify(spec))
  run("INSERT INTO threads VALUES (?,?,'open','Synthetic member',0)",thread,projectId)
  run('INSERT INTO child_bindings(thread_id,session_id,session_name,provider) VALUES (?,?,?,?)',thread,session,hiddenSentinel,agent)
  if(!desktop) run('INSERT INTO cli_members(thread_id,coordinator_id,model,effort,confirmed) VALUES (?,?,?,?,?)',thread,owner,'default','default',1)
  run("INSERT INTO messages VALUES (?,?,?,'message',?,0)",message,projectId,thread,'Synthetic assignment')
  run("INSERT INTO messages VALUES (?,?,?,'message',?,0)",reply,projectId,thread,report)
  run("INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider,reply_id) VALUES (?,?,?,'answered',?,?)",
    message,session,hiddenSentinel,agent,reply)
  run('INSERT INTO coordinator_requests VALUES (?,?)',message,owner)
  run('INSERT INTO project_tasks VALUES (?,?,?,?,?,?,?,?)',task,projectId,owner,thread,'Fixture','Synthetic',2,4)
  run('INSERT INTO task_requirements VALUES (?,?,?)',task,2,hiddenSentinel)
  run("INSERT INTO task_attempts VALUES (?,?,?,?,?,?)",task,4,2,message,'accepted',hiddenSentinel)
  run('INSERT INTO receipts VALUES (?,?,?)',order,'synthetic dispatch receipt',message)
  if(!desktop) {
    run('INSERT INTO shared_context VALUES (1,?,?,?,?,?)',projectId,owner,name,context.version,sourceBody)
    run('INSERT INTO context_inputs VALUES (?,1)',message)
  }
  return {db,lead,run,scope,patchConfig,message,reply,thread,session,task,turn,order,agent,name}
}

test('run evidence identifies the current delivery and separates machine checks, self report and human verdict',t=>{
  const f=fixture(t)
  const {db,lead,message,task,run}=f
  const check=(status)=>({status,detail:hiddenSentinel,command:hiddenSentinel,path:hiddenSentinel,output:hiddenSentinel})
  const verification={status:'passed',reason:hiddenSentinel,base:hiddenSentinel,paths:[hiddenSentinel],digest:hiddenSentinel,
    patchPath:hiddenSentinel,baseline:check('assertion'),candidate:check('pass'),
    project:{baseline:check('pass'),candidate:check('pass')}}
  run('INSERT INTO run_evidence VALUES (?,?,?)',message,JSON.stringify({model:hiddenSentinel}),JSON.stringify(verification))
  const evidence=()=>readRunEvidence(db,lead,message)
  assert.deepEqual(evidence(),{messageId:message,taskId:task,version:2,attempt:4,execution:'workspace',verification:'passed',
    memberReport:{available:true},projectTest:{baseline:'pass',candidate:'pass'},independentAcceptance:{baseline:'assertion',candidate:'pass'},
    recordedReview:{verdict:'accepted',hasEvidence:true}})
  assert.ok(!JSON.stringify(evidence()).includes(hiddenSentinel))
  assert.equal(readSharedSource(db,lead,message),sourceBody)
  assert.equal(readRunEvidence(db,lead,f.reply),undefined)

  run('UPDATE run_evidence SET verification=?',JSON.stringify({status:hiddenSentinel,baseline:check(hiddenSentinel),
    project:{baseline:check('unavailable'),candidate:check('unavailable')}}))
  assert.equal(evidence().verification,null)
  assert.deepEqual(evidence().projectTest,{baseline:'unavailable',candidate:null})
  assert.deepEqual(evidence().independentAcceptance,{baseline:null,candidate:null})
  run('UPDATE run_evidence SET verification=?','{bad JSON')
  assert.equal(evidence().verification,null)
  run('UPDATE task_attempts SET verdict=NULL,evidence=NULL')
  run("UPDATE deliveries SET delivery='unknown'")
  assert.deepEqual(evidence().memberReport,{available:false})
  assert.deepEqual(evidence().recordedReview,{verdict:null,hasEvidence:false})
})

test('source reads require current matching permissions and the exact confirmed and current dispatch',t=>{
  const {db,lead,message,run,scope,patchConfig,order,thread,session,agent}=fixture(t)
  const read=(caller=lead,id=message)=>readSharedSource(db,caller,id)
  assert.equal(read(),sourceBody)
  for(const field of ['shareSources','shareMembers','shareDetails']) {
    assert.equal(read({...lead,[field]:false}),undefined,field+' missing from the caller')
    scope(()=>{patchConfig(field,false);assert.equal(read(),undefined,field+' withdrawn in the database')})
    scope(()=>{patchConfig(field,1);assert.equal(read(),undefined,field+' numeric coercion')})
  }
  for(const field of ['projectId','owner','profileId','conversation']) {
    assert.equal(read({...lead,[field]:randomUUID()}),undefined,field+' mismatch')
  }
  assert.equal(read({...lead,provider:'codex-subscription'}),undefined)
  assert.equal(read({...lead,active:false}),undefined)
  assert.equal(read({...lead,version:lead.version-1}),undefined)
  assert.equal(read({...lead,agents:[]}),undefined)
  assert.equal(read(lead,randomUUID()),undefined)

  function reject(sql,...args) {
    scope(()=>{run(sql,...args);assert.equal(read(),undefined,sql)})
  }
  reject("UPDATE lead_control SET role='coordinator'")
  reject('UPDATE lead_settings SET version=version+1')
  reject('UPDATE cli_members SET confirmed=0')
  reject('UPDATE cli_members SET coordinator_id=?',randomUUID())
  reject('UPDATE child_bindings SET session_id=?',randomUUID())
  reject("UPDATE child_bindings SET provider='agy-cli'")
  reject('UPDATE project_tasks SET attempt=attempt+1')
  reject('UPDATE project_tasks SET version=version+1')
  reject("UPDATE lead_orders SET state='suggested'")
  reject("UPDATE lead_orders SET spec=json_set(spec,'$.member',?)",randomUUID())
  reject("UPDATE lead_orders SET spec=json_set(spec,'$.context.name','Another source')")
  reject("UPDATE deliveries SET delivery='scheduled'")
  reject('DELETE FROM context_inputs')
  scope(()=>{patchConfig('agents',[]);assert.equal(read(),undefined)})
  scope(()=>{
    run('INSERT INTO shared_context VALUES (2,?,?,?,?,?)',lead.projectId,lead.owner,'Café',4,'Updated')
    assert.equal(read(),undefined)
    assert.equal(readRunEvidence(db,lead,message),undefined)
  })
  scope(()=>{
    run('INSERT INTO shared_context VALUES (2,?,?,?,?,?)',lead.projectId,randomUUID(),'Café',3,'Other owner')
    run('UPDATE context_inputs SET context_id=2')
    assert.equal(read(),undefined)
  })
  scope(()=>{
    const otherProject=randomUUID()
    run("INSERT INTO projects VALUES (?, 'Other project', '', '')",otherProject)
    run('INSERT INTO shared_context VALUES (2,?,?,?,?,?)',otherProject,lead.owner,'Café',3,'Other project')
    run('UPDATE context_inputs SET context_id=2')
    assert.equal(read(),undefined)
  })
  scope(()=>{
    run(`INSERT INTO lead_orders(id,turn_id,conversation,task_key,revision,spec,state,priority,created,updated)
      SELECT ?,turn_id,conversation,task_key,revision+1,spec,'suggested',priority,created,updated FROM lead_orders WHERE id=?`,randomUUID(),order)
    assert.equal(read(),undefined)
  })
  scope(()=>{
    const direct=randomUUID()
    run("INSERT INTO messages VALUES (?,?,?,'message',?,0)",direct,lead.projectId,thread,'Other message in the same member')
    run(`INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider,source) VALUES (?,?,?,'answered',?,'member-chat')`,
      direct,session,'Same member',agent)
    assert.equal(read(lead,direct),undefined)
    assert.equal(readRunEvidence(db,lead,direct),undefined)
  })
  assert.equal(read(),sourceBody)
})

test('resident evidence uses the exact current grant and the formal reply without exposing native identity',t=>{
  const {db,lead,message,scope,patchConfig}=fixture(t,{desktop:true})
  const read=(caller=lead)=>readRunEvidence(db,caller,message)
  assert.deepEqual(read().memberReport,{available:true})
  assert.equal(read().execution,'desktop')
  assert.equal(read().verification,null)
  assert.ok(!JSON.stringify(read()).includes(lead.residents[0].sessionId))
  assert.ok(!JSON.stringify(read()).includes(hiddenSentinel))
  assert.equal(readSharedSource(db,lead,message),undefined)
  assert.equal(read({...lead,residents:[]}),undefined)
  scope(()=>{patchConfig('residents',[]);assert.equal(read(),undefined)})
})
