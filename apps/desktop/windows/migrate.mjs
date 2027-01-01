// Offline WSL guard. This module never starts the workbench or its recovery loop.
import {createHash} from 'node:crypto'
import {constants,copyFileSync,createReadStream,lstatSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'

const database='workbench.sqlite'
const core=['projects','threads','messages','coordinators','child_bindings','deliveries']
const records=[...core,'managed_leads','cli_members','desktop_items','coordinator_requests','child_reports',
  'pasted_images','receipts','project_tasks','task_requirements','task_attempts','lead_control','lead_settings',
  'lead_turns','lead_turn_images','lead_orders','lead_inbox','lead_assessments','lead_inputs','lead_receipts',
  'antigravity_directories','antigravity_destinations','discussions','discussion_entries','discussion_steps','discussion_checks']
class GuardError extends Error {
  constructor(code,details={}) {super(code);this.details=details}
}
function requireSafe(condition,code,details) {
  if(!condition) throw new GuardError(code,details)
}

function privateFile(path,optional=false) {
  const file=lstatSync(path,{throwIfNoEntry:false})
  if(!file && optional) return
  requireSafe(file?.isFile() && file.nlink===1 && file.uid===process.getuid() && !(file.mode&0o077),'unsafe_file')
  return file
}
function databasePath(root) {
  const folder=lstatSync(root)
  requireSafe(folder.isDirectory() && folder.uid===process.getuid() && !(folder.mode&0o022),'unsafe_directory')
  const path=join(root,database)
  requireSafe(privateFile(path).size>0,'empty_database')
  // Never rehearse a bare main file if a journal might contain committed data.
  for(const suffix of ['-wal','-journal','-shm']) {
    const file=privateFile(path+suffix,true)
    requireSafe(!file || !file.size,'database_sidecar')
  }
  return path
}

function readSnapshot(path,prior,read) {
  const db=new DatabaseSync(path,{readOnly:true,timeout:2000})
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY')
    if(prior) db.prepare('ATTACH DATABASE ? AS prior').run(pathToFileURL(prior).href+'?mode=ro')
    db.exec('BEGIN')
    return read(db)
  } finally {db.close()}
}

function inspect(db,schema='main') {
  const tables=new Set(db.prepare("SELECT name FROM "+schema+".sqlite_schema WHERE type='table'").all().map(t=>t.name))
  requireSafe(['state',...core].every(name=>tables.has(name)),'not_workbench')
  const count=(table,where='1')=>tables.has(table)?
    db.prepare('SELECT count(*) AS n FROM '+schema+'.'+table+' WHERE '+where).get().n:0
  // A desktop workbench can legitimately have no projects, including
  // after the user removes the last one. Still require an initialized DB.
  requireSafe(count('state','id=1')===1,'empty_workbench')
  const integrity=db.prepare('PRAGMA '+schema+'.integrity_check').get()
  requireSafe(integrity.integrity_check==='ok' && !db.prepare('PRAGMA '+schema+'.foreign_key_check').get(),'integrity_failed')
  const counts=Object.fromEntries(records.filter(name=>tables.has(name)).map(name=>[name,count(name)]))
  // A completed cancellation can still be filed in the built-in lead's
  // inbox after a desktop handoff. Retain the original receipt and verify
  // it after the upgrade. Only an inactive owner and its terminal delivery
  // together prove that there is no report to run during startup.
  const inactiveCancellations=['lead_inbox','lead_control','lead_settings'].every(t=>tables.has(t))
    ? count('lead_inbox',`turn_id IS NULL AND kind='cancelled' AND EXISTS (
      SELECT 1 FROM ${schema}.lead_control k
      JOIN ${schema}.lead_settings s ON s.project_id=k.project_id
      JOIN ${schema}.coordinators c ON c.project_id=k.project_id AND s.owner=c.session_id
      JOIN ${schema}.messages m ON m.project_id=k.project_id
      JOIN ${schema}.deliveries d ON d.message_id=m.id
      WHERE k.project_id=lead_inbox.project_id AND s.conversation=lead_inbox.conversation
        AND k.role='coordinator' AND k.kind='desktop' AND s.local=0
        AND d.message_id=lead_inbox.message_id AND d.delivery='cancelled')`)
    : 0
  const pending={
    deliveries:count('deliveries',"delivery NOT IN ('withdrawn','steered','native','answered','cancelled','failed','unknown','waiting_user')"),
    children:count('child_activity',"status='running'"),
    turns:count('lead_turns',"status IN ('queued','running')"),
    orders:count('lead_orders',"state IN ('queued','starting')"),
    reports:count('lead_inbox',"turn_id IS NULL AND kind<>'local'")-inactiveCancellations,
    assistantChecks:count('discussion_checks',"state IN ('pending','running')")
  }
  const unknown={
    deliveries:count('deliveries',"delivery='unknown'"),
    turns:count('lead_turns',"status='unknown'"),
    orders:count('lead_orders',"state='unknown'")
  }
  // Desktop owns its native turns. The workbench only mirrors activity and
  // advances desktop_sync.last_turn. Web dispatches still have deliveries.
  const externalDesktopRunning=count('desktop_activity',"json_extract(data,'$.status')='running'")
  return {counts,pending,unknown,externalDesktopRunning,inactiveCancellations}
}
function idle(snapshot) {
  requireSafe(Object.values(snapshot.pending).every(n=>n===0),'pending_work',snapshot)
  return snapshot
}

