import {createHash} from 'node:crypto'
import type {Call} from './codex-desktop.ts'

export type Binding = {projectId:string; sessionId:string; path:string; lastTurn:string|null}
export type Attachment = {type:'input'|'generated'; index:number; itemId:string; turnId:string; localPath?:string}
export type ChatEntry = {
  id:string; kind:'prompt'|'reply'; text:string; createdAt:number; attachments:Attachment[]; clientId?:string
}
export type ChatTurn = {id:string; entries:ChatEntry[]; clients:string[]}
export type History = {turns:ChatTurn[]; latest:string}

type Input = {type:string; text?:string; path?:string}
type Item = {
  id:string; type:string; clientId?:string; phase?:string; text?:string
  content?:Input[]; startedAtMs?:number; completedAtMs?:number
}
type Turn = {id:string; startedAt?:number; completedAt?:number; items:Item[]}
type Page = {data:Turn[]; nextCursor?:string|null}

// Project and turn scope matter: older app servers number some items locally.
function visible(turn:Turn, binding:Binding):ChatTurn {
  const entries:ChatEntry[] = []
  const clients:string[] = []
  const generated:Attachment[] = []
  for (const item of turn.items) {
    if (!item.id) continue
    const id = createHash('sha256').update(JSON.stringify([binding.projectId,binding.sessionId,turn.id,item.id])).digest('hex')
    if (item.type === 'userMessage') {
      if (item.clientId) clients.push(item.clientId)
      const content = item.content ?? []
      const text = content.filter(c => c.type === 'text').map(c => c.text).join('\n')
      const attachments:Attachment[] = []
      for (const part of content) {
        if (part.type === 'image' || part.type === 'localImage') {
          attachments.push({type:'input',turnId:turn.id,itemId:item.id,index:attachments.length,
            localPath:part.type === 'localImage' ? part.path : undefined})
        }
      }
      if (text || attachments.length) entries.push({id,kind:'prompt',text,attachments,clientId:item.clientId,
        createdAt:item.startedAtMs ?? (turn.startedAt ?? 0)*1000})
    } else if (item.type === 'imageGeneration') {
      generated.push({type:'generated',turnId:turn.id,itemId:item.id,index:0})
    } else if (item.type === 'agentMessage' && (item.phase === 'final_answer' || !item.phase) && item.text) {
      entries.push({id,kind:'reply',text:item.text,attachments:[],
        createdAt:item.completedAtMs ?? item.startedAtMs ?? (turn.completedAt ?? turn.startedAt ?? 0)*1000})
    }
  }
  const answer = entries.findLast(e => e.kind === 'reply')
  if (answer) answer.attachments.push(...generated)
  return {id:turn.id,entries,clients}
}

// Summary pages contain user-facing items. Never request the full rollout, tools,
// reasoning, or image payloads. Revisit the last turn so its final answer can arrive later.
export async function history(rpc:Call, binding:Binding):Promise<History | null> {
  const turns:ChatTurn[] = []
  let cursor:string|null|undefined
  do {
    const page:Page = await rpc('thread/turns/list', {
      threadId:binding.sessionId, itemsView:'summary', deferImages:true,
      sortDirection:'desc',limit:10,cursor
    })
    for (const turn of page.data) {
      turns.push(visible(turn,binding))
      if (turn.id === binding.lastTurn) break
    }
    cursor = page.nextCursor
  } while (binding.lastTurn && turns.at(-1)?.id !== binding.lastTurn && cursor && turns.length < 100)
  if (!turns.length) return null
  return {latest:turns[0].id,turns:turns.reverse()}
}
