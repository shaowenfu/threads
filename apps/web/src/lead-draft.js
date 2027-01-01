import {translate} from './localization.js'
import {createDictation} from './dictation.js'

const restate='in-your-own-words'
const modes={[restate]:translate("复述确认"),reframe:translate("找术语")}
const valid=kind=>Object.hasOwn(modes,kind)
const capture=phase=>['checking','listening','stopping'].includes(phase)
const finished=state=>state && !['queued','running'].includes(state.status)
const shortcut=/^\/(in-your-own-words|reframe)(?=\s|$)/iu
let box

export const tools=`<select class="draft-intent" aria-label="${translate("发送方式")}" title="${translate("发送方式")}">
  <option value="">${translate("直接发送")}</option><option value="in-your-own-words">${translate("复述确认")}</option><option value="reframe">${translate("找术语")}</option>
</select>
<button type="button" class="dictate" aria-label="${translate("中文本地听写")}" title="${translate("中文本地听写 · 只放入草稿")}" aria-pressed="false">
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" aria-hidden="true">
    <rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6"/>
  </svg>
</button>`
export const banner=`<div class="draft-banner" hidden>
  <span class="draft-hint"></span>
  <label hidden><input type="checkbox" class="replace-draft">${translate("替换全文")}</label>
  <button type="button" class="draft-view" hidden>${translate("查看讨论稿")}</button>
  <button type="button" class="draft-end" hidden>${translate("结束讨论")}</button>
</div>
<div class="voice-draft" hidden>
  <div><span role="status"></span>
    <button type="button" class="voice-install" hidden>${translate("下载本机中文语音包")}</button>
    <button type="button" class="voice-stop" hidden>${translate("完成听写")}</button>
    <button type="button" class="voice-close" hidden>${translate("取消")}</button>
  </div>
  <p hidden></p>
</div>`

function editor(form) {return form && box?.form===form?box:undefined}
export function detach() {
  const previous=box
  box=undefined
  previous?.mic.destroy()
}
function live(view) {
  return !!view && box===view && view.form.isConnected && view.binding===view.form.dataset.binding
}
function inputMode(view) {
  const command=shortcut.exec(view.area.value.trimStart())
  return command?command[1].toLowerCase():view.choose.value
}

export function intent(form) {
  const view=editor(form)
  if(!view) return {}
  const kind=inputMode(view)
  if(!valid(kind)) return {}
  return {clarification:kind,...(view.anchor?{clarifyFrom:view.anchor}:{}),
    ...(view.anchor && view.replace.checked?{replaceDraft:true}:{})}
}

export function restore(form,saved) {
  const view=editor(form)
  if(!view) return
  const kind=valid(saved.clarification)?saved.clarification:view.open?.kind
  choose(view,kind || '')
  view.anchor=saved.clarifyFrom
  view.replace.checked=!!(view.open && view.anchor===view.open.id && saved.replaceDraft)
  describe(view)
}

export function submitted(form,kind) {
  const view=editor(form)
  choose(view,kind)
  view.replace.checked=false
}

export function accepted(form,item,id) {
  const view=editor(form)
  if(!view || view.anchor!==item.clarifyFrom || view.open?.id===id) return
  view.anchor=id
  view.receipt=id
  describe(view)
}

function needsReview(view) {
  return !!inputMode(view) && !!view.area.value && view.anchor!==view.open?.id &&
    !(view.receipt && view.anchor===view.receipt)
}

export function ready(form) {
  const view=editor(form)
  if(!live(view) || capture(view.phase)) return false
  if(!needsReview(view)) return true
  const {open,escape}=view
  const body=open?`<p>${translate("讨论稿已经变化。请核对以下内容，再决定是否把输入框里的文字作为补充。")}</p>`+
    '<div class="draft-original">'+escape(open.draft)+'</div>':`<p>${translate("上次讨论已结束。输入框里的文字可以单独开始一次新讨论。")}</p>`
  view.dialog(translate("核对讨论稿"),body,open?translate("作为补充"):translate("单独讨论"),()=>{
    if(!live(view) || view.open?.id!==open?.id) throw Error(translate("讨论稿又有变化，请重新核对。"))
    view.anchor=open?.id
    view.replace.checked=false
    view.update(view.area)
    view.notify(translate("已核对。请检查输入框里的内容，再发送。"))
  })
  return false
}

