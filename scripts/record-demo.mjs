// Record the actual workbench with isolated synthetic sessions. No real
// model, account, API service, repository or Desktop session is used.
// Node 24, Playwright/Chromium, ffmpeg and ffprobe are required.
// Usage: node scripts/record-demo.mjs [--en] [output directory]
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
const paths=args.filter(arg=>arg!=='--en')
assert.ok(paths.length<=1 && !paths[0]?.startsWith('--'),'Usage: node scripts/record-demo.mjs [--en] [output directory]')
const text=(zh,en)=>english?en:zh
const stem=text('threads-demo','threads-demo-en')
const label=text('离线演示 · 模拟成员和模型','Offline demo · Simulated members and models')
const output=paths.length?resolve(paths[0]):fileURLToPath(new URL('../docs/media/',import.meta.url))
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
  await delay(130)
  await locator.click()
}

async function typeTurn(page,locator,text) {
  await pointAndClick(page,locator)
  for(const char of text) {
    await page.keyboard.insertText(char)
    await delay(english?8:13)
  }
  await delay(420)
  assert.equal(await locator.inputValue(),text)
  await locator.press('Enter')
}

async function openBrief(page) {
  await pointAndClick(page,page.locator('#brief-button'))
  const brief=page.getByRole('dialog',{name:text('项目简报','Project brief')})
  await brief.waitFor()
  assert.ok((await brief.evaluate(dialog=>getComputedStyle(dialog,'::after').content)).includes(label))
  return brief
}

async function acceptOrder(page,order,proof) {
  const brief=await openBrief(page)
  const card=brief.locator('.lead-task[data-order="'+order.id+'"]')
  await pointAndClick(page,card.getByRole('button',{name:text('核验交付','Verify delivery'),exact:true}))
  const review=page.getByRole('dialog',{name:text('核验交付','Verify delivery')})
  await pointAndClick(page,review.locator('summary').filter({hasText:text('成员回报摘要','Member report summary')}))
  const evidence=review.locator('details[open] .lead-original').last()
  await evidence.waitFor()
  assert.ok((await evidence.innerText()).includes(order.key==='rules'?text('请求键','idempotency key'):text('并发','concurrent requests')))
  await delay(900)
  await review.locator('[name=verdict]').selectOption('accept')
  await review.locator('[name=text]').fill(proof)
  await delay(850)
  await pointAndClick(page,review.getByRole('button',{name:text('记录结论','Record decision'),exact:true}))
  await review.waitFor({state:'hidden'})
}

