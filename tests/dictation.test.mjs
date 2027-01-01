import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createDictation} from '../apps/web/src/dictation.js'

const local={langs:['zh-CN'],processLocally:true}
const result=(text,isFinal)=>Object.assign([{transcript:text}],{isFinal})

function browser({availability=()=> 'available',download=()=>true,localSupport='normal',start,stop}={}) {
  const probes=[],installs=[],instances=[]
  class Speech {
    static available(options) {
      assert.equal(this,Speech)
      probes.push(options)
      return availability(probes.length)
    }
    constructor() {
      if(localSupport!=='missing') Object.defineProperty(this,'processLocally',{
        get:()=>this.local??false,
        set:value=>{if(localSupport==='throws') throw Error('unsupported');if(localSupport!=='ignored') this.local=value},
      })
      this.starts=this.stops=this.aborts=0
      instances.push(this)
    }
    start() {this.starts++;start?.(this)}
    stop() {this.stops++;stop?.(this)}
    abort() {this.aborts++;this.onerror?.({error:'aborted'});this.onend?.()}
    emit(resultIndex,...results) {this.onresult?.({resultIndex,results})}
  }
  if(download) Speech.install=function(options) {
    assert.equal(this,Speech)
    installs.push(options)
    return download(installs.length)
  }
  return {Speech,probes,installs,instances}
}

function recorder(win) {
  const states=[],texts=[]
  const controls=createDictation({win,onChange:state=>states.push(state),onText:text=>texts.push(text)})
  return {controls,states,texts,last:()=>states.at(-1)}
}

test('checking is lazy and each recognizer is configured for Chinese local processing before starting',async ()=>{
  const checked=Promise.withResolvers()
  const f=browser({availability:()=>checked.promise,start:instance=>{
    assert.equal(instance.processLocally,true)
    assert.equal(instance.lang,'zh-CN')
    assert.equal(instance.continuous,true)
    assert.equal(instance.interimResults,true)
  }})
  const {controls,states,last}=recorder({SpeechRecognition:f.Speech})
  assert.deepEqual(f.probes,[])
  assert.deepEqual(f.instances,[])
  assert.deepEqual(states,[])
  const starting=controls.start()
  assert.equal(last().phase,'checking')
  await controls.start()
  assert.deepEqual(f.probes,[local])
  assert.deepEqual(f.instances,[])
  checked.resolve('available')
  await starting
  assert.equal(f.instances[0].starts,1)
  f.instances[0].onstart()
  assert.equal(last().phase,'listening')
  assert.deepEqual(f.installs,[])
  controls.destroy()
})

test('a missing or ineffective local mode prevents any attempt to use the microphone',async ()=>{
  for(const localSupport of ['missing','ignored','throws']) {
    const f=browser({localSupport})
    const {controls,last,texts}=recorder({SpeechRecognition:f.Speech})
    await controls.start()
    assert.equal(last().phase,'error')
    assert.equal(f.instances[0].starts,0)
    assert.equal(f.installs.length,0)
    assert.deepEqual(texts,[])
  }
  const unsupported=recorder({SpeechRecognition:class RemoteOnly {constructor(){assert.fail('should not instantiate')}}})
  await unsupported.controls.start()
  assert.equal(unsupported.last().phase,'error')
  const f=browser()
  const prefixed=recorder({SpeechRecognition:class Unknown {},webkitSpeechRecognition:f.Speech})
  await prefixed.controls.start()
  assert.deepEqual(f.probes,[local])
  assert.equal(f.instances[0].starts,1)
  prefixed.controls.destroy()
})

test('only an explicit request installs the local language pack, and a fresh start is still required',async ()=>{
  const downloaded=Promise.withResolvers()
  const f=browser({availability:count=>count===1?'downloadable':'available',download:()=>downloaded.promise})
  const {controls,last,texts}=recorder({SpeechRecognition:f.Speech})
  await controls.install()
  await controls.start()
  assert.equal(last().canInstall,true)
  assert.match(last().message,/联网/u)
  assert.deepEqual(f.installs,[])
  assert.deepEqual(f.instances,[])

  const installing=controls.install()
  assert.equal(last().phase,'installing')
  assert.equal(last().canInstall,undefined)
  await controls.install()
  await controls.start()
  assert.deepEqual(f.installs,[local])
  downloaded.resolve(true)
  await installing
  assert.equal(last().phase,'idle')
  assert.match(last().message,/再次点击/u)
  assert.deepEqual(f.instances,[])
  assert.deepEqual(texts,[])

  await controls.start()
  assert.deepEqual(f.probes,[local,local])
  assert.equal(f.instances[0].starts,1)
  controls.destroy()
})

test('lack of a local language, an in-progress download or an unavailable installer cannot start recognition',async ()=>{
  for(const availability of ['downloadable','downloading','unavailable',true]) {
    const f=browser({availability:()=>availability,download:null})
    const {controls,last}=recorder({SpeechRecognition:f.Speech})
    await controls.start()
    assert.equal(last().phase,'error')
    assert.equal(last().canInstall,undefined)
    await controls.install()
    assert.deepEqual(f.instances,[])
    assert.deepEqual(f.installs,[])
  }
  for(const download of [()=>false,()=>Promise.reject(Error('internal provider diagnostic'))]) {
    const f=browser({availability:()=> 'downloadable',download})
    const {controls,last}=recorder({SpeechRecognition:f.Speech})
    await controls.start()
    await controls.install()
    assert.equal(last().phase,'error')
    assert.equal(last().canInstall,undefined)
    assert.doesNotMatch(last().message,/internal provider diagnostic/u)
    assert.deepEqual(f.instances,[])
  }
})