function choose(view,kind) {
  view.choose.value=kind
  if(kind) sessionStorage.setItem(view.key,kind)
  else sessionStorage.removeItem(view.key)
}

function describe(view) {
  const {form,open,area,choose,replace}=view
  const kind=inputMode(view)
  const blocked=capture(view.phase)
  const protectedText=!!kind || !!open || !!view.receipt
  const closed=finished(open)
  const canReplace=!!open && !blocked && !needsReview(view)
  const text=open?translate("讨论中，补充内容不会派单。"):kind==='reframe'?translate("列出 8–12 个相关概念，说明区别，供你选择。")
    :translate("先复述目标、问题和理解，你确认后才执行。")
  form.querySelector('.draft-banner').hidden=!protectedText
  form.querySelector('.draft-hint').textContent=needsReview(view)?translate("讨论稿已变化，发送前请核对。"):
    replace.checked && canReplace?translate("仅以这次的完整描述重新讨论。"):text
  form.querySelector('.draft-view').hidden=!open
  form.querySelector('.draft-end').hidden=!closed || blocked
  replace.parentElement.hidden=!canReplace
  choose.options[0].disabled=!!open || !!view.receipt
  choose.disabled=blocked
  choose.classList.toggle('discussing',!!kind)
  form.toggleAttribute('data-clarifying',protectedText)
  form.toggleAttribute('data-listening',blocked)
  const mention=form.querySelector('[data-action=mention]')
  if(mention) mention.disabled=protectedText || blocked
  if(!blocked && kind && !view.statusUnavailable) {
    area.placeholder=open && !replace.checked?translate("补充背景、纠正理解，或选中需要的术语…"):
      kind==='reframe'?translate("描述想要的效果，不必先知道术语…"):translate("写下想法、背景和顾虑，先让 Coordinator 复述…")
  } else area.placeholder=view.placeholder
}

export function changed(form) {
  const view=editor(form)
  if(view) describe(view)
}

function microphone(view) {
  const {form,area}=view
  const region=form.querySelector('.voice-draft'),record=form.querySelector('.dictate')
  const end=region.querySelector('.voice-stop'),cancel=region.querySelector('.voice-close')
  const install=region.querySelector('.voice-install')
  const status=region.querySelector('[role=status]'),preview=region.querySelector('p')
  let overflow=''
  function paint({phase,message,preview:text,canInstall}) {
    if(!live(view)) return
    view.phase=phase
    const busy=capture(phase)
    const listening=phase==='listening'
    region.hidden=!message && !overflow
    region.dataset.phase=phase
    install.hidden=!canInstall
    status.textContent=overflow?translate("超过草稿长度。请复制下方文字，分段提交。"):message
    preview.textContent=overflow || text || ''
    preview.hidden=!preview.textContent
    end.hidden=!listening
    cancel.hidden=region.hidden
    cancel.textContent=busy?translate("取消"):translate("关闭")
    record.disabled=phase==='installing' || (busy && !listening)
    record.setAttribute('aria-pressed',String(busy))
    record.title=listening?translate("完成听写"):translate("中文本地听写 · 只放入草稿")
    record.setAttribute('aria-label',listening?translate("结束本地听写"):translate("中文本地听写"))
    describe(view)
    view.updateSend(area)
  }
  function insert(text) {
    if(!live(view) || !text.trim()) return
    const combined=area.value+(area.value && !/\s$/u.test(area.value)?'\n':'')+text.trim()
    if(combined.length>area.maxLength) {overflow=text;return}
    area.value=combined
    view.update(area)
    area.focus({preventScroll:true})
    area.setSelectionRange(combined.length,combined.length)
  }
  const mic=createDictation({onChange:paint,onText:insert})
  // A settings change may reuse this form. Remove any old interim speech.
  paint({phase:'idle',message:''})
  record.onclick=()=>{
    if(overflow) return view.notify(translate("请先复制听写文字或关闭提示。"))
    if(view.phase==='listening') mic.stop()
    else if(!capture(view.phase)) void mic.start()
  }
  end.onclick=()=>mic.stop()
  install.onclick=()=>void mic.install()
  cancel.onclick=()=>{
    mic.cancel()
    overflow=''
    paint({phase:'idle',message:''})
  }
  return mic
}

