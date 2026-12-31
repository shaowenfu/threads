// Optional offline Chromium check. No requests leave the mocked workbench.
// Set THREADS_UI_PLAYWRIGHT_MODULE and THREADS_UI_CHROMIUM for a local browser.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

const playwright = process.env.THREADS_UI_PLAYWRIGHT_MODULE || 'playwright'
const {chromium} = await import(playwright).catch(cause=>{
  throw new Error('Use an installed Playwright module via THREADS_UI_PLAYWRIGHT_MODULE.', {cause})
})
const origin = 'http://localhost:43171'
const browser = await chromium.launch({executablePath:process.env.THREADS_UI_CHROMIUM})
try {
  const state = {version:1,projects:[]}
  const requests = []
  const errors = []
  const page = await browser.newPage({viewport:{width:1280,height:800}})
  await page.addInitScript(()=>{
    window.EventSource=class { constructor() {window.syncProjects=()=>this.onmessage()} }
  })
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',async route=>{
    const url = new URL(route.request().url())
    if (url.origin!==origin) return route.abort()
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
    if (pathname.startsWith('/vendor/')) return route.fulfill({contentType:'text/javascript',body:''})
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
  blank.threads = [
    {id:'working',title:'运行示例',lifecycle:'working',provider:'codex-cli'},
    {id:'waiting',title:'需要答复',lifecycle:'waiting_user',lifecycleReason:'需要确认样例',provider:'claude-cli'},
    {id:'blocked',title:'受阻示例',lifecycle:'blocked',provider:'agy-cli'},
    {id:'notes',title:'本地成员',lifecycle:'idle'},
    {id:'archived',title:'历史成员',lifecycle:'archived',provider:'codex-cli',status:'done'},
    {id:'closed',title:'已结束本地成员',lifecycle:'idle',status:'done'},
  ].map(thread=>({status:'open',createdAt:Date.now(),...thread}))
  state.version++
  await page.reload()
  await projectRow('空白示例').getByRole('button',{name:'空白示例',exact:true}).click()
  for (const heading of ['正在工作','需要关注','空闲']) {
    await workers.getByRole('heading',{name:new RegExp(heading)}).waitFor()
  }
  await workers.getByText('需要确认样例').waitFor()
  await workers.getByRole('button',{name:/^已归档 1$/}).click()
  await workers.getByRole('button',{name:/历史成员/}).waitFor()
  assert.equal(await workers.getByRole('button',{name:/运行示例/}).count(),0)
  await workers.getByRole('button',{name:/^当前 5$/}).click()
  assert.equal(await workers.getByRole('button',{name:/历史成员/}).count(),0)

  await page.getByRole('button',{name:'仅记笔记'}).click()
  const composer = page.locator('#write textarea')
  await composer.fill('@')
  await modal.getByRole('button',{name:'本地成员',exact:true}).waitFor()
  assert.equal(await modal.getByRole('button',{name:/历史成员|已结束本地成员|运行示例/}).count(),0)
  await modal.getByRole('button',{name:'本地成员',exact:true}).click()
  await composer.fill('给明确选择的成员留一条笔记。')
  await composer.press('Enter')
  await workers.getByText('给明确选择的成员留一条笔记。',{exact:true}).waitFor()
  assert.equal(requests.at(-1).threadId,'notes')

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
  console.log('Offline project sources, member groups, mentions and deletion checks passed.')
} finally {
  await browser.close()
}
