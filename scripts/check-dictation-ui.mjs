// Real workbench page with offline state and speech fixtures. No recording or model calls.
import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {test} from 'node:test'
import {fixture} from './lead-input-fixture.mjs'

const shots=process.env.THREADS_UI_SCREENSHOTS
const locale={langs:['zh-CN'],processLocally:true}

async function capture(page,label) {
  if(!shots) return
  await mkdir(shots,{recursive:true})
  await page.screenshot({path:join(shots,'dictation-offline-'+label+'.png')})
}

async function mockDictation(t,availability='available') {
  const f=await fixture(t)
  await f.page.addInitScript(availability=>{
    const speech={probes:[],installs:[],instances:[],snapshot() {
      return {probes:this.probes,installs:this.installs,instances:this.instances.map(({processLocally,lang,continuous,
        interimResults,stops,aborts})=>({processLocally,lang,continuous,interimResults,stops,aborts}))}
    }}
    let status=availability
    class SpeechFixture {
      static async available(options) {speech.probes.push(options);return status}
      static install(options) {
        speech.installs.push(options)
        return new Promise(resolve=>{speech.finishInstall=()=>{status='available';resolve(true)}})
      }
      processLocally=false
      stops=0
      aborts=0
      start() {
        // Keep the original listeners to simulate already-dispatched callbacks.
        this.handlers={result:this.onresult,end:this.onend,error:this.onerror}
        speech.instances.push(this)
        this.onstart()
      }
      stop() {this.stops++}
      abort() {this.aborts++}
      emit(resultIndex,segments) {
        const results=segments.map(([transcript,isFinal])=>Object.assign([{transcript}],{isFinal}))
        this.handlers.result({resultIndex,results})
      }
    }
    Object.defineProperties(window,{
      SpeechRecognition:{configurable:true,value:status==='unsupported'?undefined:SpeechFixture},
      webkitSpeechRecognition:{configurable:true,value:undefined},
    })
    window.dictationFixture=speech
  },availability)
  await f.page.reload()
  const area=f.primary(), form=area.locator('..')
  const region=form.locator('.voice-draft')
  const record=form.locator('.dictate')
  const send=form.getByRole('button',{name:'发送给 Coordinator',exact:true})
  const mention=form.locator('[data-action="mention"]')
  const speechState=()=>f.page.evaluate(()=>window.dictationFixture.snapshot())
  const emit=(index,...segments)=>f.page.evaluate(({index,segments})=>window.dictationFixture.instances[index].emit(0,segments),{index,segments})
  const end=index=>f.page.evaluate(index=>window.dictationFixture.instances[index].handlers.end(),index)
  const late=(index,value)=>f.page.evaluate(({index,value})=>{
    const old=window.dictationFixture.instances[index]
    old.emit(0,[[value,true]])
    old.handlers.error({error:'aborted'})
    old.handlers.end()
  },{index,value})
  const idle=()=>record.and(form.getByRole('button',{name:'中文本地听写',exact:true})).waitFor()
  return {...f,area,form,region,record,send,mention,speechState,emit,end,late,idle}
}

async function noMessages(f) {
  // Allow input handlers, rendering, and any queued fetch to run first.
  await f.page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  assert.deepEqual(f.calls,[])
}

test('an unsupported browser shows that local Chinese dictation is unavailable',async t=>{
  const f=await mockDictation(t,'unsupported')
  await f.area.fill('原有文字。')
  await f.record.click()
  await f.region.getByRole('status').getByText('浏览器未确认中文本地听写可用。').waitFor()
  assert.equal(await f.region.locator('.voice-install').isHidden(),true)
  assert.equal(await f.area.inputValue(),'原有文字。')
  assert.deepEqual(await f.speechState(),{probes:[],installs:[],instances:[]})
  await noMessages(f)
  await capture(f.page,'unsupported')
})

test('only the dedicated download button can install a local Chinese language pack',async t=>{
  const f=await mockDictation(t,'downloadable')
  await f.record.click()
  const install=f.region.getByRole('button',{name:'下载本机中文语音包',exact:true})
  await install.waitFor()
  await f.region.getByText(/浏览器可能需要联网/u).waitFor()
  assert.deepEqual(await f.speechState(),{probes:[locale],installs:[],instances:[]})
  await capture(f.page,'download-consent')
  await install.click()
  await f.region.getByText(/正在准备本机中文语音包/u).waitFor()
  assert.deepEqual(await f.speechState(),{probes:[locale],installs:[locale],instances:[]})
  await f.page.evaluate(()=>window.dictationFixture.finishInstall())
  await f.region.getByText(/请再次点击开始听写/u).waitFor()
  assert.equal((await f.speechState()).instances.length,0)
  await f.record.click()
  await f.region.getByText('正在本地听写。').waitFor()
  assert.deepEqual(await f.speechState(),{probes:[locale,locale],installs:[locale],instances:[{
    processLocally:true,lang:'zh-CN',continuous:true,interimResults:true,stops:0,aborts:0,
  }]})
  await f.region.getByRole('button',{name:'取消',exact:true}).click()
  await noMessages(f)
})

