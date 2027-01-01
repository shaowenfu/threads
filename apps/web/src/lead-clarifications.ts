import type {DatabaseSync} from 'node:sqlite'
import {isClarification,type Clarification,type ClarificationKind} from '../../../packages/coordinator/src/clarification.ts'
import {readText,WorkbenchError} from './workbench-store.ts'
import type {Input,Lead} from './lead-store.ts'

export function installClarifications(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_clarifications (
      turn_id TEXT PRIMARY KEY REFERENCES lead_turns(id) ON DELETE CASCADE,
      conversation TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('in-your-own-words','reframe')),
      draft TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('open','continued','dismissed','confirmed')),
      previous_id TEXT REFERENCES lead_turns(id) ON DELETE SET NULL,
      answer TEXT,
      confirmed_turn TEXT REFERENCES lead_turns(id) ON DELETE SET NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS lead_clarification_open
      ON lead_clarifications(conversation) WHERE state='open';
  `)
}

type Draft={id:string;kind:ClarificationKind;draft:string;version:number|null;status:string}
export type PastedImages=()=>{name:string;encoded:string}[]
type Post=(lead:Lead,text:string,pictures?:PastedImages)=>{id:string}
const conflict=(message:string):never=>{throw new WorkbenchError(409,message)}
const shortcut=/^\/(in-your-own-words|reframe)(?=\s|$)/iu
const latest='这份讨论稿已变化。请刷新后核对最新内容。'
const waiting='当前正在澄清需求。请补充说明、确认最终要求或结束讨论。'

// Every write shares the normal queue's receipt transaction. Only the
// explicit confirmation creates an ordinary, tool-enabled user turn.
export function projectClarifications(db:DatabaseSync,post:Post) {
  const pending=db.prepare(`SELECT c.turn_id AS id,c.kind,c.draft,t.revision AS version,t.status
    FROM lead_clarifications c JOIN lead_turns t ON t.id=c.turn_id
    WHERE c.conversation=? AND c.state='open'`)
  const specific=db.prepare('SELECT kind,draft FROM lead_clarifications WHERE turn_id=?')
  const metadata=db.prepare(`SELECT kind,state,previous_id AS previousId,answer,confirmed_turn AS confirmedTurn
    FROM lead_clarifications WHERE turn_id=?`)
  const add=db.prepare(`INSERT INTO lead_clarifications(turn_id,conversation,kind,draft,state,previous_id)
    VALUES(?,?,?,?,'open',?)`)
  const supersede=db.prepare("UPDATE lead_turns SET status='cancelled',updated=? WHERE id=? AND status='queued'")
  const advance=db.prepare(`UPDATE lead_clarifications SET state=?,confirmed_turn=? WHERE turn_id=? AND state='open'`)
  const open=(lead:Lead)=>pending.get(lead.conversation) as Draft|undefined
  function change(current:Draft,state:string,next:string|null=null) {
    if(!advance.run(state,next,current.id).changes) return conflict(latest)
  }
  function create(lead:Lead,kind:ClarificationKind,text:string,draft:string,current?:Draft) {
    if(draft.length>32000) return conflict('累计讨论稿超过 32000 个字符。请用「替换全文」提交精简后的完整描述。')
    // While offline, only the latest cumulative draft should ever leave
    // this device. Already running calls may have reached the provider.
    if(current?.status==='queued') supersede.run(Date.now(),current.id)
    const {id}=post(lead,text)
    if(current) change(current,'continued')
    add.run(id,lead.conversation,kind,draft,current?.id??null)
    return {id}
  }
  return {
    open,
    context:(id:string)=>specific.get(id) as Pick<Draft,'kind'|'draft'>|undefined,
    fields(id:string) {
      const row=metadata.get(id)
      if(!row) return {}
      const answer=row.answer?JSON.parse(String(row.answer)) as Clarification:null
      return {clarification:{...row,answer}}
    },
    save(id:string,result:Clarification) {
      if(!db.prepare('UPDATE lead_clarifications SET answer=? WHERE turn_id=? AND kind=?')
        .run(JSON.stringify(result),id,result.kind).changes) return conflict(latest)
    },
    send(lead:Lead,text:string,p:Input,pictures?:PastedImages) {
      const current=open(lead)
      const command=text.match(shortcut)
      const kind=command?.[1].toLowerCase()??p.clarification
      if(kind!==undefined && pictures) {
        throw new WorkbenchError(400,'需求讨论暂不接收图片。请先移除图片，或结束讨论后直接发送。')
      }
      if(kind===undefined) {
        if(current || p.clarifyFrom!==undefined || p.replaceDraft!==undefined) return conflict(waiting)
        return post(lead,text,pictures)
      }
      if(!isClarification(kind) || (p.replaceDraft!==undefined && typeof p.replaceDraft!=='boolean')) {
        throw new WorkbenchError(400,'请选择复述确认或找术语。')
      }
      if(current?.id!==p.clarifyFrom) return conflict(latest)
      const note=readText(text.slice(command?.[0].length??0),'需求描述',32000)
      const draft=current && !p.replaceDraft?current.draft+'\n\n补充说明\n'+note:note
      return create(lead,kind,note,draft,current)
    },
    retry(lead:Lead,id:string,text:string) {
      const current=open(lead)
      if(!specific.get(id)) {
        if(current) return conflict(waiting)
        return post(lead,text)
      }
      if(current?.id!==id) return conflict(latest)
      return create(lead,current.kind,text,current.draft,current)
    },
    decide(lead:Lead,p:Input) {
      const current=open(lead)
      if(!current || current.id!==p.id || p.confirm!==true) return conflict(latest)
      if(current.status==='queued' || current.status==='running') return conflict('请先停止本轮或等待本轮结束。')
      if(p.type==='dismissClarification') {
        change(current,'dismissed')
        return {id:current.id}
      }
      if(p.type!=='confirmClarification' || current.kind!=='in-your-own-words' || current.status!=='completed' ||
        !metadata.get(current.id)?.answer) return conflict('请先完成复述并检查内容。')
      if(current.version!==lead.version) return conflict('模型设置或项目要求有变化，请重新复述后确认。')
      const text=readText(p.text,'确认后的要求',32000)
      if(shortcut.test(text)) return conflict('这是澄清指令，请在讨论框继续补充。')
      const result=post(lead,text)
      change(current,'confirmed',result.id)
      return result
    },
  }
}