try {
  demo=await startDemo(english)
  const {goal,followUp,started,received,memberQuestion,memberAnswer,summaryRequest,summaryTitle,jobs}=demo.scene
  browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
  context=await browser.newContext({
    viewport,deviceScaleFactor:1,locale:text('zh-CN','en-US'),serviceWorkers:'block',timezoneId:'UTC',colorScheme:'light',
    recordVideo:{dir:temporary,size:viewport},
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
  const main=page.getByRole('textbox',{name:text('Coordinator 消息','Coordinator messages')})
  const member=page.getByRole('textbox',{name:text('子会话消息','Member messages')})
  await main.waitFor()
  if(english) assert.equal(await page.locator('.welcome-language').innerText(),'English / Chinese')
  // Check the recorded workbench throughout the English story, including
  // the two transient approval dialogs and model activity labels.
  const untranslated=english?await page.evaluateHandle(()=>{
    const unexpected=new Set()
    setInterval(()=>{
      for(const line of document.body.innerText.split('\n')) {
        if(/\p{Script=Han}/u.test(line)) unexpected.add(line.slice(0,160))
      }
    },120)
    return unexpected
  }):null
  await chapter(page,text('创建 Issue 超时了，重试会重复建单吗？','A request timed out. Will retrying create two issues?'))
  // Use the same keyboard resizing controls as a reader. Leave enough room
  // for the member's model selection and answer alongside the main chat.
  for(const side of ['left','right']) {
    await page.locator('.splitter[data-side="'+side+'"]').press('Shift+ArrowLeft')
  }
  const trim=english?(performance.now()-videoStart)/1000+0.15:0.55
  await delay(950)
  await typeTurn(page,main,goal)

  const parallel=await demo.until(project=>project.coordination.orders.filter(order=>order.status==='running').length===2,'both members running')
  const left=parallel.coordination.orders.find(order=>order.key==='rules')
  await page.getByText(started,{exact:true}).waitFor()
  await chapter(page,text('一位评审 API 规则，一位设计回归用例','Two reviewers tackle the API and the test plan in parallel'))
  await page.locator('#workers .thread-row').filter({hasText:jobs[0].title}).waitFor()
  await page.locator('#workers .thread-row').filter({hasText:jobs[1].title}).waitFor()
  await delay(950)
  await chapter(page,text('项目简报里，两项评审同时进行','Track both reviews in the project brief'))
  const brief=await openBrief(page)
  const orders=brief.locator('#brief-orders .lead-task')
  await orders.filter({hasText:jobs[0].title}).waitFor()
  await orders.filter({hasText:jobs[1].title}).waitFor()
  await delay(1450)
  await page.keyboard.press('Escape')
  await brief.waitFor({state:'hidden'})
  await chapter(page,text('成员忙着评审，主对话继续补充要求','Add a concurrency check while both reviews run'))
  await typeTurn(page,main,followUp)
  await page.getByText(received,{exact:true}).waitFor()
  assert.equal(demo.dispatches.length,2)
  await delay(950)

  await chapter(page,text('只为这位成员切换下一轮模型','Switch one member to MiniMax-M4 for the next turn'))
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
  await pointAndClick(page,modelSettings.getByRole('button',{name:text('保存','Save'),exact:true}))
  await modelSettings.waitFor({state:'hidden'})
  await page.locator('#workers .cli-choice').getByText(english?/Next turn.*MiniMax-M4/u:/下轮.*MiniMax-M4/u).waitFor()

  await chapter(page,text('直接追问成员，保留原会话','Ask the same reviewer about a changed title'))
  await typeTurn(page,member,memberQuestion)
  await demo.until(project=>project.messages.some(message=>message.threadId===left.threadId && message.source==='member-chat' &&
    message.text===memberQuestion && message.delivery==='scheduled'),'member chat queued')
  await delay(950)
  demo.release()
  const delivered=await demo.until(project=>project.coordination.orders.every(order=>order.status==='review') &&
    project.messages.some(message=>message.source==='member-chat' && message.kind==='reply'),'parallel deliveries and member reply')
  await page.getByText(memberAnswer,{exact:true}).waitFor()
  assert.ok(delivered.messages.some(message=>message.threadId===left.threadId && message.text===memberAnswer))
  await delay(1500)
  await chapter(page,text('逐项核对建议，记录验收结论','Check each report and record a decision'))
  await acceptOrder(page,delivered.coordination.orders.find(order=>order.key==='rules'),text('已核对去重范围、重试返回值和标题冲突建议。','Checked key scope, retry behavior and the 409 response for a different title.'))
  await acceptOrder(page,delivered.coordination.orders.find(order=>order.key==='cases'),text('用例覆盖超时和并发，明确了 ID 与新增记录数两项断言。','Both cases cover response IDs. The concurrency check also counts new rows.'))
  await demo.until(project=>project.coordination.orders.every(order=>order.status==='accepted'),'both deliveries accepted')

  await chapter(page,text('如何避免重复建单？两份评审，一张回归清单','Prevent duplicate issues with one regression checklist'))
  await typeTurn(page,main,summaryRequest)
  await page.getByText(summaryTitle,{exact:true}).waitFor()
  await demo.until(project=>project.coordination.turns.some(turn=>turn.output===demo.finalAnswer),'Coordinator summary')
  assert.equal(demo.dispatches.length,3)
  await page.locator('#demo-cursor').evaluate(element=>{element.hidden=true})
  await delay(650)
  await page.screenshot({path:join(temporary,stem+'-cover.png')})
  await delay(4600)
  if(untranslated) assert.deepEqual(await untranslated.evaluate(lines=>[...lines]),[])
  assert.deepEqual(errors,[])
  await context.close()
  context=undefined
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
} finally {
  await context?.close()
  await browser?.close()
  await demo?.close()
  await rm(temporary,{recursive:true,force:true})
}
