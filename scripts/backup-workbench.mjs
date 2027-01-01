import {createHash} from 'node:crypto'
import {
  closeSync, constants, copyFileSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path'
import {backup, DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {imageMime, maxImageBytes} from '../packages/adapters/src/image-input.ts'

const databaseName='workbench.sqlite'
const pendingName='.workbench.sqlite.pending'
const sidecars=['-wal','-shm','-journal']
const pictureName=/^paste-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(png|jpeg|gif|webp)$/u
const digestPattern=/^[a-f0-9]{64}$/u
const usage='用法：node scripts/backup-workbench.mjs --home <工作台绝对目录> --out <新备份绝对目录>'

function checkedPath(value) {
  if (typeof value!=='string' || !isAbsolute(value) || /(?:^|\/)\.{1,2}(?:\/|$)/u.test(value)) throw Error(usage)
  return resolve(value)
}

function assertDirectoryPath(fd,path) {
  if (realpathSync('/proc/self/fd/'+fd)!==path) throw Error('目录路径含链接或已变化。')
}

function openDirectory(path,privateWrite=false,expected=path) {
  const fd=openSync(path,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    assertDirectoryPath(fd,expected)
    const info=fstatSync(fd)
    if (privateWrite && (info.uid!==process.getuid() || (info.mode & 0o022))) {
      throw Error('工作台需要当前用户独占写权限的目录。')
    }
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function within(parent,child) {
  const nested=relative(parent,child)
  return !nested || (!isAbsolute(nested) && nested!=='..' && !nested.startsWith('..'+sep))
}

function privateFile(info) {
  return info.isFile() && info.nlink===1 && info.uid===process.getuid() && !(info.mode & 0o077)
}

function checkPrivateFile(path,label,optional=false) {
  let info
  try { info=lstatSync(path) }
  catch (error) {
    if (optional && error.code==='ENOENT') return
    throw error
  }
  if (!privateFile(info)) throw Error(label+'必须是当前用户独占访问的普通文件，不可使用链接。')
  return info
}

function pictureBytes(path,name,digest) {
  const fd=openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info=fstatSync(fd)
    if (!privateFile(info) || info.size>maxImageBytes) throw Error('图片文件权限、类型或大小无效。')
    const bytes=Buffer.alloc(info.size)
    let offset=0
    while(offset<bytes.length) {
      const count=readSync(fd,bytes,offset,bytes.length-offset,null)
      if (!count) throw Error('图片文件读取期间已变化。')
      offset+=count
    }
    const after=fstatSync(fd)
    if (!privateFile(after) || after.size!==info.size || after.mtimeMs!==info.mtimeMs ||
        after.ctimeMs!==info.ctimeMs || imageMime(bytes)!=='image/'+name.split('.').at(-1)) {
      throw Error('图片格式无效或文件已变化。')
    }
    if (digest && createHash('sha256').update(bytes).digest('hex')!==digest) throw Error('图片内容与数据库记录不符。')
    return bytes
  } finally { closeSync(fd) }
}

function workbenchTables(db) {
  const tables=new Set(db.prepare('PRAGMA main.table_list').all().filter(row=>
    row.schema==='main' && row.type==='table').map(row=>row.name))
  if (['state','projects','messages','threads'].some(name=>!tables.has(name))) {
    throw Error('源数据库不是受支持的 Threads 工作台。')
  }
  return tables
}

function references(db) {
  const tables=workbenchTables(db)
  const pictures=new Map()
  if (tables.has('pasted_images')) {
    for(const {name} of db.prepare(`SELECT p.name FROM pasted_images p JOIN messages m ON m.id=p.message_id`).iterate()) {
      if (typeof name!=='string' || !pictureName.test(name)) throw Error('工作台记录了无效的粘贴图片文件名。')
      pictures.set(name,null)
    }
  }
  if (tables.has('lead_turn_images')) {
    if (!tables.has('lead_turns')) throw Error('主会话图片记录缺少对应的会话表。')
    const hasDigest=db.prepare('PRAGMA main.table_info(lead_turn_images)').all().some(row=>row.name==='digest')
    for(const {name,digest} of db.prepare(`SELECT i.name,${hasDigest?'i.digest':'NULL'} AS digest
      FROM lead_turn_images i JOIN lead_turns t ON t.id=i.turn_id`).iterate()) {
      if (typeof name!=='string' || !pictureName.test(name) ||
          hasDigest && (typeof digest!=='string' || !digestPattern.test(digest))) {
        throw Error('主会话记录了无效的粘贴图片引用。')
      }
      if (pictures.get(name) && pictures.get(name)!==digest) throw Error('同一图片对应多个内容校验值。')
      pictures.set(name,digest)
    }
  }
  return pictures
}

export async function backupWorkbench({home,out}) {
  if (typeof process.getuid!=='function') throw Error('此命令需要 Linux 或 WSL 的本机文件权限。')
  const source=checkedPath(home)
  const target=checkedPath(out)
  if (within(source,target) || within(target,source)) throw Error('源目录和备份目录必须彼此独立。')
  const sourceFd=openDirectory(source,true)
  let parentFd,targetFd,db,created
  const published=[]
  try {
    parentFd=openDirectory(dirname(target))
    const from='/proc/self/fd/'+sourceFd
    const outputPath=join('/proc/self/fd/'+parentFd,basename(target))
    const sourceDb=join(from,databaseName)
    const sourceInfo=checkPrivateFile(sourceDb,'源数据库')
    for(const suffix of sidecars) checkPrivateFile(sourceDb+suffix,'SQLite 辅助文件',true)
    db=new DatabaseSync(sourceDb,{readOnly:true,timeout:5000,allowExtension:false})
    db.exec('PRAGMA trusted_schema=OFF')
    workbenchTables(db)
    const openedInfo=checkPrivateFile(sourceDb,'源数据库')
    if (sourceInfo.dev!==openedInfo.dev || sourceInfo.ino!==openedInfo.ino) throw Error('源数据库在打开期间已变化。')
    mkdirSync(outputPath,{mode:0o700})
    created=lstatSync(outputPath)
    targetFd=openDirectory(outputPath,true,target)
    const destination='/proc/self/fd/'+targetFd
    const pending=join(destination,pendingName)
    closeSync(openSync(pending,'wx',0o600))
    published.push(pending)
    await backup(db,pending)
    db.close()
    db=undefined
    const snapshot=new DatabaseSync(pending,{allowExtension:false})
    let pictures
    try {
      snapshot.exec('PRAGMA trusted_schema=OFF')
      const result=snapshot.prepare('PRAGMA integrity_check').all()
      if (result.length!==1 || result[0].integrity_check!=='ok') throw Error('SQLite 完整性检查未通过。')
      // Leave a standalone database with no WAL or SHM to move during recovery.
      if (snapshot.prepare('PRAGMA journal_mode=DELETE').get().journal_mode!=='delete') {
        throw Error('无法关闭备份数据库的日志文件。')
      }
      pictures=references(snapshot)
    } finally { snapshot.close() }
    for(const [name,digest] of pictures) {
      const bytes=pictureBytes(join(from,name),name,digest)
      const saved=join(destination,name)
      const fd=openSync(saved,'wx',0o600)
      published.push(saved)
      try { writeFileSync(fd,bytes); fsyncSync(fd) }
      finally { closeSync(fd) }
    }
    assertDirectoryPath(sourceFd,source)
    assertDirectoryPath(targetFd,target)
    const saved=join(destination,databaseName)
    copyFileSync(pending,saved,constants.COPYFILE_EXCL)
    published.push(saved)
    const finalFd=openSync(saved,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!privateFile(fstatSync(finalFd))) throw Error('无法限制备份数据库的访问权限。')
      fsyncSync(finalFd)
    }
    finally { closeSync(finalFd) }
    unlinkSync(pending)
    fsyncSync(targetFd)
    fsyncSync(parentFd)
    return {pictures:pictures.size}
  } catch (error) {
    for(const path of published.reverse()) {
      try { unlinkSync(path) } catch (issue) { if (issue.code!=='ENOENT') console.error('备份临时文件需要手动清理。') }
    }
    if (created && parentFd!==undefined) {
      try {
        const path=join('/proc/self/fd/'+parentFd,basename(target))
        const current=lstatSync(path)
        if (current.dev===created.dev && current.ino===created.ino) rmdirSync(path)
      } catch (issue) {
        if (issue.code!=='ENOENT') console.error('备份目录需要手动核对后清理。')
      }
    }
    throw error
  } finally {
    db?.close()
    if (targetFd!==undefined) closeSync(targetFd)
    if (parentFd!==undefined) closeSync(parentFd)
    closeSync(sourceFd)
  }
}

function commandArgs(args) {
  const {values,tokens}=parseArgs({args,strict:true,tokens:true,options:{home:{type:'string'},out:{type:'string'}}})
  if (tokens.length!==2 || !values.home || !values.out) throw Error(usage)
  return values
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const {pictures}=await backupWorkbench(commandArgs(process.argv.slice(2)))
    console.log('备份完成。已校验数据库，保存 '+pictures+' 张被引用的粘贴图片。')
  } catch (error) {
    console.error('备份未完成。'+(error.code==='EEXIST'?'目标目录已经存在。请指定新目录。':error.message))
    process.exitCode=1
  }
}
