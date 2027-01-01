import {translate} from './localization.js'
import {renderMessage} from './rich.js'

// Reassemble before Markdown parsing so a page boundary cannot split a fence.
export const memberTexts = new WeakMap()
export async function loadMemberBody(bubble,m,project) {
  const {part,version,pages}=m.body
  const query=new URLSearchParams({project,thread:m.threadId,message:m.promptId || m.id,part,version})
  const status=document.createElement('button')
  status.type='button'
  status.className='member-body-load'
  bubble.replaceChildren(status)
  const chunks=[]
  async function resume() {
    if(status.disabled) return
    status.disabled=true
    try {
      while(chunks.length<pages) {
        status.textContent=translate("加载正文 ")+(chunks.length+1)+' / '+pages
        query.set('page',chunks.length)
        const response=await fetch('/api/member-output?'+query,{cache:'no-store'})
        if (!bubble.isConnected) return
        if (!response.ok) throw Error()
        const {text}=await response.json()
        if(typeof text!=='string') throw Error()
        chunks.push(text)
      }
      if (!bubble.isConnected) return
      const text=chunks.join('')
      bubble.replaceChildren(renderMessage({...m,text}))
      memberTexts.set(bubble,text)
    } catch {
      status.textContent=translate("正文加载中断，点击继续")
      status.disabled=false
    }
  }
  status.onclick=resume
  await resume()
}

export function memberEntries(m) {
  if(m.kind==='reply' && m.exchange?.kind==='report') return [{...m,exchange:undefined}]
  if(!m.activity) return [m]
  const steps=[],notes=[]
  const promptId=m.id.slice('activity-'.length)
  m.activity.steps.forEach((step,i)=>{
    if(step.kind!=='commentary') steps.push(step)
    else notes.push({id:m.id+'-'+i,promptId,threadId:m.threadId,kind:'reply',progress:true,legacy:!step.at,
      text:step.text,body:step.body,createdAt:step.at || m.createdAt})
  })
  return [{...m,activity:{...m.activity,steps}},...notes]
}
