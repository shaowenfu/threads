import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {chmodSync,cpSync,existsSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {lockWorkbenchServer,openWorkbench,readRequest} from '../../web/src/workbench-store.ts'
import {migrationGuard} from './migrate.mjs'

const build=resolve(import.meta.dirname,'../../..')
function sample(t) {
  const root=mkdtempSync(join(tmpdir(),'threads-guard-test-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const home=join(root,'synthetic'),backup=join(root,'backup #1'),file=join(home,'workbench.sqlite')
  openWorkbench(home).close()
  function edit(sql) {
    const db=new DatabaseSync(file)
    try {db.exec(sql)} finally {db.close()}
  }
  edit(`
    INSERT INTO threads SELECT 'private-thread',id,'open','private-title',1 FROM projects;
    INSERT INTO messages SELECT 'private-message',id,'private-thread','message','private-text',2 FROM projects;
    INSERT INTO coordinators SELECT id,'private-coordinator','private-name' FROM projects;
    INSERT INTO child_bindings VALUES ('private-thread','private-session','private-label','codex-desktop');
    INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider)
      VALUES ('private-message','private-session','private-label','unknown','codex-desktop');
    INSERT INTO lead_turns(id,project_id,owner,conversation,origin,input,status,created,updated)
      SELECT 'private-turn',id,'private-coordinator','private-chat','user','private-input','unknown',2,3 FROM projects;
    INSERT INTO lead_orders(id,turn_id,conversation,task_key,revision,spec,priority,state,created,updated)
      VALUES ('private-order','private-turn','private-chat','private-task',1,'{}',1,'unknown',2,3);
  `)
  const save=()=>cpSync(home,backup,{recursive:true})
  async function run(command,...args) {
    const result=await migrationGuard([command,home,...args])
    assert.doesNotMatch(JSON.stringify(result),/private-|threads-guard-test-/u)
    return result
  }
  return {home,backup,file,edit,save,check:()=>run('check'),prepare:()=>run('prepare',backup,build),verify:()=>run('verify',backup)}
}

test('read-only check, migration rehearsal and verification preserve unknowns and never start a service',async t=>{
  const f=sample(t)
  f.edit('ALTER TABLE cli_members DROP COLUMN user_settings')
  f.save()
  const before=readFileSync(f.file)
  const check=await f.check()
  assert.equal(check.ok,true,JSON.stringify(check))
  assert.deepEqual(check.unknown,{deliveries:1,turns:1,orders:1})
  const prepare=await f.prepare()
  assert.equal(prepare.ok,true,JSON.stringify(prepare))
  assert.deepEqual(prepare.before.unknown,prepare.after.unknown)
  assert.deepEqual(readFileSync(f.file),before)
  assert.deepEqual(readFileSync(join(f.backup,'workbench.sqlite')),before)
  assert.equal(existsSync(join(f.home,'.workbench-lock.sqlite')),false)
  openWorkbench(f.home).close()
  f.edit("INSERT INTO messages SELECT 'new',id,NULL,'message','private-addition',4 FROM projects")
  const verify=await f.verify()
  assert.equal(verify.ok,true,JSON.stringify(verify))
  assert.equal(verify.before.counts.messages,1)
  assert.equal(verify.after.counts.messages,2)
  assert.deepEqual(verify.after.unknown,check.unknown)
})

test('each queue, unclaimed report and running child blocks before backup or migration',async t=>{
  const f=sample(t)
  const cases=[
    ...['scheduled','waiting','held','steering','sending','sent','running','queued'].map(value=>
      ['deliveries',"UPDATE deliveries SET delivery='"+value+"'"]),
    ['children',"INSERT INTO child_activity VALUES ('private-message','running',1,NULL,'[]')"],
    ['turns',"UPDATE lead_turns SET status='queued'"],
    ['turns',"UPDATE lead_turns SET status='running'"],
    ['orders',"UPDATE lead_orders SET state='queued'"],
    ['orders',"UPDATE lead_orders SET state='starting'"],
    ['reports',"INSERT INTO lead_inbox(event_id,project_id,conversation,message_id,kind,created) SELECT 'event',id,'chat','message','answered',4 FROM projects"]
  ]
  const original=readFileSync(f.file)
  for(const [key,sql] of cases) {
    writeFileSync(f.file,original)
    f.edit(sql)
    const blocked=await f.check()
    assert.equal(blocked.error,'pending_work',key)
    assert.equal(blocked.pending[key],1,key)
  }
  f.save()
  assert.equal((await f.prepare()).error,'pending_work')
})

test('a running server, stale backup or aliased backup cannot be rehearsed',async t=>{
  const f=sample(t)
  f.save()
  const unlock=lockWorkbenchServer(f.home)
  try {
    assert.equal((await f.check()).ok,true)
    assert.equal((await f.prepare()).error,'server_lock_busy')
  } finally {unlock()}
  assert.equal((await f.prepare()).ok,true)
  f.edit('UPDATE state SET version=version+1')
  assert.equal((await f.prepare()).error,'snapshot_mismatch')
  assert.equal((await migrationGuard(['verify',f.home,f.home])).error,'backup_not_independent')
})

test('verification catches replacement even when every count stays the same',async t=>{
  const f=sample(t)
  f.save()
  const before=readFileSync(f.file)
  for(const [table,sql] of [
    ['projects',"UPDATE projects SET name='private-other'"],
    ['threads',"UPDATE threads SET title='private-other'"],
    ['messages',"UPDATE messages SET text='private-other'"],
    ['coordinators',"UPDATE coordinators SET session_id='private-other'"],
    ['child_bindings',"UPDATE child_bindings SET session_id='private-other'"],
    ['deliveries',"UPDATE deliveries SET delivery='scheduled'"],
    ['lead_turns',"UPDATE lead_turns SET status='completed'"],
    ['lead_orders',"UPDATE lead_orders SET state='queued'"]
  ]) {
    writeFileSync(f.file,before)
    f.edit(sql)
    assert.deepEqual(await f.verify(),{ok:false,error:'records_changed',table})
  }
})

test('reject broken references, unsafe files, symlinks, journal remnants and missing databases',async t=>{
  const f=sample(t)
  const missing=join(f.home,'private-missing')
  assert.equal((await migrationGuard(['check',missing])).ok,false)
  assert.equal(existsSync(missing),false)
  f.save()
  const journal=f.file+'-wal'
  writeFileSync(journal,'private-sidecar',{mode:0o600})
  assert.equal((await f.check()).error,'database_sidecar')
  rmSync(journal)
  chmodSync(f.file,0o644)
  assert.equal((await f.check()).error,'unsafe_file')
  chmodSync(f.file,0o600)
  f.edit("PRAGMA foreign_keys=OFF; UPDATE messages SET thread_id='missing'")
  assert.equal((await f.check()).error,'integrity_failed')
  writeFileSync(f.file,'private-corruption')
  assert.deepEqual(await f.check(),{ok:false,error:'migration_check_failed'})
  rmSync(f.file)
  symlinkSync(join(f.backup,'workbench.sqlite'),f.file)
  assert.equal((await f.check()).error,'unsafe_file')
})

test('native Desktop activity is informational while its cursor advances and workbench queues remain guarded',async t=>{
  const f=sample(t)
  f.edit(`
    INSERT INTO desktop_activity SELECT id,'turn','prompt','{"status":"running"}' FROM projects;
    INSERT INTO desktop_sync SELECT id,'turn' FROM projects;
    INSERT INTO desktop_items SELECT 'prompt',id,'prompt','private-question',1,'[]' FROM projects;
  `)
  f.save()
  assert.equal((await f.check()).externalDesktopRunning,1)
  assert.equal((await f.prepare()).ok,true)
  f.edit(`
    UPDATE desktop_sync SET last_turn='next';
    UPDATE desktop_activity SET data='{"status":"completed"}';
    UPDATE desktop_items SET created_at=2;
    INSERT INTO desktop_items SELECT 'reply',id,'reply','private-reply',3,'[]' FROM projects;
  `)
  const result=await f.verify()
  assert.equal(result.ok,true)
  assert.equal(result.after.externalDesktopRunning,0)
  assert.equal(result.after.counts.desktop_items,2)
  f.edit("UPDATE desktop_items SET text='private-replaced' WHERE id='prompt'")
  assert.equal((await f.verify()).error,'records_changed')
  f.edit(`UPDATE desktop_activity SET data='{"status":"running"}'; UPDATE deliveries SET delivery='queued'`)
  const blocked=await f.check()
  assert.equal(blocked.externalDesktopRunning,1)
  assert.equal(blocked.error,'pending_work')
})

test('an initialized desktop with no projects stays empty across an upgrade',async t=>{
  const root=mkdtempSync(join(tmpdir(),'threads-empty-desktop-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const home=join(root,'home'),backup=join(root,'backup')
  const desktop=openWorkbench(home,'')
  try {
    for(const {id,name} of desktop.state().projects) {
      desktop.action(readRequest({type:'deleteProject',projectId:id,name,requestId:randomUUID()}))
    }
    assert.equal(desktop.state().projects.length,0)
  } finally {desktop.close()}
  cpSync(home,backup,{recursive:true})
  assert.equal((await migrationGuard(['check',home])).counts.projects,0)
  const rehearsal=await migrationGuard(['prepare',home,backup,build])
  assert.equal(rehearsal.ok,true)
  assert.equal(rehearsal.after.counts.projects,0)
  openWorkbench(home,'').close()
  const result=await migrationGuard(['verify',home,backup])
  assert.equal(result.ok,true)
  assert.equal(result.after.counts.projects,0)
  const db=new DatabaseSync(join(home,'workbench.sqlite'))
  try {db.exec('DELETE FROM state')} finally {db.close()}
  assert.equal((await migrationGuard(['check',home])).error,'empty_workbench')
})