test('a pending language pack never locks typed messages or starts the microphone on completion',async t=>{
  const f=await mockDictation(t,'downloadable')
  await f.record.click()
  await f.region.getByRole('button',{name:'下载本机中文语音包',exact:true}).click()
  await f.region.getByText(/正在准备本机中文语音包/u).waitFor()
  const text='先帮我复述库存规则。'
  await f.area.fill(text)
  assert.equal(await f.send.isEnabled(),true)
  assert.equal(await f.record.isDisabled(),true)
  assert.equal(await f.record.getAttribute('aria-pressed'),'false')
  await f.form.locator('.draft-intent').selectOption('in-your-own-words')
  await f.area.press('Enter')
  await f.count(1)
  const [{action,reply}]=f.calls
  assert.equal(action.text,text)
  assert.equal(action.clarification,'in-your-own-words')
  reply(200)
  await f.region.getByRole('button',{name:'关闭',exact:true}).click()
  await f.area.fill('下一条消息')
  await f.page.evaluate(()=>window.dictationFixture.finishInstall())
  assert.equal(await f.area.inputValue(),'下一条消息')
  assert.equal(await f.region.isHidden(),true)
  assert.equal(f.calls.length,1)
  assert.deepEqual(await f.speechState(),{probes:[locale],installs:[locale],instances:[]})
})

test('during dictation neither shortcuts nor submit route a message, and only final editable text can be sent explicitly',async t=>{
  const f=await mockDictation(t)
  await f.area.fill('已有的备件说明。')
  await f.record.click()
  await f.region.getByText('正在本地听写。').waitFor()
  assert.equal(await f.send.isDisabled(),true)
  assert.equal(await f.mention.isDisabled(),true)
  await f.area.fill('@')
  assert.equal(await f.area.inputValue(),'@')
  assert.equal(await f.page.getByRole('dialog').count(),0)
  await f.area.fill('已有的备件说明。')
  await f.area.press('Enter')
  await f.area.press('Control+Enter')
  await f.area.evaluate(area=>area.form.requestSubmit())
  await f.emit(0,['请核对库存。',true],['<b>暂定尾句</b>',false])
  await f.region.getByText(/<b>暂定尾句<\/b>/u).waitFor()
  assert.equal(await f.region.locator('b').count(),0)
  assert.equal(await f.area.inputValue(),'已有的备件说明。')
  await noMessages(f)
  await capture(f.page,'listening')

  await f.region.getByRole('button',{name:'完成听写',exact:true}).click()
  await f.region.getByText('正在等待最后的听写结果。').waitFor()
  await f.area.press('Enter')
  assert.equal((await f.speechState()).instances[0].stops,1)
  await f.emit(0,['请核对库存。',true],['未确认的尾句。',false])
  await f.end(0)
  await f.region.getByText('已将确认的文字放入草稿。').waitFor()
  assert.equal(await f.area.inputValue(),'已有的备件说明。\n请核对库存。')
  assert.equal(await f.area.isEditable(),true)
  assert.equal(await f.send.isEnabled(),true)
  await noMessages(f)
  await capture(f.page,'editable-final')

  const edited='已有的备件说明。\n请核对库存，补上差异。'
  await f.area.fill(edited)
  await noMessages(f)
  await f.send.click()
  await f.count(1)
  const [{path,action,reply}]=f.calls
  assert.equal(path,'/api/lead')
  assert.deepEqual({type:action.type,projectId:action.projectId,version:action.version,text:action.text},
    {type:'send',projectId:'first',version:1,text:edited})
  reply(200)
})

test('cancelling discards confirmed text and already queued speech callbacks',async t=>{
  const f=await mockDictation(t)
  await f.area.fill('要保留的草稿。')
  await f.record.click()
  await f.emit(0,['尚未接受的确定分段。',true],['临时分段。',false])
  await f.region.getByText(/尚未接受的确定分段/u).waitFor()
  await f.region.getByRole('button',{name:'取消',exact:true}).click()
  assert.equal((await f.speechState()).instances[0].aborts,1)
  await f.late(0,'取消后才到的终稿。')
  assert.equal(await f.region.isHidden(),true)
  assert.equal(await f.area.inputValue(),'要保留的草稿。')
  await f.idle()
  await noMessages(f)
})

