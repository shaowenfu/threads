// Record the actual workbench with isolated synthetic sessions. No real
// model, account, API service, repository or Desktop session is used.
// Node 24, Playwright/Chromium, ffmpeg and ffprobe are required.
// Usage: node scripts/record-demo.mjs [output directory]
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {copyFile,mkdir,mkdtemp,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {promisify} from 'node:util'
import {finalAnswer,followUp,goal,memberAnswer,memberEffort,memberModel,memberQuestion,received,started,startDemo,summaryRequest,summaryTitle} from './demo/workbench.mjs'

const run=promisify(execFile)
const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const viewport={width:1440,height:900}
const output=process.argv[2]?resolve(process.argv[2]):fileURLToPath(new URL('../docs/media/',import.meta.url))
const temporary=await mkdtemp(join(tmpdir(),'threads-demo-video-'))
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
    #modal[open]::before, #modal[open]::after { position:fixed; pointer-events:none }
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
  await page.evaluate(()=>{
    const banner=document.createElement('div')
    banner.id='demo-context'
    const title=document.createElement('strong')
    const label=document.createElement('span')
    label.textContent='离线演示 · 模拟成员和模型'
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
  })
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
  await delay(130)
  await locator.click()
}

async function typeTurn(page,locator,text) {
  await pointAndClick(page,locator)
  for(const char of text) {
    await page.keyboard.insertText(char)
    await delay(13)
  }
  await delay(420)
  assert.equal(await locator.inputValue(),text)
  await locator.press('Enter')
}

async function openBrief(page) {
  await pointAndClick(page,page.locator('#brief-button'))
  const brief=page.getByRole('dialog',{name:'项目简报'})
  await brief.waitFor()
  assert.match(await brief.evaluate(dialog=>getComputedStyle(dialog,'::after').content),/离线演示 · 模拟成员和模型/u)
  return brief
}

async function acceptOrder(page,order,proof) {
  const brief=await openBrief(page)
  const card=brief.locator('.lead-task[data-order="'+order.id+'"]')
  await pointAndClick(page,card.getByRole('button',{name:'核验交付',exact:true}))
  const review=page.getByRole('dialog',{name:'核验交付'})
  await pointAndClick(page,review.locator('summary').filter({hasText:'成员回报摘要'}))
  const evidence=review.locator('details[open] .lead-original').last()
  await evidence.waitFor()
  assert.match(await evidence.innerText(),order.key==='rules'?/请求键/u:/并发/u)
  await delay(900)
  await review.locator('[name=verdict]').selectOption('accept')
  await review.locator('[name=text]').fill(proof)
  await delay(850)
  await pointAndClick(page,review.getByRole('button',{name:'记录结论',exact:true}))
  await review.waitFor({state:'hidden'})
}