function compare(current,backup,rehearsal) {
  return readSnapshot(current,backup,db=>{
    const before=idle(inspect(db,'prior'))
    const after=inspect(db)
    if(rehearsal) idle(after)
    // Compare original rows, not just totals. New migrations can add columns
    // and a live Desktop connection can append history after startup. Keep
    // message bodies and session IDs inside SQLite, out of the CLI output.
    for(const [table,n] of Object.entries(before.counts)) {
      requireSafe(after.counts[table]>=n,'records_changed',{table})
      const columns=db.prepare('PRAGMA prior.table_info('+table+')').all().map(c=>c.name)
      requireSafe(columns.length && columns.every(c=>/^[a-z_][a-z_0-9]*$/iu.test(c)),'invalid_schema')
      // A live Desktop sync may refresh the native timestamp in place.
      const fields=columns.filter(name=>rehearsal || table!=='desktop_items' || name!=='created_at')
        .map(name=>'"'+name+'"').join(',')
      const changed=db.prepare('SELECT EXISTS(SELECT '+fields+' FROM prior.'+table+
        ' EXCEPT SELECT '+fields+' FROM main.'+table+') AS changed').get().changed
      requireSafe(!changed,'records_changed',{table})
    }
    return {before,after}
  })
}

async function digest(path) {
  const hash=createHash('sha256')
  for await(const chunk of createReadStream(path,{flags:constants.O_RDONLY|constants.O_NOFOLLOW})) hash.update(chunk)
  return hash.digest('hex')
}
function reserveServerLock(home) {
  // The server owns a separate, empty SQLite lock. Never create a missing
  // lock or reserve a write on the workbench database itself.
  const path=join(home,'.workbench-lock.sqlite')
  if(!privateFile(path,true)) return
  const lock=new DatabaseSync(path,{timeout:0})
  try {lock.exec('BEGIN IMMEDIATE');return lock}
  catch {lock.close();throw new GuardError('server_lock_busy')}
}
async function prepare(home,current,backup,build) {
  const lock=reserveServerLock(home)
  let temp
  try {
    const fingerprint=await digest(backup)
    requireSafe(await digest(current)===fingerprint,'snapshot_mismatch')
    idle(readSnapshot(current,null,inspect))
    temp=mkdtempSync(join(tmpdir(),'threads-migration-'))
    const copy=join(temp,database)
    copyFileSync(backup,copy,constants.COPYFILE_EXCL)
    requireSafe(await digest(copy)===fingerprint,'snapshot_mismatch')
    const {openWorkbench}=await import(pathToFileURL(join(build,'apps/web/src/workbench-store.ts')).href)
    const store=openWorkbench(temp,'')
    store.close()
    const comparison=compare(databasePath(temp),backup,true)
    requireSafe(await digest(databasePath(home))===fingerprint && await digest(backup)===fingerprint,'snapshot_changed')
    return comparison
  } finally {
    lock?.close()
    if(temp) rmSync(temp,{recursive:true,force:true})
  }
}

async function main(args) {
  const [command,...paths]=args
  requireSafe((command==='check' && paths.length===1 || command==='prepare' && paths.length===3 ||
    command==='verify' && paths.length===2) && paths.every(Boolean),'invalid_arguments')
  const [home,backup,build]=paths.map(path=>resolve(path))
  const current=databasePath(home)
  if(command==='check') return {command,...idle(readSnapshot(current,null,inspect))}
  const prior=databasePath(backup)
  const a=privateFile(current),b=privateFile(prior)
  requireSafe(a.dev!==b.dev || a.ino!==b.ino,'backup_not_independent')
  const result=command==='prepare'?await prepare(home,current,prior,build):compare(current,prior,false)
  return {command,...result}
}

export async function migrationGuard(args) {
  try {
    return {ok:true,...await main(args)}
  } catch(error) {
    // Native errors can include absolute paths, SQL fragments or user data.
    const reason=error instanceof GuardError?error:new GuardError('migration_check_failed')
    return {ok:false,error:reason.message,...reason.details}
  }
}

if(import.meta.main) {
  const result=await migrationGuard(process.argv.slice(2))
  if(result.ok) console.log(JSON.stringify(result))
  else {
    console.error(JSON.stringify(result))
    process.exitCode=1
  }
}