test('real result indices preserve repeated speech and replace or remove interim text',async ()=>{
  const f=browser()
  const {controls,last,texts}=recorder({SpeechRecognition:f.Speech})
  await controls.start()
  const [speech]=f.instances
  speech.onstart()
  const first=result('请复核',true), repeated=result('请复核',true)
  speech.emit(0,first,result('补',false),result('多出的预览',false))
  assert.equal(last().preview,'请复核补多出的预览')
  speech.emit(1,first,result(' <b>草稿</b>',false))
  assert.equal(last().preview,'请复核 <b>草稿</b>')
  speech.emit(1,first,repeated,result(' 保留',false))
  assert.equal(last().preview,'请复核请复核 保留')
  speech.emit(0,first,repeated,result(' 仍然临时',false))
  assert.deepEqual(texts,[])
  controls.stop()
  controls.stop()
  await controls.start()
  assert.equal(speech.stops,1)
  assert.equal(f.instances.length,1)
  assert.equal(last().phase,'stopping')
  speech.emit(2,first,repeated,result(' 正式文本',true),result(' 丢弃尾部',false))
  assert.equal(last().phase,'stopping')
  const end=speech.onend
  end()
  end()
  assert.deepEqual(texts,['请复核请复核 正式文本'])
  assert.deepEqual(last(),{phase:'idle',message:'已将确认的文字放入草稿。',preview:''})
})

test('cancellation discards everything, including late events from a previous project',async ()=>{
  const firstCheck=Promise.withResolvers()
  const f=browser({availability:count=>count===1?firstCheck.promise:'available'})
  const {controls,last,texts}=recorder({SpeechRecognition:f.Speech})
  const oldStart=controls.start()
  controls.stop()
  assert.equal(last().phase,'idle')
  await controls.start()
  firstCheck.resolve('available')
  await oldStart
  assert.equal(f.instances.length,1)
  const [old]=f.instances
  old.onstart()
  old.emit(0,result('上一项目内容',true))
  const oldResult=old.onresult,oldError=old.onerror,oldEnd=old.onend
  controls.cancel()
  assert.equal(old.aborts,1)
  await controls.start()
  const next=f.instances[1]
  next.onstart()
  oldResult({resultIndex:0,results:[result('迟到的旧文本',true)]})
  oldError({error:'no-speech'})
  oldEnd()
  assert.equal(last().phase,'listening')
  assert.equal(last().preview,'')
  assert.deepEqual(texts,[])
  next.emit(0,result('当前项目内容',true))
  next.onend()
  assert.deepEqual(texts,['当前项目内容'])
})

test('destroy and cancellation never surface late capability or install results',async ()=>{
  const checking=Promise.withResolvers()
  const f=browser({availability:()=>checking.promise})
  const first=recorder({SpeechRecognition:f.Speech})
  const pending=first.controls.start()
  first.controls.destroy()
  checking.reject(Error('late capability error'))
  await pending
  assert.equal(first.states.length,1)
  assert.deepEqual(f.instances,[])

  const downloaded=Promise.withResolvers()
  const download=browser({availability:count=>count===1?'downloadable':'available',download:()=>downloaded.promise})
  const second=recorder({SpeechRecognition:download.Speech})
  await second.controls.start()
  const installing=second.controls.install()
  second.controls.cancel()
  await second.controls.start()
  download.instances[0].onstart()
  downloaded.resolve(true)
  await installing
  assert.equal(second.last().phase,'listening')
  const lateEnd=download.instances[0].onend
  second.controls.destroy()
  lateEnd()
  await second.controls.start()
  await second.controls.install()
  assert.equal(second.last().phase,'listening')
  assert.equal(download.instances.length,1)
  assert.equal(download.instances[0].aborts,1)
  assert.deepEqual(second.texts,[])
})

test('permission and capture faults are safe, and a later interruption preserves only confirmed text once',async ()=>{
  for(const [error,description] of [['not-allowed','未允许'],['audio-capture','无法使用麦克风'],['no-speech','没有检测到']]) {
    const f=browser()
    const {controls,last,texts}=recorder({SpeechRecognition:f.Speech})
    await controls.start()
    f.instances[0].onerror({error,message:'browser detail should not be exposed'})
    assert.equal(last().phase,'error')
    assert.ok(last().message.includes(description))
    assert.doesNotMatch(last().message,/browser detail/u)
    assert.deepEqual(texts,[])
  }
  const f=browser({stop:()=>{throw Error('native stop refused')}})
  const {controls,last,texts}=recorder({SpeechRecognition:f.Speech})
  await controls.start()
  const [speech]=f.instances
  speech.emit(0,result('最终确认',true),result('临时内容',false))
  const end=speech.onend
  controls.stop()
  end()
  assert.equal(speech.aborts,1)
  assert.equal(last().phase,'error')
  assert.match(last().message,/已保留/u)
  assert.equal(last().preview,'')
  assert.deepEqual(texts,['最终确认'])
})

test('a recognizer missing the end event times out without losing confirmed text',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=browser()
  const {controls,last,texts}=recorder({SpeechRecognition:f.Speech})
  await controls.start()
  const [speech]=f.instances
  speech.emit(0,result('可保留',true),result('暂时推测',false))
  const end=speech.onend
  controls.stop()
  t.mock.timers.tick(5000)
  end()
  assert.equal(speech.aborts,1)
  assert.equal(last().phase,'error')
  assert.match(last().message,/超时/u)
  assert.deepEqual(texts,['可保留'])
})
