// Record the actual workbench with isolated synthetic sessions. No real
// model, account, API service, repository or Desktop session is used.
// Node 24, Playwright/Chromium, ffmpeg and ffprobe are required.
// Usage: node scripts/record-demo.mjs [--en] [--check | output directory]
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {copyFile,mkdir,mkdtemp,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {promisify} from 'node:util'
import {memberEffort,memberModel,startDemo} from './demo/workbench.mjs'

const run=promisify(execFile)
const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const viewport={width:1440,height:900}
const args=process.argv.slice(2)
const english=args.includes('--en')
const checkOnly=args.includes('--check')
const paths=args.filter(arg=>arg!=='--en' && arg!=='--check')
assert.ok(paths.length<=(checkOnly?0:1) && !paths[0]?.startsWith('--'),
  'Usage: node scripts/record-demo.mjs [--en] [--check | output directory]')
const text=(zh,en)=>english?en:zh
const stem=text('threads-demo','threads-demo-en')
const label=text('离线演示 · 模拟成员和模型','Offline demo · Simulated members and models')
const output=paths.length?resolve(paths[0]):fileURLToPath(new URL('../docs/media/',import.meta.url))
const temporary=checkOnly?undefined:await mkdtemp(join(tmpdir(),'threads-demo-video-'))
const hold=ms=>delay(checkOnly?0:ms)
let browser,context,demo

const presentation=`
    #demo-context { display:grid; grid-template-columns:1fr auto 1fr; align-items:center; gap:24px;
      padding:0 24px; height:44px; color:#202447; background:#f4f4ff;
      border-bottom:1px solid #dadcf1; font:600 16px/1.4 Inter,"Droid Sans Fallback",sans-serif }
    #demo-context strong { grid-column:2; font-size:19px; letter-spacing:-.2px }
    #demo-context span, #modal[open]::after { white-space:nowrap;
      font:600 12px/1.4 Inter,"Droid Sans Fallback",sans-serif; color:#4d5181;
      padding:3px 8px; border:1px solid #dbdcf1; border-radius:5px; background:#fff }
    #demo-context span { justify-self:end }
    /* Keep the recording annotations readable above the app's modal backdrop. */
    body:has(#modal[open]) #demo-context > * { visibility:hidden }
    /* The dialog's opening transform briefly makes it the containing block
       for fixed children. Wait until it clears before showing captions. */
    @keyframes demo-caption { from { visibility:hidden } to { visibility:visible } }
    #modal[open]::before, #modal[open]::after {
      position:fixed; pointer-events:none; animation:demo-caption 170ms step-end backwards
    }
    #modal[open]::before { content:attr(data-demo-title); top:8px; left:50%; transform:translateX(-50%);
      font:700 19px/1.4 Inter,"Droid Sans Fallback",sans-serif; color:#202447 }
    #modal[open]::after { content:attr(data-demo-label); top:9px; right:24px }
    #app { height:calc(100dvh - 44px) }
    #demo-cursor { position:fixed; width:17px; height:17px; z-index:10000; border:3px solid #6669ff;
      transform:translate(-50%,-50%); border-radius:50%; pointer-events:none; opacity:0;
      background:#eeedfc76; box-shadow:0 0 0 4px #a3a4ff35 }
`

async function addPresentation(page) {
  await page.addStyleTag({url:'/demo-presentation.css'})
  await page.evaluate(disclosure=>{
    const banner=document.createElement('div')
    banner.id='demo-context'
    const title=document.createElement('strong')
    const label=document.createElement('span')
    label.textContent=disclosure
    document.querySelector('#modal').dataset.demoLabel=label.textContent
    banner.append(title,label)
    document.body.prepend(banner)
    const cursor=document.createElement('div')
    cursor.id='demo-cursor'
    document.body.append(cursor)
    addEventListener('pointermove',event=>{
      cursor.style.left=event.clientX+'px'
      cursor.style.top=event.clientY+'px'
      cursor.style.opacity='1'
    })
  },label)
}

async function chapter(page,title) {
  await page.locator('#demo-context strong').evaluate((element,text)=>{
    element.textContent=text
    document.querySelector('#modal').dataset.demoTitle=text
  },title)
}

async function pointAndClick(page,locator) {
  await locator.scrollIntoViewIfNeeded()
  const box=await locator.boundingBox()
  assert.ok(box,'Expected a visible workbench control')
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2,{steps:8})
  await hold(130)
  await locator.click()
}

async function typeTurn(page,locator,text) {
  await pointAndClick(page,locator)
  if(checkOnly) await locator.fill(text)
  else for(const char of text) {
    await page.keyboard.insertText(char)
    await delay(english?8:13)
  }
  await hold(420)
  assert.equal(await locator.inputValue(),text)
  await locator.press('Enter')
}

