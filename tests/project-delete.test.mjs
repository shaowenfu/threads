import assert from 'node:assert/strict'
import {pngData} from './fixtures/pasted-images.mjs'
import {randomUUID} from 'node:crypto'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {openWorkbench, readRequest} from '../apps/web/src/workbench-store.ts'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(),'threads-project-delete-'))
  let store = openWorkbench(home)
  const apply = (input, check)=>store.action(readRequest(input),check)
  const act = (input, check)=>apply({requestId:randomUUID(),...input},check)
  const first = store.state().projects[0].id
  const create = {type:'createProject',requestId:randomUUID(),name:'Keep Project'}
  const other = apply(create).id
  const path = join(home,'source')
  mkdirSync(path)
  const original = join(path,'original.txt')
  writeFileSync(original,'user file')
  act({type:'editProject',projectId:first,name:'Delete Project',path})
  function reopen() {
    store.close()
    store = openWorkbench(home)
    return store
  }
  t.after(()=>{
    store.close()
    rmSync(home,{recursive:true,force:true})
  })
  const raw = new DatabaseSync(join(home,'workbench.sqlite'))
  t.after(()=>raw.close())
  return {home,store,apply,act,first,other,create,path,original,raw,reopen}
}

test('project deletion requires the exact name and removes scoped database history while retaining files', t=>{
  const {home,store,act,first,other,path,original,raw} = fixture(t)
  const coordinatorId = randomUUID()
  const session = {id:coordinatorId,name:'Managed lead'}
  act({type:'createCoordinator',projectId:first},{path,session})
  store.identifyLead(first,coordinatorId,randomUUID())
  const keepId = act({type:'message',projectId:other,text:'keep this record'}).id
  const otherCoordinator = randomUUID()
  act({type:'editProject',projectId:other,name:'Keep Project',path})
  act({type:'bindCoordinator',projectId:other,sessionId:otherCoordinator},
    {path,session:{id:otherCoordinator,name:'Independent lead'}})

  const share = {coordinatorId,requestId:randomUUID(),name:'contract',version:0,text:'delete this context'}
  store.brief.publish(share)
  const retained = randomUUID()
  store.brief.publish({...share,coordinatorId:otherCoordinator,requestId:retained,text:'keep this context'})
  act({type:'setMode',projectId:first,mode:'work'})
  store.brief.plan({coordinatorId,requestId:randomUUID(),version:0,plan:{
    goal:'Fixture plan',steps:[{id:'one',title:'Check',owner:'Coordinator',critical:true,status:'pending'}],
  }})
  const {task} = store.cli.request('start',{coordinatorId,requestId:randomUUID(),provider:'claude-cli',
    title:'Fixture assignment',text:'Check the example.',model:'sonnet',effort:'medium',
    execution:'workspace',context:{name:'contract',version:1}})
  store.cli.jobs.saveUsage(task.messageId,{model:'fixture',input:12})
  store.cli.finish(task.messageId,'answered','Fixture answer')
  const [briefTask] = store.brief.read({coordinatorId}).tasks
  const threadId = act({type:'createThread',projectId:first,title:'Desktop member'}).id
  const childSession = randomUUID()
  act({type:'bindThread',projectId:first,threadId,provider:'antigravity',sessionId:childSession},{
    path,session:{id:childSession,name:'Desktop member'},
  })
  const {id:reportId} = store.report({sessionId:childSession,requestId:randomUUID(),text:'Child report'})
  const report = store.pending().find(row=>row.messageId===reportId)
  assert.ok(store.update(report,{delivery:'sending'}))
  assert.ok(store.update({...report,delivery:'sending'},{delivery:'answered',reply:'Acknowledged'}))
  const imageId = act({type:'message',projectId:first,threadId,text:'Clipboard fixture',
    pictures:[pngData]}).id
  const imageName = raw.prepare('SELECT name FROM pasted_images WHERE message_id=?').get(imageId).name
  const workspace = join(home,'task-workspaces','fixture')
  mkdirSync(workspace,{recursive:true})
  writeFileSync(join(workspace,'candidate.txt'),'unmerged work')
  store.sync({projectId:first,sessionId:coordinatorId,path,lastTurn:null},{
    latest:'turn',turns:[{id:'turn',clients:[],entries:[
      {id:'fixture-desktop-item',kind:'prompt',text:'Desktop history',createdAt:1,attachments:[]},
    ]}],
  })

  const batch = randomUUID()
  const replay = randomUUID()
  raw.prepare('INSERT INTO delivery_batches VALUES (?,?,?,?,?,?,NULL)').run(batch,first,coordinatorId,'fixture',path,'{}')
  raw.prepare('INSERT INTO delivery_grants VALUES (?,?,?,?)').run(task.messageId,batch,'code','[]')
  raw.prepare('INSERT INTO receipts VALUES (?,?,?)').run(replay,'opaque fingerprint',batch)
  raw.prepare('INSERT INTO replay_receipts VALUES (?,?)').run(replay,'fixture evidence')
  raw.prepare(`INSERT INTO team_exchanges(message_id,project_id,peer_thread_id,peer_session_id,peer_provider,question_id)
    VALUES (?,?,?,?,?,?)`).run(task.messageId,first,threadId,childSession,'antigravity',imageId)
  assert.equal(briefTask.status,'review')

  const before = store.state()
  for (const name of ['delete project','Delete Project ']) {
    assert.throws(()=>act({type:'deleteProject',projectId:first,name}),{status:409,message:/完全一致/})
  }
  assert.deepEqual(store.state(),before)
  assert.deepEqual(act({type:'deleteProject',projectId:first,name:'Delete Project'}),{id:first,changed:true})
  const [remaining] = store.state().projects
  assert.deepEqual(remaining,before.projects.find(project=>project.id===other))
  assert.ok(remaining.messages.some(message=>message.id===keepId))
  assert.deepEqual(store.bindings().map(binding=>binding.projectId),[other])
  assert.equal(store.target(coordinatorId,threadId),undefined)
  assert.equal(store.result(coordinatorId,task.messageId),undefined)
  assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(),[])
  for (const table of ['desktop_sync','desktop_items','deliveries','child_activity','child_bindings','cli_members',
    'child_reports','coordinator_requests','project_tasks','task_requirements','task_attempts',
    'context_inputs','work_plans','project_modes','delivery_batches','delivery_grants','replay_receipts',
    'team_exchanges','member_work','run_evidence','managed_leads','pasted_images']) {
    assert.equal(raw.prepare('SELECT count(*) AS count FROM '+table).get().count,0,table)
  }
  assert.deepEqual(raw.prepare('SELECT project_id AS project FROM shared_context').all().map(row=>row.project),[other])
  assert.deepEqual(raw.prepare('SELECT DISTINCT project_id AS project FROM project_events').all().map(row=>row.project),[other])
  assert.equal(raw.prepare('SELECT 1 FROM receipts WHERE request_id=?').get(share.requestId),undefined)
  assert.ok(raw.prepare('SELECT 1 FROM receipts WHERE request_id=?').get(retained))
  assert.equal(readFileSync(original,'utf8'),'user file')
  assert.equal(readFileSync(join(workspace,'candidate.txt'),'utf8'),'unmerged work')
  assert.ok(existsSync(join(home,imageName)))
})

