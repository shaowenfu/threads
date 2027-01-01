import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {
  chmodSync,cpSync,existsSync,linkSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,
  statSync,symlinkSync,unlinkSync,writeFileSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'
import {backupWorkbench} from '../scripts/backup-workbench.mjs'
import {bluePng,png,pngData} from './fixtures/pasted-images.mjs'

const script=fileURLToPath(new URL('../scripts/backup-workbench.mjs',import.meta.url))
const sqlite='workbench.sqlite'
const privateMode=path=>statSync(path).mode & 0o777

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'threads-backup-fixture-'))
  const home=join(root,'workbench')
  const out=join(root,'backup')
  const store=openWorkbench(home)
  const db=new DatabaseSync(join(home,sqlite),{timeout:5000})
  t.after(()=>{
    db.close()
    store.close()
    rmSync(root,{force:true,recursive:true})
  })
  const projectId=store.state().projects[0].id
  const act=(type,fields)=>store.action(readRequest({type,requestId:randomUUID(),projectId,...fields}))
  const threadId=act('createThread',{title:'Synthetic Member'}).id
  function pasteChild() {
    const {id}=act('message',{threadId,text:'Synthetic child screenshot',pictures:[pngData]})
    const {name}=db.prepare('SELECT name FROM pasted_images WHERE message_id=?').get(id)
    return {id,name}
  }
  function pasteLead() {
    const id=randomUUID(),conversation=randomUUID()
    const name='paste-'+randomUUID()+'.png'
    const bytes=Buffer.from(bluePng,'base64')
    const now=Date.now()
    const digest=createHash('sha256').update(bytes).digest('hex')
    writeFileSync(join(home,name),bytes,{mode:0o600})
    const addTurn=db.prepare(`INSERT INTO lead_turns(id,project_id,owner,conversation,origin,input,status,created,updated)
      VALUES (?,?,?,?,'user','Synthetic lead screenshot','completed',?,?)`)
    addTurn.run(id,projectId,randomUUID(),conversation,now,now)
    const retry=randomUUID()
    addTurn.run(retry,projectId,randomUUID(),conversation,now,now)
    const addImage=db.prepare('INSERT INTO lead_turn_images (turn_id,name,digest,model) VALUES (?,?,?,?)')
    addImage.run(id,name,digest,'fixture-model')
    addImage.run(retry,name,digest,'fixture-model')
    return {id,name,bytes}
  }
  return {root,home,out,store,db,act,pasteChild,pasteLead}
}

