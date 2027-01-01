// Offline Chromium check. All workbench pages, styles and modules come from
// the local fixture and source files, with no live accounts or API service.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const {chromium}=await import(process.env.THREADS_UI_PLAYWRIGHT_MODULE||'playwright')
const browser=await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
const origin='http://localhost:43164'
const base=new URL('../apps/web/src/',import.meta.url)
const assets={
  '/style.css':'text/css',
  '/worker-resources.css':'text/css',
  '/worker-resources.js':'text/javascript',
  '/localization.js':'text/javascript',
  '/locale-en.js':'text/javascript',
}
const pageHtml=`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/worker-resources.css">
<style>body { padding:8px; overflow:auto } .brief { width:min(100%,744px); margin:auto }</style>
<main class="brief"><details open><summary>项目简报</summary><details open>
  <summary>Agent 能力与额度</summary><div id="worker-panel"></div>
</details></details></main>
<script type="module">
  import {renderResources} from '/worker-resources.js'
  const container=document.querySelector('#worker-panel')
  window.renderSnapshot=snapshot=>renderResources(container,snapshot)
  window.renderSnapshot()
</script></html>`

const start=1_800_000_000_000
const longModel='fixture-project-a/'+'f'.repeat(75)
const snapshots={
  current:{
    asOf:start,
    agents:{
      'codex-cli':{
        agent:'codex-cli',availability:'available',modelSource:'app-server',catalogComplete:false,
        models:[{id:'fixture-catalog-model',kind:'listed',isDefault:true,efforts:['medium','high']},
          {id:longModel,kind:'listed',efforts:['low']}],
        quota:{status:'known',scope:'account',asOf:start,windows:[
          {scope:'primary',usedPercent:41.2,windowDurationMins:300,resetsAt:1_800_007_200},
          {scope:'secondary',usedPercent:75,windowDurationMins:10080},
        ]},
        observed:[
          {model:'internal-check-fixture',runs:8,answered:6,failed:2,verified:4},
          {model:null,runs:5,answered:3,failed:2,verified:1},
        ],
      },
      'claude-cli':{
        agent:'claude-cli',availability:'unknown',modelSource:'adapter',
        models:[{id:'default',kind:'alias',efforts:['default']},{id:'sonnet',kind:'alias',efforts:['low','medium','high']},
          {id:'MiniMax-M4',kind:'preset',efforts:['low','medium','high']}],
        efforts:['default','low','medium','high'],quota:{status:'unknown'},observed:[],
      },
      'agy-cli':{
        agent:'agy-cli',availability:'unknown',modelSource:'unknown',models:[],customModel:true,
        efforts:['none','medium','high'],quota:{status:'unknown'},observed:[],
      },
    },
  },
  next:{
    asOf:start,
    agents:{
      'codex-cli':{agent:'codex-cli',availability:'unavailable',modelSource:'unknown',quota:{status:'unknown'}},
      'agy-cli':{agent:'agy-cli',availability:'unknown'},
    },
  },
}
const rogue='<img src="https://guard.invalid/should-not-load" onerror="window.injected=true">'
const poisoned={agents:{
  'codex-cli':{agent:'codex-cli',availability:rogue,modelSource:'app-server',
    models:[{id:rogue,kind:'listed',efforts:[rogue]},{id:'fixture-safe',kind:'listed',efforts:['low',rogue]}],
    quota:{status:'known',scope:'account',windows:[
      {scope:'primary',usedPercent:0,resetsAt:Infinity},{scope:rogue,usedPercent:60},{scope:'secondary',usedPercent:'95'},
    ]},
    observed:[{model:rogue,answered:'unsafe',failed:2}],
  },
  'not-a-cli':{agent:rogue,availability:'available'},
}}