try {
  demo=await startDemo()
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  context=await browser.newContext({
    viewport,deviceScaleFactor:1,locale:'zh-CN',timezoneId:'UTC',colorScheme:'light',
    recordVideo:{dir:temporary,size:viewport},
  })
  const errors=[]
  await context.route('**/*',route=>{
    const url=new URL(route.request().url())
    if(url.origin!==demo.origin) return route.abort()
    if(url.pathname==='/demo-presentation.css') return route.fulfill({contentType:'text/css',body:presentation})
    return route.continue()
  })
  const page=await context.newPage()
  const video=page.video()
  page.setDefaultTimeout(8000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.goto(demo.origin)
  await addPresentation(page)

  const main=page.getByRole('textbox',{name:'Coordinator 消息'})
  const member=page.getByRole('textbox',{name:'子会话消息'})
  await main.waitFor()
  await chapter(page,'创建 Issue 超时了，重试会重复建单吗？')
  // Use the same keyboard resizing controls as a reader. Leave enough room
  // for the member's model selection and answer alongside the main chat.
  for(const side of ['left','right']) {
    await page.locator('.splitter[data-side="'+side+'"]').press('Shift+ArrowLeft')
  }
  await delay(950)
  await typeTurn(page,main,goal)

  const parallel=await demo.until(project=>project.coordination.orders.filter(order=>order.status==='running').length===2,'both members running')
  const left=parallel.coordination.orders.find(order=>order.key==='rules')
  await page.getByText(started,{exact:true}).waitFor()
  await chapter(page,'一位评审 API 规则，一位设计回归用例')
  await page.locator('#workers .thread-row').filter({hasText:'评审幂等规则'}).waitFor()
  await page.locator('#workers .thread-row').filter({hasText:'设计回归用例'}).waitFor()
  await delay(950)
  await chapter(page,'项目简报里，两项评审同时进行')
  const brief=await openBrief(page)
  const orders=brief.locator('#brief-orders .lead-task')
  await orders.filter({hasText:'评审幂等规则'}).waitFor()
  await orders.filter({hasText:'设计回归用例'}).waitFor()
  await delay(1450)
  await page.keyboard.press('Escape')
  await brief.waitFor({state:'hidden'})
  await chapter(page,'成员忙着评审，主对话继续补充要求')
  await typeTurn(page,main,followUp)
  await page.getByText(received,{exact:true}).waitFor()
  await delay(950)

  await chapter(page,'只为这位成员切换下一轮模型')
  await pointAndClick(page,page.locator('#workers .thread-row[data-id="'+left.threadId+'"]'))
  await member.waitFor()
  await pointAndClick(page,page.locator('#workers .cli-choice'))
  const modelSettings=page.getByRole('dialog',{name:'Claude Code CLI'})
  const model=modelSettings.locator('select[name=model]')
  await model.hover()
  await delay(450)
  await model.selectOption(memberModel)
  assert.equal(await model.inputValue(),memberModel)
  await modelSettings.locator('select[name=effort]').selectOption(memberEffort)
  await delay(1350)
  await pointAndClick(page,modelSettings.getByRole('button',{name:'保存',exact:true}))
  await modelSettings.waitFor({state:'hidden'})
  await page.locator('#workers .cli-choice').getByText(/下轮.*MiniMax-M4/u).waitFor()

  await chapter(page,'直接追问成员，保留原会话')
  await typeTurn(page,member,memberQuestion)
  await demo.until(project=>project.messages.some(message=>message.source==='member-chat' &&
    message.text===memberQuestion && message.delivery==='scheduled'),'member chat queued')
  await delay(950)
  demo.release()
  const delivered=await demo.until(project=>project.coordination.orders.every(order=>order.status==='review') &&
    project.messages.some(message=>message.source==='member-chat' && message.kind==='reply'),'parallel deliveries and member reply')
  await page.getByText(memberAnswer,{exact:true}).waitFor()
  await delay(1500)
  await chapter(page,'逐项核对建议，记录验收结论')
  await acceptOrder(page,delivered.coordination.orders.find(order=>order.key==='rules'),'已核对去重范围、重试返回值和标题冲突建议。')
  await acceptOrder(page,delivered.coordination.orders.find(order=>order.key==='cases'),'用例覆盖超时和并发，明确了 ID 与新增记录数两项断言。')
  await demo.until(project=>project.coordination.orders.every(order=>order.status==='accepted'),'both deliveries accepted')

  await chapter(page,'如何避免重复建单？两份评审，一张回归清单')
  await typeTurn(page,main,summaryRequest)
  await page.getByText(summaryTitle,{exact:true}).waitFor()
  await demo.until(project=>project.coordination.turns.some(turn=>turn.output===finalAnswer),'Coordinator summary')
  assert.equal(demo.dispatches.length,3)
  assert.deepEqual(errors,[])
  await page.locator('#demo-cursor').evaluate(element=>{element.hidden=true})
  await delay(650)
  await page.screenshot({path:join(temporary,'threads-demo-cover.png')})
  await delay(4600)
  await context.close()
  context=undefined
  const input=await video.path()
  const mp4=join(temporary,'threads-demo.mp4')
  const gif=join(temporary,'threads-demo.gif')
  // Trim the initial page paint before the scene label appears. Preserve
  // the UI's native aspect ratio and frame the video without an audio track.
  const {stdout:rawDuration}=await run('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',input])
  // Slow recording hosts can add extra waiting time between interactions.
  const pace=Math.min(1,42/(Number(rawDuration)-0.55))
  assert.ok(pace>=0.7,'The recording host was too slow to keep the UI readable.')
  await run('ffmpeg',['-hide_banner','-loglevel','error','-ss','0.55','-i',input,'-vf','setpts='+pace+'*PTS',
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
    await run('ffmpeg',['-hide_banner','-loglevel','error','-y','-loop','1','-t','1.6','-i',join(temporary,'threads-demo-cover.png'),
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
  for(const name of ['threads-demo-cover.png','threads-demo.gif','threads-demo.mp4']) {
    await copyFile(join(temporary,name),join(output,name))
  }
  console.log('Silent '+duration.toFixed(1)+'s demo, GIF '+(gifBytes/1024/1024).toFixed(2)+' MiB. Files saved to '+output)
} finally {
  await context?.close()
  await browser?.close()
  await demo?.close()
  await rm(temporary,{recursive:true,force:true})
}