test('an online WAL backup holds a consistent committed snapshot and restores both pasted-image histories',async t=>{
  const {root,home,out,store,db,act,pasteChild,pasteLead}=fixture(t)
  const child=pasteChild()
  const lead=pasteLead()
  const secretDir=join(home,'threads-oauth')
  const nativeDir=join(home,'native-session-fixture')
  const workspaceDir=join(home,'task-workspaces')
  for (const dir of [secretDir,nativeDir,workspaceDir]) {
    mkdirSync(dir,{mode:0o700})
    writeFileSync(join(dir,'synthetic-excluded'), 'Excluded fixture', {mode:0o600})
  }
  writeFileSync(join(home,'.env'),'SYNTHETIC_EXCLUDED=value',{mode:0o600})
  writeFileSync(join(home,'paste-'+randomUUID()+'.png'),png,{mode:0o600})
  assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal')
  db.exec(`CREATE TABLE fixture_transfers (id INTEGER PRIMARY KEY, left_balance INTEGER, right_balance INTEGER);
    INSERT INTO fixture_transfers VALUES (1,30,70);
    BEGIN IMMEDIATE;
    UPDATE fixture_transfers SET left_balance=40 WHERE id=1;`)
  assert.ok(existsSync(join(home,sqlite+'-wal')))
  try {
    assert.deepEqual(await backupWorkbench({home,out}),{pictures:2})
    assert.equal(db.isTransaction,true)
    db.exec('UPDATE fixture_transfers SET right_balance=60 WHERE id=1; COMMIT')
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
  }
  const after=act('message',{text:'Written after snapshot'})
  assert.ok(store.state().projects[0].messages.some(message=>message.id===after.id))
  assert.deepEqual(readdirSync(out).sort(),[sqlite,child.name,lead.name].sort())
  assert.equal(privateMode(out),0o700)
  for(const file of readdirSync(out)) assert.equal(privateMode(join(out,file)),0o600)
  assert.deepEqual(readFileSync(join(out,child.name)),png)
  assert.deepEqual(readFileSync(join(out,lead.name)),lead.bytes)

  const restored=join(root,'restored-home')
  cpSync(out,restored,{recursive:true,errorOnExist:true,force:false})
  const reopened=openWorkbench(restored)
  const inspected=new DatabaseSync(join(restored,sqlite),{readOnly:true})
  try {
    assert.ok(reopened.state().projects[0].messages.some(message=>message.id===child.id))
    assert.ok(!reopened.state().projects[0].messages.some(message=>message.id===after.id))
    assert.deepEqual(reopened.lead.images(lead.id),[lead.name])
    assert.deepEqual({...inspected.prepare('SELECT * FROM fixture_transfers').get()},
      {id:1,left_balance:30,right_balance:70})
    assert.equal(inspected.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  } finally { inspected.close(); reopened.close() }
})

test('the CLI requires explicit paths and refuses existing or nested destinations',t=>{
  const {root,home,out}=fixture(t)
  const run=(...args)=>{
    const result=spawnSync(process.execPath,[script,...args],{encoding:'utf8'})
    if (result.error) throw result.error
    return result
  }
  assert.equal(run('--out',out).status,1)
  assert.equal(run('--home',home,'--home',home,'--out',out).status,1)
  assert.equal(run('--home','workbench','--out',out).status,1)
  assert.equal(run('--home',home,'--out',out,'ignored').status,1)
  assert.equal(run('--home',home,'--out',join(home,'nested')).status,1)
  assert.equal(run('--home',home,'--out',home).status,1)
  assert.equal(run('--home',home,'--out',root).status,1)
  assert.equal(run('--home',home,'--out',join(root,'missing-parent','archive')).status,1)
  assert.ok(!existsSync(out))
  const success=run('--home',home,'--out',out)
  assert.equal(success.status,0,success.stderr)
  assert.match(success.stdout,/备份完成/)
  const sentinel=join(out,'keep')
  writeFileSync(sentinel,'Do not overwrite.',{mode:0o600})
  const repeated=run('--home',home,'--out',out)
  assert.equal(repeated.status,1)
  assert.match(repeated.stderr,/已经存在/u)
  assert.equal(readFileSync(sentinel,'utf8'),'Do not overwrite.')
})

test('linked paths, linked SQLite files and shared source permissions fail closed',async t=>{
  const {root,home,out}=fixture(t)
  const alias=join(root,'alias')
  symlinkSync(home,alias)
  await assert.rejects(backupWorkbench({home:alias,out}))
  symlinkSync(root,join(root,'parent-alias'))
  await assert.rejects(backupWorkbench({home,out:join(root,'parent-alias','discard')}))
  symlinkSync(root,out)
  await assert.rejects(backupWorkbench({home,out}),{code:'EEXIST'})
  unlinkSync(out)

  const original=join(home,sqlite)
  const duplicate=join(root,'hardlink.sqlite')
  linkSync(original,duplicate)
  await assert.rejects(backupWorkbench({home,out}),/链接/u)
  unlinkSync(duplicate)
  chmodSync(original,0o644)
  await assert.rejects(backupWorkbench({home,out}),/独占/u)
  chmodSync(original,0o600)
  const fakeJournal=join(home,sqlite+'-journal')
  symlinkSync(original,fakeJournal)
  try { await assert.rejects(backupWorkbench({home,out}),/SQLite 辅助文件/u) }
  finally { unlinkSync(fakeJournal) }
  assert.ok(!existsSync(out))
})

test('missing, invalid, modified and linked attachments leave no completed output',async t=>{
  const {root,home,out,pasteChild,pasteLead}=fixture(t)
  const child=pasteChild()
  const lead=pasteLead()
  const picturePath=join(home,child.name)
  const leadPath=join(home,lead.name)
  const foreign=join(root,'synthetic-other.png')
  writeFileSync(foreign,png,{mode:0o600})
  unlinkSync(picturePath)
  await assert.rejects(backupWorkbench({home,out}),{code:'ENOENT'})
  assert.ok(!existsSync(out))
  symlinkSync(foreign,picturePath)
  await assert.rejects(backupWorkbench({home,out}),{code:'ELOOP'})
  assert.ok(!existsSync(out))
  unlinkSync(picturePath)
  linkSync(foreign,picturePath)
  await assert.rejects(backupWorkbench({home,out}),/图片文件权限/u)
  assert.ok(!existsSync(out))
  unlinkSync(picturePath)
  writeFileSync(picturePath,'corrupt image',{mode:0o600})
  await assert.rejects(backupWorkbench({home,out}),/图片格式/u)
  assert.ok(!existsSync(out))
  writeFileSync(picturePath,png)
  writeFileSync(leadPath,png)
  await assert.rejects(backupWorkbench({home,out}),/图片内容/u)
  assert.ok(!existsSync(out))
  writeFileSync(leadPath,lead.bytes)
  assert.deepEqual(await backupWorkbench({home,out}),{pictures:2})
})

test('database rows cannot direct the backup to an arbitrary file or a different SQLite product',async t=>{
  const {root,home,out,db,act}=fixture(t)
  const {id}=act('message',{text:'Synthetic hostile row'})
  db.prepare('INSERT INTO pasted_images VALUES (?,?)').run(id,'../.env')
  await assert.rejects(backupWorkbench({home,out}),/无效的粘贴图片/u)
  assert.ok(!existsSync(out))

  const other=join(root,'different-database')
  mkdirSync(other,{mode:0o700})
  const original=join(other,sqlite)
  writeFileSync(original,'',{mode:0o600})
  const unrelated=new DatabaseSync(original)
  unrelated.exec('CREATE TABLE unrelated (some_field TEXT)')
  unrelated.close()
  await assert.rejects(backupWorkbench({home:other,out}),/不是受支持/u)
  assert.ok(!existsSync(out))
  writeFileSync(original,'not sqlite')
  await assert.rejects(backupWorkbench({home:other,out}))
  assert.ok(!existsSync(out))
})

test('live commits during a backup remain atomic, including in a workbench without image tables',async t=>{
  const {home,out,db}=fixture(t)
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'delete')
  db.exec(`DROP TABLE lead_turn_images; DROP TABLE pasted_images;
    CREATE TABLE synthetic_pair (id INTEGER PRIMARY KEY, generation INTEGER);
    INSERT INTO synthetic_pair VALUES (1,0),(2,0);
    CREATE TABLE synthetic_volume (content BLOB);
    INSERT INTO synthetic_volume VALUES (zeroblob(8*1024*1024));`)
  const snapshot=backupWorkbench({home,out})
  const update=db.prepare('UPDATE synthetic_pair SET generation=? WHERE id=?')
  const writing=(async()=>{
    for(let generation=1;generation<=8;generation++) {
      db.exec('BEGIN IMMEDIATE')
      try {
        update.run(generation,1)
        update.run(generation,2)
        db.exec('COMMIT')
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK')
      }
      await wait(1)
    }
  })()
  const [result,writes]=await Promise.allSettled([snapshot,writing])
  if (result.status==='rejected') throw result.reason
  if (writes.status==='rejected') throw writes.reason
  assert.deepEqual(result.value,{pictures:0})
  const copy=new DatabaseSync(join(out,sqlite),{readOnly:true})
  try {
    const generations=copy.prepare('SELECT generation FROM synthetic_pair ORDER BY id').all()
    assert.equal(generations[0].generation,generations[1].generation)
    assert.equal(db.prepare('SELECT generation FROM synthetic_pair WHERE id=1').get().generation,8)
    assert.ok(generations[0].generation>=0 && generations[0].generation<=8)
  } finally { copy.close() }
})