try {
  demo=await startDemo(english)
  const {goal,followUp,started,received,memberQuestion,memberAnswer,summaryRequest,summaryTitle,jobs,results,done}=demo.scene
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  context=await browser.newContext({
    viewport,deviceScaleFactor:1,locale:text('zh-CN','en-US'),serviceWorkers:'block',timezoneId:'UTC',colorScheme:'light',
    ...(temporary?{recordVideo:{dir:temporary,size:viewport}}:{}),
  })
  const errors=[]
  await context.route('**/*',route=>{
    const url=new URL(route.request().url())
    if(url.origin!==demo.origin) {
      errors.push('Unexpected cross-origin request')
      return route.abort()
    }
    if(url.pathname==='/demo-presentation.css') return route.fulfill({contentType:'text/css',body:presentation})
    return route.continue()
  })
  // Select the real app preference before recording the story. The new
  // page uses the same isolated browser profile, including the saved choice.
  if(english) {
    const settings=await context.newPage()
    settings.setDefaultTimeout(8000)
    settings.on('pageerror',error=>errors.push(error.message))
    await settings.goto(demo.origin)
    await settings.getByRole('button',{name:'设置',exact:true}).click()
    await settings.getByRole('button',{name:'English',exact:true}).click()
    await settings.getByRole('button',{name:'Settings',exact:true}).waitFor()
    assert.equal(await settings.locator('html').getAttribute('lang'),'en')
    await settings.close()
  }
  const videoStart=performance.now()
  const page=await context.newPage()
  const video=page.video()
  page.setDefaultTimeout(8000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.goto(demo.origin)
  assert.equal(await page.locator('html').getAttribute('lang'),text('zh-CN','en'))
  await addPresentation(page)
  const main=page.locator('#write textarea')
  const member=page.locator('#workers .child-write textarea')
  await main.waitFor()
  // Include the member's model dialog and activity while checking the English scene.
  const untranslated=english?await page.evaluateHandle(()=>{
    const unexpected=new Set()
    setInterval(()=>{
      for(const line of document.body.innerText.split('\n')) {
        if(/\p{Script=Han}/u.test(line)) unexpected.add(line.slice(0,160))
      }
    },120)
    return unexpected
  }):null
  await chapter(page,text('为什么深色模式一刷新就重置？','Why does dark mode reset on reload?'))
  // Widen the member pane enough for its reply and model choice.
  for(const side of ['left','right']) {
    await page.locator('.splitter[data-side="'+side+'"]').press('Shift+ArrowLeft')
  }
  const trim=english?(performance.now()-videoStart)/1000+0.15:0.55
  await hold(1750)
  await typeTurn(page,main,goal)

  const parallel=await demo.until(project=>project.coordination.orders.filter(order=>order.status==='running').length===2,'both members running')
  const cause=parallel.coordination.orders.find(order=>order.key==='cause')
  const mainTimeline=page.locator('#timeline')
  const memberTimeline=page.locator('#workers .timeline')
  const memberRow=page.locator('#workers .thread-row[data-id="'+cause.threadId+'"]')
  await mainTimeline.getByText(started,{exact:true}).waitFor()
  await chapter(page,text('一位想原因，一位列用例','One member considers the cause. The other plans checks.'))
  for(const job of jobs) await page.locator('#workers .thread-row').filter({hasText:job.title}).waitFor()
  await hold(2600)

  await chapter(page,text('两位成员在忙，主对话还能继续问','Keep chatting while both members are working'))
  await typeTurn(page,main,followUp)
  await mainTimeline.getByText(received,{exact:true}).waitFor()
  await demo.until(project=>project.coordination.orders.filter(order=>order.status==='running').length===2,
    'main chat replied while both members ran')
  assert.equal(demo.dispatches.length,2)
  await hold(2350)
  demo.release()
  await demo.until(project=>results.every(result=>project.messages.some(message=>message.kind==='reply' && message.text===result)),
    'both members replied')
  await mainTimeline.getByText(done,{exact:true}).first().waitFor()

  await chapter(page,text('打开子会话，看完整答复','Open a member conversation to read the full reply'))
  await pointAndClick(page,memberRow)
  await member.waitFor()
  await memberTimeline.getByText(results[0],{exact:true}).scrollIntoViewIfNeeded()
  await hold(2750)

  await chapter(page,text('把这个子会话切到 MiniMax-M4','Switch this member to MiniMax-M4'))
  const modelChoice=page.locator('#workers .cli-choice')
  await pointAndClick(page,modelChoice)
  const modelSettings=page.getByRole('dialog',{name:'Claude Code CLI'})
  const model=modelSettings.locator('select[name=model]')
  await model.hover()
  await hold(550)
  await model.selectOption(memberModel)
  assert.equal(await model.inputValue(),memberModel)
  await modelSettings.locator('select[name=effort]').selectOption(memberEffort)
  await hold(1800)
  await pointAndClick(page,modelSettings.getByRole('button',{name:text('保存','Save'),exact:true}))
  await modelSettings.waitFor({state:'hidden'})
  await modelChoice.filter({hasText:'MiniMax-M4'}).waitFor()

  await chapter(page,text('在同一个子会话里追问同步细节','Ask a follow-up in the same member conversation'))
  await typeTurn(page,member,memberQuestion)
  await demo.until(project=>project.messages.some(message=>message.threadId===cause.threadId && message.text===memberAnswer),
    'follow-up reply in the original member conversation')
  await memberTimeline.getByText(memberAnswer,{exact:true}).waitFor()
  await hold(2700)
  await pointAndClick(page,page.locator('#workers [data-action=list]'))
  await memberRow.waitFor()

  await chapter(page,text('回到主对话，汇总思路和用例','Return to the main chat for the fix and the checks'))
  await typeTurn(page,main,summaryRequest)
  await mainTimeline.getByText(summaryTitle,{exact:true}).waitFor()
  await demo.until(project=>project.coordination.turns.some(turn=>turn.output===demo.finalAnswer),'main chat summary')
  assert.equal(demo.dispatches.length,3)
  await page.locator('#demo-cursor').evaluate(element=>{element.hidden=true})
  await hold(650)
  if(temporary) await page.screenshot({path:join(temporary,stem+'-cover.png')})
  await hold(5400)
  if(untranslated) assert.deepEqual(await untranslated.evaluate(lines=>[...lines]),[])
  assert.deepEqual(errors,[])
  await context.close()
  context=undefined
  if(checkOnly) console.log('Offline demo interaction check passed ('+text('zh-CN','en')+').')
  else {
    const input=await video.path()
    const mp4=join(temporary,stem+'.mp4')
    const gif=join(temporary,stem+'.gif')
    // Trim the initial page paint before the scene label appears. Preserve
    // the UI's native aspect ratio and frame the video without an audio track.
    const {stdout:rawDuration}=await run('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',input])
    // Slow recording hosts can add extra waiting time between interactions.
    const pace=Math.min(1,42/(Number(rawDuration)-trim))
    assert.ok(pace>=0.7,'The recording host was too slow to keep the UI readable.')
    await run('ffmpeg',['-hide_banner','-loglevel','error','-ss',String(trim),'-i',input,'-vf','setpts='+pace+'*PTS',
      '-an','-c:v','libx264','-preset','fast','-crf','19','-pix_fmt','yuv420p','-movflags','+faststart',mp4])
    let gifBytes=0
    const gifBudget=4*1024*1024
    for(const [width,fps,colors] of [[1200,7,128],[1200,6,112],[1088,6,112],[1088,5,112]]) {
      // Use the unmodified final screenshot as the poster frame for clients
      // that only render the first frame of a GIF.
      const frames=`[0:v]fps=${fps},scale=${width}:-2:flags=lanczos[cover];`+
        `[1:v]fps=${fps},scale=${width}:-2:flags=lanczos[demo];`+
        `[cover][demo]concat=n=2:v=1:a=0,mpdecimate=max=${fps-1}`
      const palette=`[s0]palettegen=max_colors=${colors}:stats_mode=diff[p]`
      const mix='[s1][p]paletteuse=dither=none:diff_mode=rectangle'
      await run('ffmpeg',['-hide_banner','-loglevel','error','-y','-loop','1','-t','1.6','-i',join(temporary,stem+'-cover.png'),
        '-i',mp4,'-filter_complex_threads','1',
        '-filter_complex',frames+',split[s0][s1];'+palette+';'+mix,
        '-fps_mode','vfr','-an','-loop','0','-final_delay','90',gif])
      gifBytes=(await stat(gif)).size
      if(gifBytes<=gifBudget) break
    }
    assert.ok(gifBytes<=gifBudget,'GIF exceeded its size budget: '+gifBytes+' bytes')
    const {stdout}=await run('ffprobe',['-v','error','-show_entries','format=duration:stream=codec_type,width,height',
      '-of','json',mp4])
    const videoInfo=JSON.parse(stdout)
    const duration=Number(videoInfo.format.duration)
    assert.ok(duration>=25 && duration<=45,'Demo duration was '+duration+' seconds')
    assert.deepEqual(videoInfo.streams.map(stream=>stream.codec_type),['video'])
    await mkdir(output,{recursive:true})
    for(const name of [stem+'-cover.png',stem+'.gif',stem+'.mp4']) {
      await copyFile(join(temporary,name),join(output,name))
    }
    console.log('Silent '+duration.toFixed(1)+'s demo, GIF '+(gifBytes/1024/1024).toFixed(2)+' MiB. Files saved to '+output)
  }
} finally {
  await context?.close()
  await browser?.close()
  await demo?.close()
  if(temporary) await rm(temporary,{recursive:true,force:true})
}