try {
  const context=await browser.newContext({viewport:{width:1280,height:800},timezoneId:'UTC',locale:'zh-CN'})
  const page=await context.newPage()
  const errors=[],unexpected=[]
  page.on('pageerror',error=>errors.push(error.message))
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if (url.origin===origin && url.pathname==='/') {
      return route.fulfill({contentType:'text/html; charset=utf-8',body:pageHtml})
    }
    if (url.origin===origin && Object.hasOwn(assets,url.pathname)) {
      return route.fulfill({contentType:assets[url.pathname],body:await readFile(new URL(url.pathname.slice(1),base))})
    }
    unexpected.push(url.href)
    return route.abort()
  })
  await page.goto(origin)
  const panel=page.locator('#worker-panel')
  await panel.getByText('暂无可显示的 Agent 能力。').waitFor()
  const render=snapshot=>page.evaluate(value=>window.renderSnapshot(value),snapshot)
  const codex=panel.getByRole('region',{name:'Codex 能力与额度',exact:true})
  const claude=panel.getByRole('region',{name:'Claude Code 能力与额度',exact:true})
  const agy=panel.getByRole('region',{name:'Antigravity 能力与额度',exact:true})
  await render(snapshots.current)
  await codex.getByText('账号级额度',{exact:true}).waitFor()
  assert.equal(await codex.getByText('主窗口 · 5 小时',{exact:true}).count(),1)
  assert.equal(await codex.getByText('次窗口 · 7 天',{exact:true}).count(),1)
  assert.equal(await codex.getByText('已用 41.2%，剩余 58.8%',{exact:true}).count(),1)
  assert.equal(await codex.locator('time').getAttribute('datetime'),new Date(1_800_007_200_000).toISOString())
  assert.equal(await codex.getByText('重置时间未知',{exact:true}).count(),1)
  assert.deepEqual(await codex.locator('dl dd').allTextContents(),['9','4','5'])
  assert.deepEqual(await codex.locator('dl dt').allTextContents(),['已完成','失败或中断','已验证'])
  assert.equal(await panel.getByText('internal-check-fixture').count(),0)
  await claude.getByText('适配器预设 · 2 项',{exact:true}).click()
  await claude.getByText('MiniMax-M4',{exact:true}).waitFor()
  assert.equal(await claude.getByText('本机模型目录',{exact:true}).count(),0)
  await agy.getByText('模型目录未知。',{exact:true}).waitFor()
  assert.equal(await claude.getByText(/可在成员设置中明确选择使用本机用户设置/).count(),1)
  assert.equal(await agy.getByText(/沿用本机 CLI 配置/).count(),1)
  assert.equal(await agy.getByText('额度未知。',{exact:true}).count(),1)

  const modelSummary=codex.locator('summary')
  await modelSummary.focus()
  await modelSummary.press('Enter')
  await codex.getByText('fixture-catalog-model',{exact:true}).waitFor()
  assert.equal(await codex.getByText('型号调用权限以客户端回执为准。',{exact:true}).count(),1)
  await page.evaluate(()=>{window.previousSummary=document.activeElement})
  await render({...snapshots.current,asOf:start+2000})
  assert.equal(await modelSummary.evaluate(node=>node===document.activeElement && node===window.previousSummary),true)
  assert.equal(await codex.locator('details').evaluate(details=>details.open),true)

  for(const width of [320,420,620,1280]) {
    await page.setViewportSize({width,height:800})
    const layout=await panel.evaluate(container=>{
      const cards=[...container.querySelectorAll('.worker-resource')]
      return {
        pageFits:document.documentElement.scrollWidth<=innerWidth,
        cardsFit:cards.every(card=>card.scrollWidth<=card.clientWidth),
        columns:new Set(cards.map(card=>card.getBoundingClientRect().left)).size,
      }
    })
    assert.equal(layout.pageFits,true,width+'px page width')
    assert.equal(layout.cardsFit,true,width+'px card width')
    if (width===320) assert.equal(layout.columns,1)
    if (width===1280) assert.ok(layout.columns>=2)
  }

  await page.evaluate(()=>window.renderSnapshot(undefined))
  await panel.getByText('暂无可显示的 Agent 能力。').waitFor()
  assert.equal(await panel.getByText('fixture-catalog-model',{exact:true}).count(),0)
  await render(snapshots.next)
  await codex.getByText('暂不可用',{exact:true}).waitFor()
  await agy.getByText('状态未知',{exact:true}).waitFor()
  assert.equal(await codex.getByText('额度未知。',{exact:true}).count(),1)
  assert.equal(await claude.count(),0)
  assert.equal(await panel.getByText(longModel,{exact:true}).count(),0)
  assert.equal(await panel.getByText('9',{exact:true}).count(),0)
  assert.equal(await codex.getByText('暂无可显示的回执。',{exact:true}).count(),1)

  await render(poisoned)
  await codex.getByText('状态未知',{exact:true}).waitFor()
  await codex.locator('summary').click()
  assert.equal(await codex.getByText('fixture-safe',{exact:true}).count(),1)
  assert.equal(await panel.locator('img,script,iframe').count(),0)
  assert.equal(await panel.getByText('已用 0%，剩余 100%',{exact:true}).count(),1)
  assert.equal(await panel.getByText('重置时间未知',{exact:true}).count(),1)
  assert.ok(!(await panel.innerText()).includes('guard.invalid'))
  assert.equal(await page.evaluate(()=>window.injected),undefined)
  assert.deepEqual(unexpected,[])
  assert.deepEqual(errors,[])
  console.log('Worker resources checked in offline Chromium at 320, 420, 620 and 1280 px.')
} finally {
  await browser.close()
}
