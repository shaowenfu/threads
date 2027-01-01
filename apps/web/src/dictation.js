import {translate} from './localization.js'
const language='zh-CN'
const localOptions=()=>({langs:[language],processLocally:true})
const unavailable=translate("浏览器未确认中文本地听写可用。")
const liveMessages={listening:translate("正在本地听写。"),stopping:translate("正在等待最后的听写结果。")}
const errors=new Map([
  ['not-allowed',translate("浏览器未允许使用麦克风。")],
  ['NotAllowedError',translate("浏览器未允许使用麦克风。")],
  ['SecurityError',translate("当前页面无法使用麦克风。")],
  ['audio-capture',translate("无法使用麦克风。")],
  ['NotFoundError',translate("未找到可用的麦克风。")],
  ['NotReadableError',translate("无法读取麦克风。")],
  ['no-speech',translate("没有检测到语音。")],
  ['language-not-supported',unavailable],
  ['service-not-allowed',unavailable],
  ['network',translate("浏览器的本地听写服务已中断。")],
  ['aborted',translate("浏览器中断了本地听写。")],
])

function speechConstructor(win) {
  return [win.SpeechRecognition,win.webkitSpeechRecognition]
    .find(ctor=>typeof ctor==='function' && typeof ctor.available==='function')
}

function updateSegments(segments,{results,resultIndex}) {
  if(!Number.isSafeInteger(results?.length) || results.length<0 ||
    !Number.isSafeInteger(resultIndex) || resultIndex<0 || resultIndex>results.length) return
  // A result event carries the entire session's indices. Final entries stay
  // fixed, while the browser can replace or remove the interim suffix.
  const from=Math.min(resultIndex,segments.length)
  for(let i=from;i<results.length;i++) {
    if(segments[i]?.final) continue
    const result=results[i]
    const text=result?.[0]?.transcript
    segments[i]=typeof text==='string'?{text,final:result.isFinal===true}:undefined
  }
  while(segments.length>results.length && !segments.at(-1)?.final) segments.pop()
}

export function createDictation({onChange,onText,win=window}) {
  let current=null,installer=null,installing=false,destroyed=false

  function publish(phase,message,preview='') {
    if(!destroyed) onChange({phase,message,preview,...(installer?{canInstall:true}:{})})
  }

  function release(session,abort) {
    current=null
    clearTimeout(session.stopTimer)
    session.segments?.splice(0)
    const recognition=session.recognition
    if(!recognition) return
    recognition.onstart=recognition.onresult=recognition.onerror=recognition.onend=null
    if(abort) try {recognition.abort()} catch { /* The browser may already have stopped. */ }
  }

  function finish(session,error) {
    if(current!==session) return
    const text=session.segments.filter(part=>part?.final).map(part=>part.text).join('').trim()
    release(session,!!error)
    if(text) onText(text)
    if(current || destroyed) return
    if(error) publish('error',error+(text?translate(" 已保留确认的文字。"):''))
    else publish('idle',text?translate("已将确认的文字放入草稿。"):translate("没有识别到可放入草稿的文字。"))
  }

  function live(session) {
    const phase=session.phase
    publish(phase,liveMessages[phase],session.segments.map(part=>part?.text).join(''))
  }

  async function start() {
    if(current || destroyed) return
    const session={phase:'checking',recognition:null,segments:[]}
    current=session
    installer=null
    publish('checking',translate("正在检查中文本地听写。"))
    if(current!==session) return
    let recognition
    try {
      const Recognition=speechConstructor(win)
      const availability=Recognition && await Recognition.available(localOptions())
      if(current!==session) return
      if(availability!=='available') {
        if(availability==='downloadable' && !installing && typeof Recognition.install==='function') installer=Recognition
        const preparing=availability==='downloading' || availability==='downloadable' && installing
        const message=installer?translate("可下载本机中文语音包。浏览器可能需要联网。")
          :preparing?translate("浏览器正在准备中文语音包，请稍后重试。"):unavailable
        finish(session,message)
        return
      }
      recognition=new Recognition()
      if(!('processLocally' in recognition)) throw Error(unavailable)
      recognition.processLocally=true
      if(recognition.processLocally!==true) throw Error(unavailable)
      recognition.lang=language
      recognition.continuous=true
      recognition.interimResults=true
      if(typeof recognition.start!=='function' || typeof recognition.stop!=='function' ||
        typeof recognition.abort!=='function' || recognition.processLocally!==true) throw Error(unavailable)
    } catch {
      finish(session,unavailable)
      return
    }
    if(current!==session) return
    session.recognition=recognition
    recognition.onstart=()=>{
      if(current!==session || session.phase==='stopping') return
      session.phase='listening'
      live(session)
    }
    recognition.onresult=event=>{
      if(current!==session) return
      updateSegments(session.segments,event)
      if(session.phase==='checking') session.phase='listening'
      live(session)
    }
    recognition.onerror=event=>finish(session,errors.get(event.error)??translate("本地听写未能完成。"))
    recognition.onend=()=>finish(session)
    try {recognition.start()} catch(error) {finish(session,errors.get(error?.name)??translate("无法启动本地听写。"))}
  }

  async function install() {
    if(!installer || current || installing || destroyed) return
    const Recognition=installer
    // Preparing an optional pack captures no audio. Keep the text composer
    // usable even if the browser waits indefinitely for a download prompt.
    const session={phase:'installing'}
    current=session
    installer=null
    publish(session.phase,translate("浏览器正在准备本机中文语音包，可以继续发送文字。"))
    if(current!==session) return
    installing=true
    let installed=false
    try {installed=await Recognition.install(localOptions())===true}
    catch { /* Browser declined or could not install the language pack. */ }
    finally {installing=false}
    if(current!==session) return
    release(session,false)
    if(installed) publish('idle',translate("本机中文语音包已准备好，请再次点击开始听写。"))
    else publish('error',translate("浏览器未能准备本机中文语音包。"))
  }

  function stop() {
    const session=current
    if(!session || session.phase==='stopping') return
    if(!session.recognition) {cancel();return}
    session.phase='stopping'
    live(session)
    if(current!==session) return
    session.stopTimer=setTimeout(()=>finish(session,translate("等待最后的听写结果超时。")),5000)
    try {session.recognition.stop()} catch {finish(session,translate("无法正常结束本地听写。"))}
  }

  function cancel() {
    if(destroyed || (!current && !installer)) return
    installer=null
    if(current) release(current,true)
    publish('idle',translate("已取消本地听写。"))
  }

  function destroy() {
    destroyed=true
    installer=null
    if(current) release(current,true)
  }

  return {start,stop,cancel,destroy,install}
}
