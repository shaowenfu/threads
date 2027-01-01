import type {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {WorkbenchError} from './workbench-store.ts'

// Apply to the assembled public block, since a token may span deltas.
export function publicMemberText(text:string) {
  return text.toWellFormed().replaceAll('\0','�')
    .replace(/<(thinking|think|analysis|system[-_]reminder)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu,'[非公开内容已隐藏]')
    .replace(/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$)/gu,'[私钥已隐藏]')
    .replace(/(?:sk-(?:proj-|ant-)?[\w-]{20,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,})/gu,'[密钥已隐藏]')
    .replace(/(Authorization:\s*Bearer\s+)\S+/giu,'$1[已隐藏]')
}

const size=16384
export type BodyRef={part:number;version:string;pages:number}

// A replacement snapshot gets a new version. A stale cursor must never
// concatenate pages from two different versions of a streaming block.
export function memberOutput(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS member_pages(
    message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
    part INTEGER, page INTEGER, version TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(message_id,part,page)
  ) STRICT`)
  const remove=db.prepare('DELETE FROM member_pages WHERE message_id=? AND part=?')
  const current=db.prepare('SELECT version FROM member_pages WHERE message_id=? AND part=? AND page=0')
  const count=db.prepare('SELECT count(*) AS pages FROM member_pages WHERE message_id=? AND part=?')
  const put=db.prepare('INSERT INTO member_pages VALUES(?,?,?,?,?)')
  const get=db.prepare(`SELECT p.body FROM member_pages p JOIN messages m ON m.id=p.message_id
    WHERE m.project_id=? AND m.thread_id=? AND m.id=? AND p.part=? AND p.version=? AND p.page=?`)
  return {
    save(id:string,part:number,text:string,separate=false):BodyRef|undefined {
      if(!separate && text.length<=size) return
      const version=createHash('sha256').update(text).digest('hex')
      if(current.get(id,part)?.version===version) return {part,version,pages:Number(count.get(id,part)?.pages)}
      remove.run(id,part)
      let pages=0
      for(let start=0;start<text.length;) {
        let end=Math.min(start+size,text.length)
        if(end<text.length && /[\uD800-\uDBFF]/u.test(text[end-1])) end--
        put.run(id,part,pages++,version,text.slice(start,end))
        start=end
      }
      return {part,version,pages}
    },
    prune(id:string,parts:Set<number>) {
      for(const {part} of db.prepare('SELECT part FROM member_pages WHERE message_id=? AND page=0 AND part>=0').all(id)) {
        if(!parts.has(Number(part))) remove.run(id,part)
      }
    },
    read(params:URLSearchParams) {
      const row=get.get(...['project','thread','message','part','version','page'].map(key=>params.get(key)))
      if(!row) throw new WorkbenchError(404,'此段已更新或不存在，请刷新会话。')
      return {text:String(row.body)}
    }
  }
}
