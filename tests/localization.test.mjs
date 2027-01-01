import assert from 'node:assert/strict'
import {assignmentText} from '../packages/coordinator/src/commands.ts'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {desktopMenus, desktopText, isLanguage} from '../apps/desktop/src/language.mjs'
import {workbenchOrigin} from '../apps/desktop/src/workbench.mjs'

test('workbench language defaults to Chinese and honors a valid saved preference',async t=>{
  let value=null
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'localStorage')
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
    getItem(key) { return key==='threads-interface-language'?value:null },
    setItem(key,next) { assert.equal(key,'threads-interface-language');value=next }
  }})
  t.after(()=>{
    delete globalThis.threadsDesktop
    if (descriptor) Object.defineProperty(globalThis,'localStorage',descriptor)
    else delete globalThis.localStorage
  })
  const chinese=await import('../apps/web/src/localization.js?test=default')
  assert.equal(chinese.language,'zh-CN')
  assert.equal(chinese.translate('创建项目'),'创建项目')
  assert.equal(chinese.saveLanguage('en-US'),false)
  assert.equal(chinese.saveLanguage('zh-CN'),false)
  assert.equal(chinese.saveLanguage('en'),true)

  globalThis.threadsDesktop={language:'zh-CN'}
  const english=await import('../apps/web/src/localization.js?test=stored')
  assert.equal(english.language,'en')
  assert.equal(english.translate('创建项目'),'Create project')
  assert.equal(english.translate('成员 · 进度'),'Member · Progress')
  const raw='保存设置 {1} /sample/原稿'
  assert.equal(english.translate('任务 · {0}',raw), 'Task · '+raw)
  assert.equal(english.translate('未在资源内的文案'),'未在资源内的文案')
  assert.equal(english.translateApiError('请求已中断。'),'The request was interrupted.')
  assert.equal(english.translateApiError(raw),raw)
  assert.equal(english.translateApiError({},'fallback'),'fallback')
  assert.equal(english.translateSelectionReason('参考本项目通过核验的交付记录。沿用 CLI 本机默认配置。'),
    'Based on verified deliveries in this project. Uses the local CLI defaults.')
  assert.equal(english.translateSelectionReason(raw),raw)

  // Only the fixed wrapper in a known dispatch can change. The same words
  // can also occur inside the user's project, answer, or model identifier.
  const job={goal:raw,scope:'Keep \n交付  原文',deliverable:'<text>{0}',acceptance:'目标  X'}
  const sent=assignmentText(job)
  const label=english.assignmentLabel(sent,job)
  assert.ok(label.startsWith('Goal  '+raw+'\nBoundaries  '+job.scope+'\nDeliverable  <text>{0}\nReview  目标  X\nStay within scope.'))
  assert.equal(chinese.assignmentLabel(sent,job),sent)
  assert.equal(english.assignmentLabel(sent),sent)
  assert.equal(english.assignmentLabel(sent+' extra',job),sent+' extra')
  assert.equal(english.assignmentLabel(sent,{...job,scope:'different'}),sent)
  assert.equal(english.stepLabel({kind:'agent',text:'正在启动 Claude Code CLI'}),'Starting Claude Code CLI')
  assert.equal(english.stepLabel({kind:'agent',text:'正在恢复原会话'}),'Resuming the original session')
  assert.equal(english.stepLabel({kind:'commentary',text:'正在恢复原会话'}),'正在恢复原会话')
  assert.equal(english.stepLabel({kind:'agent',text:'复制'}),'复制')
  assert.equal(english.cliSessionLabel('MiniMax-M4 · 默认等级'),'MiniMax-M4 · Default effort')
  assert.equal(english.cliSessionLabel('默认模型 · 默认等级'),'Default model · Default effort')
  assert.equal(english.cliSessionLabel('复制 · high'),'复制 · high')
  assert.equal(chinese.cliSessionLabel('默认模型 · 默认等级'),'默认模型 · 默认等级')

  value='invalid'
  globalThis.threadsDesktop={language:'en'}
  const desktop=await import('../apps/web/src/localization.js?test=desktop')
  assert.equal(desktop.language,'en')
})

test('tagged static content and controls localize when the page initializes',async ()=>{
  globalThis.threadsDesktop={language:'en'}
  try {
    const {applyPageLanguage}=await import('../apps/web/src/localization.js?test=markup')
    const tagged={textContent:'搜索',getAttribute:()=> '搜索'}
    const control={getAttribute:()=> '项目列表',setAttribute(k,v) { this[k]=v }}
    const raw={textContent:'复制'}
    const doc={
      documentElement:{lang:'zh-CN'},
      querySelectorAll(marker) {
        if (marker==='[data-i18n]') return [tagged]
        if (marker==='[data-i18n-aria-label]') return [control]
        return []
      }
    }
    applyPageLanguage(doc)
    assert.equal(doc.documentElement.lang,'en')
    assert.equal(tagged.textContent,'Search')
    assert.equal(control['aria-label'],'Project list')
    assert.equal(raw.textContent,'复制')
  } finally { delete globalThis.threadsDesktop }
})

test('native menu uses supported locales and passes only a language choice to the renderer',()=>{
  const picked=[]
  const [edit,language]=desktopMenus('en',value=>picked.push(value))
  assert.equal(edit.label,'Edit')
  assert.equal(edit.submenu.find(item=>item.role==='copy').label,'Copy')
  assert.equal(language.label,'Interface language')
  assert.deepEqual(language.submenu.map(item=>item.checked),[false,true])
  language.submenu[0].click()
  assert.deepEqual(picked,['zh-CN'])
  const zh=desktopMenus('zh-CN',()=>{})
  assert.equal(zh[0].label,'编辑')
  assert.equal(zh[1].submenu[0].checked,true)
  assert.equal(isLanguage('en'),true)
  assert.equal(isLanguage('fr'),false)
  assert.equal(isLanguage('__proto__'),false)
})

test('native startup and login phrasing keep host addresses and literal commands',async ()=>{
  const origin='http://127.0.0.1:49999'
  const command='PORT=49999 ./Threads-linux-x64/threads-workbench'
  const message='在 WSL 的 Ubuntu 主目录解压同版本 Linux 包，在该目录运行以下命令。\n{0}\n\n保持终端打开。看到 {1} 后点击「重试」。'
  const instructions=desktopText('en',message,command,origin)
  assert.ok(instructions.includes(command))
  assert.ok(instructions.includes(origin))
  assert.match(instructions,/Select Retry/u)
  assert.equal(workbenchOrigin('49999','en'),origin)
  assert.throws(()=>workbenchOrigin('invalid','en'),/Invalid THREADS_DESKTOP_PORT/u)
  const packager=await readFile(new URL('../apps/desktop/build/package.mjs',import.meta.url),'utf8')
  assert.match(packager,/'language\.mjs'/u)
})