function mount(form,p,api) {
  const area=form.querySelector('textarea')
  const select=form.querySelector('.draft-intent')
  const key=form.dataset.draft+':intent'
  const view={...api,form,area,choose:select,key,replace:form.querySelector('.replace-draft'),
    binding:form.dataset.binding,phase:'idle',project:p,placeholder:area.placeholder}
  box=view
  const saved=sessionStorage.getItem(key)
  if(valid(saved)) select.value=saved
  select.onchange=()=>{
    choose(view,select.value)
    describe(view)
    view.update(area)
    area.focus({preventScroll:true})
  }
  view.replace.onchange=()=>view.update(view.area)
  form.querySelector('.draft-end').onclick=()=>dismiss(view)
  form.querySelector('.draft-view').onclick=()=>inspectDraft(view)
  view.mic=microphone(view)
  return view
}

export function compose(form,p,api,saved) {
  if(!form?.dataset.lead) return detach()
  if(box && (!live(box) || box.form!==form)) detach()
  const fresh=!editor(form)
  const view=editor(form)??mount(form,p,api)
  const old=view.open
  const open=p.coordination?.clarification
  view.project=p
  view.open=open
  view.placeholder=view.area.placeholder
  view.statusUnavailable=!p.lead.connected || p.lead.hold || p.lead.modelMissing
  const existing=saved && saved.text===view.area.value && saved.binding===view.binding
  if(fresh || old?.id!==open?.id) {
    // A different tab may have replaced the discussion while this tab
    // still holds only a voice preview. Never route that audio to a new draft.
    if(!fresh && capture(view.phase)) {
      view.mic.cancel()
      view.notify(translate("讨论稿发生变化，已停止听写。请核对新的讨论内容。"))
    }
    if(open?.id===view.receipt || old?.id!==open?.id) view.receipt=undefined
    if(existing && (saved.clarification || open)) restore(form,saved)
    else {
      view.replace.checked=false
      view.anchor=open?.id
      // Never upgrade unsent discussion text to a dispatch request.
      if(open && (!view.choose.value || !view.area.value)) choose(view,open.kind)
      else if(old && !open && !view.area.value) choose(view,'')
    }
  }
  describe(view)
  view.updateSend(view.area)
}

function inspectDraft(view) {
  const {open,dialog,escape}=view
  if(!open) return
  dialog(translate("当前讨论稿"),'<div class="draft-original">'+escape(open.draft)+'</div>')
}

function dismiss(view) {
  const {open,dialog,send,project}=view
  if(!finished(open)) return
  dialog(translate("结束本次讨论"),`<p>${translate("保留讨论记录，不执行讨论稿，也不影响正在进行的任务。")}</p>`,translate("结束讨论"),
    ()=>send(project,'dismissClarification',{id:open.id,confirm:true}))
}

function confirmDraft(view) {
  const {open,dialog,send,project,escape,area}=view
  if(open?.kind!==restate || open.status!=='completed') return
  if(capture(view.phase) || area.value.trim()) return view.notify(translate("请先处理输入框里的补充内容，再确认本次要求。"))
  if(open.version!==project.lead.version) return view.notify(translate("项目要求或设置有变化，请先重新复述。"))
  dialog(translate("确认最终要求"),`<p>${translate("只发送下方文字。确认后 Coordinator 可以按当前项目权限派单。")}</p>
    <label>${translate("最终要求")}<textarea name="text" class="final-brief" required maxlength="32000" rows="8">${escape(open.draft)}</textarea></label>`,
    translate("确认并发送"),fields=>send(project,'confirmClarification',{id:open.id,confirm:true,text:fields.text}))
}

