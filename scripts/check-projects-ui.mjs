// Optional offline Chromium check. No requests leave the mocked workbench.
// Set THREADS_UI_PLAYWRIGHT_MODULE and THREADS_UI_CHROMIUM for a local browser.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const playwright = process.env.THREADS_UI_PLAYWRIGHT_MODULE || 'playwright'
const {chromium} = await import(playwright).catch(cause=>{
  throw new Error('Use an installed Playwright module via THREADS_UI_PLAYWRIGHT_MODULE.', {cause})
})
const origin = 'http://localhost:43171'
const vendors = new Map([
  ['/vendor/marked.js',new URL('marked.umd.js',import.meta.resolve('marked'))],
  ['/vendor/purify.js',new URL('purify.min.js',import.meta.resolve('dompurify'))],
])
const browser = await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
try {
  const state = {version:1,projects:[]}
  const requests = []
  const errors = []
  const externalRequests = []
  const mediaRequests = []
  const page = await browser.newPage({viewport:{width:1280,height:800}})
  page.setDefaultTimeout(10000)
  await page.addInitScript(()=>{
    window.EventSource=class { constructor() {window.syncProjects=()=>this.onmessage()} }
  })
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',async route=>{
    const url = new URL(route.request().url())
    if (url.origin!==origin) {
      externalRequests.push(url.href)
      return route.abort()
    }
    const pathname = url.pathname
    const json = (result,status=200)=>route.fulfill({json:result,status})
    if (pathname==='/api/state') return json(state)
    if (pathname==='/api/events') return route.fulfill({contentType:'text/event-stream',body:': fixture\n\n'})
    if (pathname==='/api/directories') {
      const base = '/fixture/home'
      const path = url.searchParams.get('path') || base
      return json(path===base ? {path,parent:'/fixture',entries:[{name:'local-project',path:base+'/local-project'}]}
        : {path,parent:base,entries:[]})
    }
    if (pathname==='/api/github-repos') return json({repos:['example/list-project','example/another']})
    if (pathname==='/api/action' || pathname==='/api/send') {
      const action = route.request().postDataJSON()
      assert.match(action.requestId,/^[\da-f-]{36}$/)
      requests.push(action)
      if (action.type==='createProject') {
        const id = 'fixture-' + state.version
        const path = action.repository ? '/fixture/clones/' + action.name : action.path
        state.projects.push({id,path,name:action.name,environment:'Demo',threads:[],messages:[]})
        state.version++
        return json({id})
      }
      const index = state.projects.findIndex(project=>project.id===action.projectId)
      assert.ok(index>=0)
      const project = state.projects[index]
      if (action.type==='deleteProject') {
        if (project.name!==action.name) return json({error:'项目名称必须完全一致。'},409)
        state.projects.splice(index,1)
      } else if (action.type==='message') {
        project.messages.push({id:'m-'+state.version,kind:'message',threadId:action.threadId,text:action.text,createdAt:Date.now()})
      } else throw Error('Unexpected browser action: ' + action.type)
      state.version++
      return json({id:project.id})
    }
    if (pathname.startsWith('/api/media/')) {
      mediaRequests.push(pathname)
      return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg"/>'})
    }
    if (pathname.startsWith('/vendor/')) return route.fulfill({contentType:'text/javascript',
      body:vendors.has(pathname) ? await readFile(vendors.get(pathname)) : ''})
    const asset = pathname==='/' ? '/index.html' : pathname
    if (!/^\/[a-z-]+\.(?:html|js|css|svg)$/.test(asset)) return route.abort()
    const contentType = asset.endsWith('.js')?'text/javascript':asset.endsWith('.css')?'text/css':
      asset.endsWith('.svg')?'image/svg+xml':'text/html'
    return route.fulfill({contentType,body:await readFile(new URL('../apps/web/src'+asset,import.meta.url))})
  })

  const sidebar = page.locator('#sidebar')
  const modal = page.getByRole('dialog')
  const workers = page.locator('#workers')
  const projectList = page.locator('#projects .project-row')
  const projectRow = name=>projectList.filter({has:page.getByRole('button',{name,exact:true})})
  const create = ()=>sidebar.getByRole('button',{name:'新建项目',exact:true}).click()
  const save = async name=>{
    await modal.getByRole('button',{name:'创建项目',exact:true}).click()
    await projectRow(name).waitFor()
    await modal.waitFor({state:'hidden'})
  }
  await page.goto(origin)
  await create()
  assert.equal(await modal.getByRole('button',{name:'空白项目'}).getAttribute('aria-pressed'),'true')
  assert.equal(await modal.locator('#project-path').isVisible(),false)
  await modal.getByLabel('项目名称').fill('空白示例')
  await save('空白示例')
  assert.equal(requests.at(-1).path,'')
  assert.equal(requests.at(-1).repository,undefined)

  await create()
  await modal.getByRole('button',{name:'本机目录',exact:true}).click()
  await modal.getByRole('button',{name:'浏览',exact:true}).click()
  await modal.getByRole('button',{name:'local-project',exact:true}).click()
  await modal.getByText('/fixture/home/local-project',{exact:true}).waitFor()
  await modal.getByRole('button',{name:'选择此目录'}).click()
  assert.equal(await modal.locator('#project-path').inputValue(),'/fixture/home/local-project')
  assert.equal(await modal.getByLabel('项目名称').inputValue(),'local-project')
  await save('local-project')

  await create()
  await modal.getByRole('button',{name:'GitHub',exact:true}).click()
  await modal.getByRole('button',{name:'example/list-project',exact:true}).click()
  assert.equal(await modal.getByLabel('GitHub 仓库').inputValue(),'example/list-project')
  await save('list-project')
  assert.equal(requests.at(-1).repository,'example/list-project')

  await create()
  await modal.getByRole('button',{name:'GitHub',exact:true}).click()
  const manual = 'https://github.com/example/manual-project.git'
  await modal.getByLabel('GitHub 仓库').fill(manual)
  await save('manual-project')
  assert.equal(requests.at(-1).repository,manual)

  const blank = state.projects[0]
  const createdAt = Date.now()-6000
  blank.threads = [
    {id:'working',title:'运行示例',lifecycle:'working',provider:'codex-cli'},
    {id:'waiting',title:'需要答复',lifecycle:'waiting_user',lifecycleReason:'需要确认样例',provider:'claude-cli'},
    {id:'blocked',title:'受阻示例',lifecycle:'blocked',provider:'agy-cli'},
    {id:'notes',title:'本地成员',lifecycle:'idle'},
    {id:'archived',title:'历史成员',lifecycle:'archived',provider:'codex-cli',status:'done'},
    {id:'closed',title:'已结束本地成员',lifecycle:'idle',status:'done'},
  ].map((thread,index)=>({status:'open',createdAt:createdAt+index*1000,...thread}))
  state.version++
  await page.reload()
  await projectRow('空白示例').getByRole('button',{name:'空白示例',exact:true}).click()
  const row = id=>workers.locator('.thread-row[data-id="'+id+'"]')
  const rowIds = ()=>workers.locator('.thread-list .thread-row').evaluateAll(rows=>rows.map(row=>row.dataset.id))
  await row('working').waitFor()
  assert.deepEqual(await rowIds(),['notes','blocked','waiting','working'])
  for (const [id,label] of [['working','正在工作'],['waiting','等你回复'],['blocked','需要关注']]) {
    await row(id).locator('.thread-row-meta').getByText(label,{exact:true}).waitFor()
  }
  await row('waiting').locator('.preview').getByText('需要确认样例',{exact:true}).waitFor()
  assert.equal(await row('notes').locator('.thread-row-meta').count(),0)
  assert.doesNotMatch(await row('notes').innerText(),/空闲|在线/u)
  assert.equal(await workers.getByRole('heading',{name:/正在工作|需要关注|空闲/u}).count(),0)

  await workers.getByRole('button',{name:'已归档 2',exact:true}).click()
  await row('archived').waitFor()
  assert.deepEqual(await rowIds(),['closed','archived'])
  assert.equal(await workers.getByRole('button',{name:'恢复「历史成员」',exact:true}).isDisabled(),true)
  assert.equal(await row('working').count(),0)
  await workers.getByRole('button',{name:'当前 4',exact:true}).click()
  assert.deepEqual(await rowIds(),['notes','blocked','waiting','working'])

  await page.getByRole('button',{name:'仅记笔记'}).click()
  const composer = page.locator('#write textarea')
  await composer.fill('@')
  await modal.getByRole('button',{name:'本地成员',exact:true}).waitFor()
  assert.equal(await modal.getByRole('button',{name:/历史成员|已结束本地成员|运行示例/}).count(),0)
  await modal.getByRole('button',{name:'本地成员',exact:true}).click()
  await composer.fill('给明确选择的成员留一条 **笔记**。')
  await composer.press('Enter')
  await workers.getByText('给明确选择的成员留一条 **笔记**。',{exact:true}).waitFor()
  assert.equal(requests.at(-1).threadId,'notes')
  await workers.getByRole('button',{name:'返回子会话列表'}).click()
  await workers.locator('.thread-row[data-id="notes"] .preview')
    .getByText('给明确选择的成员留一条 **笔记**。',{exact:true}).waitFor()

  const member = row('working')
  const replyPrefix = '同步完成，详见工作说明 项目 结果 库存 通过 模拟截图 状态：已通过'
  const attachment = '/api/media/'+'a'.repeat(64)
  const reply = {id:'private-reply',threadId:'working',kind:'reply',source:'member-chat',provider:'codex-cli',
    text:'### **同步完成**，详见[工作说明](https://fixture.invalid/docs)\n\n'+
      '| 项目 | 结果 |\n| --- | --- |\n| 库存 | `通过` |\n\n'+
      '![模拟截图](https://fixture.invalid/screenshot.png) <img src="https://fixture.invalid/raw.png">\n\n'+
      '**状态：**已通过。'+'这是必须截断的长文。'.repeat(30),
    attachments:[{url:attachment,alt:'本地图片'}],createdAt:Date.now()}
  const refresh = async ()=>{
    state.version++
    const response = page.waitForResponse(response=>new URL(response.url()).pathname==='/api/state')
    await page.evaluate(()=>window.syncProjects())
    assert.equal((await (await response).json()).version,state.version)
  }
  blank.messages.push(reply)
  await refresh()
  const preview = member.locator('.preview')
  await preview.waitFor()
  const excerpt = await preview.textContent()
  assert.ok(excerpt.startsWith(replyPrefix),excerpt)
  assert.doesNotMatch(excerpt, /\*\*|\|\s*---|fixture\.invalid|<img/u)
  assert.equal(Array.from(excerpt).length,101)
  assert.equal(excerpt.at(-1),'…')
  assert.equal(await member.locator('a,img,table,strong').count(),0)
  assert.deepEqual(mediaRequests,[])
  assert.deepEqual(externalRequests,[])
  await member.click()
  const body = workers.locator('[data-entry="private-reply"] .rich-message')
  await body.locator('strong').getByText('同步完成',{exact:true}).waitFor()
  await body.getByRole('table').getByRole('cell',{name:'通过'}).waitFor()
  assert.equal(await body.getByRole('link',{name:'工作说明'}).getAttribute('href'),'https://fixture.invalid/docs')
  assert.equal(await body.getByRole('img',{name:'本地图片'}).getAttribute('src'),attachment)
  await workers.getByRole('button',{name:'返回子会话列表'}).click()

  const assignment = (id,text,offset,threadId='working')=>({id,threadId,kind:'prompt',text,
    createdAt:reply.createdAt+offset,exchange:{kind:'assignment',from:'Coordinator',to:'运行示例',
      messageId:id,runId:id,threadId}})
  const order = (messageId,title,threadId='working')=>({messageId,threadId,status:'running',job:{title,mode:'review'}})
  const dispatch = assignment('current','必须保密的派单正文',2)
  const impersonating = {...assignment('private-prompt','我在私聊里写了派单标头',3),exchange:undefined,source:'member-chat'}
  const otherWorker = assignment('wrong-thread','错误归属',4,'notes')
  blank.coordination = {turns:[],proposals:[],orders:[
    order('prior','早期任务'),order('current','核对新库存'),order(null,'未派发的建议'),
    order('private-prompt','仅私聊不算任务'),order('wrong-thread','其他成员的任务'),
  ]}
  state.leadRevision = 1
  blank.messages.push(assignment('prior','早期任务正文',1),dispatch,impersonating,otherWorker,
    {...reply,id:'internal-reply',source:undefined,attachments:undefined,text:'**内部回报正文**',createdAt:reply.createdAt+5,
      exchange:{...dispatch.exchange,kind:'report',messageId:'internal-reply'}})
  await refresh()
  await preview.getByText('成员已回复',{exact:true}).waitFor()
  assert.equal(await member.locator('.thread-dispatch').count(),0)
  assert.doesNotMatch(await workers.locator('.thread-list').innerText(),
    /早期任务|核对新库存|必须保密|未派发的建议|内部回报正文|仅私聊不算任务|其他成员的任务|错误归属/u)
  await member.click()
  const report = workers.locator('[data-entry="internal-reply"]')
  // The member's own answer is readable inside the thread. Private dispatch
  // instructions stay collapsed until the reader requests them.
  assert.equal(await report.locator('.exchange-toggle').count(),0)
  await report.locator('strong').getByText('内部回报正文',{exact:true}).waitFor()
  const assignmentEntry = workers.locator('[data-entry="current"]')
  const exchangeToggle = assignmentEntry.locator('.exchange-toggle')
  assert.equal(await exchangeToggle.getAttribute('aria-expanded'),'false')
  await exchangeToggle.click()
  await assignmentEntry.getByText('必须保密的派单正文',{exact:true}).waitFor()
  await workers.getByRole('button',{name:'返回子会话列表'}).click()

  blank.messages.push(assignment('native-follow','只存在派单正文的续单',6))
  blank.brief = {seq:1,tasks:[{threadId:'working',messageId:'native-follow',title:'只存在派单正文的续单',status:'running'}]}
  await refresh()
  await preview.getByText('成员往来',{exact:true}).waitFor()
  assert.equal(await member.locator('.thread-dispatch').count(),0)
  assert.doesNotMatch(await member.innerText(),/只存在派单正文|核对新库存/u)

  // Simulate a project being removed in another tab during a search.
  await page.keyboard.press('Control+k')
  await modal.getByLabel('搜索工作台').fill('manual-project')
  await modal.getByRole('button',{name:/manual-project/}).waitFor()
  state.projects=state.projects.filter(p=>p.name!=='manual-project')
  state.version++
  await page.evaluate(()=>window.syncProjects())
  await modal.waitFor({state:'hidden'})
  await projectRow('manual-project').waitFor({state:'detached'})
  for (const name of ['list-project','local-project','空白示例']) {
    const project = projectRow(name)
    await project.getByRole('button',{name:'项目设置',exact:true}).click()
    await modal.getByRole('button',{name:'删除项目',exact:true}).click()
    await modal.getByText(/任务副本.*原软件中的对话.*GitHub 仓库/).waitFor()
    const currentRequests = requests.length
    const confirm = modal.locator('input[name=name]')
    await confirm.fill(name+' ')
    await modal.getByRole('button',{name:'确认删除'}).click()
    await modal.getByRole('alert').getByText(/完整输入项目名称/).waitFor()
    assert.equal(requests.length,currentRequests)
    await confirm.fill(name)
    await modal.getByRole('button',{name:'确认删除'}).click()
    await project.waitFor({state:'detached'})
    await modal.waitFor({state:'hidden'})
    assert.equal(requests.at(-1).type,'deleteProject')
    assert.equal(requests.at(-1).name,name)
  }
  assert.equal(await projectList.count(),0)
  assert.equal(await composer.isVisible(),false)
  await create()
  await modal.getByRole('heading',{name:'新建项目'}).waitFor()
  assert.deepEqual(errors,[])
  assert.deepEqual(externalRequests,[])
  console.log('Offline project sources, member list previews, mentions and deletion checks passed.')
} finally {
  await browser.close()
}