test('changing projects aborts the previous recording and isolates both drafts',async t=>{
  const f=await mockDictation(t)
  await f.area.fill('第一个项目自身的草稿。')
  await f.record.click()
  await f.emit(0,['只属于第一个项目的听写。',true])
  await f.region.getByText('只属于第一个项目的听写。').waitFor()
  await f.page.getByRole('button',{name:'第二个项目',exact:true}).click()
  await f.idle()
  assert.equal(await f.area.inputValue(),'')
  assert.equal((await f.speechState()).instances[0].aborts,1)
  await f.area.fill('第二个项目自身的草稿。')
  await f.late(0,'来自旧项目的迟到结果。')
  assert.equal(await f.area.inputValue(),'第二个项目自身的草稿。')
  assert.equal(await f.region.isHidden(),true)
  await f.page.getByRole('button',{name:'第一个项目',exact:true}).click()
  assert.equal(await f.area.inputValue(),'第一个项目自身的草稿。')
  await noMessages(f)
})

test('a lead binding version change clears the previous voice controls and keeps its draft recoverable',async t=>{
  const f=await mockDictation(t)
  await f.area.fill('旧绑定的打字草稿。')
  await f.record.click()
  await f.emit(0,['旧绑定的听写预览。',true])
  await f.region.getByText('旧绑定的听写预览。').waitFor()
  f.state.projects[0].lead.version++
  await f.refresh()
  await f.page.waitForFunction(()=>document.querySelector('#write form')?.dataset.leadVersion==='2')
  assert.equal((await f.speechState()).instances[0].aborts,1)
  await f.late(0,'旧绑定的迟到终稿。')
  assert.equal(await f.region.isHidden(),true,'the old preview must not remain in the new binding')
  assert.equal(await f.record.getAttribute('aria-pressed'),'false')
  await f.idle()
  assert.equal(await f.area.inputValue(),'')
  await f.note(f.area).getByRole('button',{name:'取回草稿',exact:true}).click()
  assert.equal(await f.area.inputValue(),'旧绑定的打字草稿。')
  await noMessages(f)
})

test('closing a discussion in another tab cannot upgrade speech into a direct prompt',async t=>{
  const f=await mockDictation(t)
  const coordination=f.state.projects[0].coordination
  coordination.clarification={id:'discuss',kind:'in-your-own-words',version:1,status:'completed',draft:'只讨论。'}
  await f.refresh()
  await f.page.locator('.draft-view').waitFor()
  await f.record.click()
  await f.emit(0,['这句话不可以直接执行。',true])
  const preview=f.region.getByText('这句话不可以直接执行。')
  await preview.waitFor()
  delete coordination.clarification
  await f.refresh()
  await f.idle()
  assert.equal((await f.speechState()).instances[0].aborts,1)
  await f.late(0,'这句话也不可以执行。')
  await f.area.press('Enter')
  assert.equal(await f.area.inputValue(),'')
  await preview.waitFor({state:'hidden'})
  await noMessages(f)
})

// Opt in with `node scripts/check-dictation-ui.mjs --probe-local-speech`.
if(process.argv.includes('--probe-local-speech')) test('record Chromium on-device speech capabilities without recording or installing',async t=>{
  const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
  const browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM,
    args:['--disable-background-networking','--disable-component-update']})
  t.after(()=>browser.close())
  const context=await browser.newContext({offline:true,serviceWorkers:'block'})
  const origin='http://127.0.0.1:43219/'
  const escaped=[]
  await context.route('**/*',route=>{
    if(route.request().url()===origin) return route.fulfill({contentType:'text/html',body:'<!doctype html><link rel="icon" href="data:,"><title>Speech probe</title>'})
    escaped.push(route.request().url())
    return route.abort()
  })
  const page=await context.newPage()
  await page.goto(origin)
  const result=await page.evaluate(()=>{
    const standard=typeof window.SpeechRecognition==='function'
    const prefixed=typeof window.webkitSpeechRecognition==='function'
    const ctor=window.SpeechRecognition??window.webkitSpeechRecognition
    return {standard,prefixed,secureContext:isSecureContext,
      processLocally:!!ctor && 'processLocally' in ctor.prototype,
      available:typeof ctor?.available==='function',install:typeof ctor?.install==='function'}
  })
  t.diagnostic(JSON.stringify({chromium:browser.version(),...result}))
  if(result.available) {
    let availability
    try {
      availability=await page.evaluate(async options=>{
        const ctor=window.SpeechRecognition??window.webkitSpeechRecognition
        try {
          return await Promise.race([ctor.available(options),new Promise(resolve=>setTimeout(()=>resolve('timeout'),2500))])
        } catch (error) {return error.name}
      },locale)
    } catch (error) {
      if(!/Target crashed/u.test(error.message)) throw error
      availability='renderer-crash'
    }
    t.diagnostic('Offline zh-CN availability: '+availability)
  }
  assert.equal(result.secureContext,true)
  assert.deepEqual(escaped,[])
})