function selectedConcepts(view,section) {
  const {area}=view
  const selected=[...section.querySelectorAll('input:checked')].map(field=>{
    const term=view.project.coordination.turns.find(t=>t.id===view.open.id).clarification.answer.concepts[Number(field.value)]
    return term.term+'（'+term.meaning+'）'
  })
  if(!selected.length) return
  const next=area.value+(area.value?'\n':'')+'我想采用以下概念，请结合之前的描述复述需求。\n'+selected.join('\n')
  if(next.length>area.maxLength) return view.notify(translate("内容较长，请精简已有草稿或减少选择。"))
  choose(view,restate)
  view.replace.checked=false
  area.value=next
  describe(view)
  view.update(area)
  area.focus({preventScroll:true})
  area.setSelectionRange(next.length,next.length)
}

function paragraph(element,tag,text) {
  const part=document.createElement(tag)
  part.textContent=text
  element.append(part)
  return part
}

// Structured advice is rendered exclusively as text. In particular, model
// content cannot load a remote resource or create an action in this card.
export function answer(m) {
  const {answer:reply,state}=m.detail.clarification
  const section=document.createElement('section')
  section.className='draft-answer'
  const editable=state==='open' && m.detail.visible
  const title=reply.kind===restate?translate("我的理解"):reply.concepts.length+translate(" 个相关概念")
  const note={confirmed:translate("已确认"),dismissed:translate("讨论已结束"),continued:translate("已有补充")}[state]
  const header=paragraph(section,'header',title)
  paragraph(header,'span',note || translate("仅讨论"))
  function act(callback) {
    const view=box
    if(!live(view) || view.open?.id!==m.turnId) return box?.notify(translate("请先返回主会话，核对最新讨论稿。"))
    if(capture(view.phase)) return view.notify(translate("请先完成或取消听写。"))
    return callback(view)
  }
  const footer=document.createElement('div')
  footer.className='draft-actions'
  const action=(text,run,primary=false)=>{
    const control=paragraph(footer,'button',text)
    control.type='button'
    if(primary) control.className='draft-primary'
    control.onclick=()=>Promise.resolve(act(run)).catch(error=>box?.notify(error.message))
    return control
  }
  if(reply.kind===restate) {
    const rows=[[translate("目标"),reply.goal],[translate("要解决的问题"),reply.problem],[translate("任务范围与理解"),reply.understanding]]
    if(reply.questions.length) rows.push([translate("待确认"),reply.questions.join('\n')])
    const list=document.createElement('dl')
    for(const [name,value] of rows) {
      paragraph(list,'dt',name)
      paragraph(list,'dd',value)
    }
    section.append(list)
    if(editable) {
      action(translate("补充或纠正"),view=>{choose(view,restate);describe(view);view.area.focus()})
      if(m.detail.requestedVersion!==m.detail.revision) {
        action(translate("按新设置复述"),view=>view.send(view.project,'send',{clarification:restate,clarifyFrom:m.turnId,
          text:view.open.draft,replaceDraft:true}),true)
      } else action(translate("确认并继续"),confirmDraft,true)
    }
  } else {
    const options=paragraph(section,'div','')
    options.className='draft-concepts'
    for(const [i,concept] of reply.concepts.entries()) {
      const item=paragraph(options,editable?'label':'div','')
      if(editable) {
        const field=document.createElement('input')
        field.type='checkbox'
        field.value=String(i)
        field.setAttribute('aria-label',concept.term)
        item.append(field)
      }
      const lines=paragraph(item,'div','')
      paragraph(lines,'strong',concept.term)
      paragraph(lines,'p',concept.meaning)
      paragraph(lines,'p',concept.difference).className='concept-difference'
    }
    if(editable) {
      paragraph(footer,'span',translate("可多选，带入草稿后仍可编辑。"))
      const select=action(translate("带入复述"),view=>selectedConcepts(view,section),true)
      select.disabled=true
      section.onchange=()=>{
        const n=section.querySelectorAll('input:checked').length
        select.disabled=!n
        select.textContent=n?translate("带入复述 · ")+n:translate("带入复述")
      }
    }
  }
  if(editable) section.append(footer)
  return section
}

window.addEventListener('pagehide',()=>box?.mic.cancel())