test('running and queued turns block deletion until completed or withdrawn', t=>{
  const {store,act,first,other,path} = fixture(t)
  const session = {id:randomUUID(),name:'Coordinator'}
  const check = {path,session}
  act({type:'bindCoordinator',projectId:first,sessionId:session.id},check)
  const send = text=>act({type:'sendCoordinator',projectId:first,sessionId:session.id,text,mode:'queue'},check).id
  const run = send('first request')
  const scheduled = send('second request')
  const remove = ()=>act({type:'deleteProject',projectId:first,name:'Delete Project'})
  assert.throws(remove,{status:409,message:/正在运行或排队/})
  assert.ok(store.update(store.pending().find(row=>row.messageId===run),{delivery:'answered',reply:'Done'}))
  assert.throws(remove,{status:409,message:/正在运行或排队/})
  assert.equal(act({type:'deleteProject',projectId:other,name:'Keep Project'}).changed,true)
  act({type:'cancelCoordinator',projectId:first,messageId:scheduled})
  assert.equal(remove().changed,true)
  assert.deepEqual(store.state().projects,[])
})

test('delete receipts replay after reopening and do not recreate the last project', t=>{
  const {apply,act,first,other,create,reopen} = fixture(t)
  act({type:'deleteProject',projectId:first,name:'Delete Project'})
  const remove = {type:'deleteProject',requestId:randomUUID(),projectId:other,name:'Keep Project'}
  assert.deepEqual(apply(remove),{id:other,changed:true})
  const reopened = reopen()
  assert.deepEqual(reopened.state().projects,[])
  assert.deepEqual(apply(remove),{id:other,changed:false})
  assert.throws(()=>apply({...remove,name:'Changed request'}),{status:409})
  assert.deepEqual(apply(create),{id:other,changed:false})
  assert.deepEqual(reopened.state().projects,[])
})
