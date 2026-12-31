import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {history} from '../apps/web/src/desktop-history.ts'
import {createMedia} from '../apps/web/src/media.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

function temp(t) {
  const home = mkdtempSync(join(tmpdir(),'threads-history-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  return home
}

const prompt = {type:'userMessage',id:'prompt',content:[{type:'text',text:'同一个问题'}]}
const reply = {type:'agentMessage',id:'reply',phase:'final_answer',text:'**完成**'}

test('Desktop sync revisits an active turn and restores its cursor without duplicating messages', async t => {
  const home = temp(t)
  let db = openWorkbench(home)
  t.after(()=>db.close())
  const {id:projectId,path} = db.state().projects[0]
  const bind = id => db.action(readRequest({requestId:randomUUID(),type:'bindCoordinator',projectId,sessionId:id}),
    {path,session:{id,name:'Codex'}})
  const sessionId = randomUUID()
  bind(sessionId)
  const [first] = db.bindings()
  const active = {id:'one',startedAt:200,items:[prompt,
    {id:'thought',type:'reasoning',text:'hidden'}, {id:'result',type:'commandExecution',text:'hidden'},
    {id:'status',type:'agentMessage',phase:'commentary',text:'hidden'}]}
  const read = async (method,params) => {
    assert.equal(method,'thread/turns/list')
    assert.equal(params.threadId,sessionId)
    assert.equal(params.limit,10)
    assert.equal(params.itemsView,'summary')
    assert.equal(params.deferImages,true)
    assert.equal(params.cursor,undefined)
    return {data:[active],nextCursor:'must-not-load-older-pages'}
  }
  const snapshot = await history(read,first)
  assert.equal(db.sync(first,snapshot),true)
  const initial = db.state()
  assert.deepEqual(initial.projects[0].messages.map(m=>m.text),[prompt.content[0].text])
  assert.equal(db.sync(db.bindings()[0],snapshot),false)
  assert.equal(db.state().version,initial.version)
  db.close()
  db = openWorkbench(home)
  const [next] = db.bindings()
  assert.equal(next.lastTurn,active.id)
  active.items.push(reply)
  const rpc = async (_,params)=>params.cursor
    ? {data:[active,{id:'old',items:[prompt]}]}
    : {data:[{id:'two',startedAt:300,items:[prompt]}],nextCursor:'next'}
  const updates = await history(rpc,next)
  assert.deepEqual(updates.turns.map(turn=>turn.id),['one','two'])
  assert.equal(db.sync(next,updates),true)
  const messages = db.state().projects[0].messages
  assert.deepEqual(messages.map(m=>m.kind),['prompt','reply','prompt'])
  assert.equal(new Set(messages.map(m=>m.id)).size,3)
  assert.equal(messages[1].text,reply.text)
  bind(randomUUID())
  assert.equal(db.sync(next,updates),false)
  assert.equal(db.bindings()[0].lastTurn,null)
  assert.deepEqual(db.state().projects[0].messages,[])
})

test('media only accepts referenced project images and rejects traversal, links and disguised files', async t => {
  const home = temp(t)
  const path = join(home,'project')
  mkdirSync(path)
  const png = Buffer.from('iVBORw0KGgo=','base64')
  writeFileSync(join(path,'sample.png'),png)
  writeFileSync(join(path,'bad.png'),'<svg/>')
  writeFileSync(join(home,'outside.png'),png)
  symlinkSync(home,join(path,'link'))
  const media = createMedia()
  const names = ['sample.png','bad.png','link/outside.png','../outside.png','https://example.org/remote.png','.hidden.png','data:image/gif,1']
  const message = {id:'m',kind:'reply',text:names.map(name=>'![图片]('+name+')').join('\n')}
  const project = {id:'p',path,coordinator:null,messages:[message]}
  const state = media.present({version:1,projects:[project]})
  const {media:links} = state.projects[0].messages[0]
  assert.deepEqual(Object.keys(links),names.slice(0,3))
  assert.deepEqual(await media.read(links['sample.png']),{mime:'image/png',bytes:png})
  for (const key of [links['link/outside.png'],links['bad.png'],'/api/media/'+'a'.repeat(64)]) {
    await assert.rejects(media.read(key),{status:404})
  }
  media.invalidate()
  await assert.rejects(media.read(links['sample.png']),{status:404})
})

test('user text never creates Markdown image previews and explicit attachments still work', async t => {
  const path = temp(t)
  const png = Buffer.from('iVBORw0KGgo=','base64')
  const localPath = join(path,'attached.png')
  writeFileSync(localPath,png)
  const text = '# 标题\n  **粗体**\n![原文](attached.png)'
  const project = {id:'p',path,coordinator:{id:'s'},messages:[
    {id:'prompt',kind:'prompt',text,images:[{type:'input',localPath}]},
    {id:'note',kind:'message',text},
    {id:'reply',kind:'reply',text}
  ]}
  const media = createMedia()
  const [prompt,note,reply] = media.present({version:1,projects:[project]}).projects[0].messages
  assert.equal(prompt.media,undefined)
  assert.equal(note.media,undefined)
  assert.equal(prompt.text,text)
  assert.equal(note.text,text)
  assert.equal(prompt.attachments.length,1)
  assert.deepEqual(await media.read(prompt.attachments[0].url),{mime:'image/png',bytes:png})
  assert.deepEqual(await media.read(reply.media['attached.png']),{mime:'image/png',bytes:png})
})

test('activity backfills an existing binding, follows a live turn and collapses without duplicate items', async t => {
  const home = temp(t)
  let db = openWorkbench(home)
  t.after(()=>db.close())
  const {id:projectId,path} = db.state().projects[0]
  const sessionId = randomUUID()
  const bind = id => db.action(readRequest({requestId:randomUUID(),type:'bindCoordinator',projectId,sessionId:id}),
    {path,session:{id,name:'Codex'}})
  bind(sessionId)
  const active = {id:'active',startedAt:200,status:'interrupted',completedAt:null,items:[prompt]}
  const prior = {id:'prior',startedAt:100,status:'completed',durationMs:17900,items:[prompt,reply]}
  let items = [
    {id:'progress',type:'agentMessage',phase:'commentary',text:'正在检查 **界面**'},
    {id:'private',type:'reasoning',summary:'HIDDEN',content:'HIDDEN'},
    {id:'command',type:'commandExecution',command:'HIDDEN',aggregatedOutput:'HIDDEN',commandActions:[
      {type:'read',path:'HIDDEN'},{type:'read',path:'HIDDEN'},{type:'search',query:'HIDDEN'}]},
    {id:'command2',type:'commandExecution',command:'HIDDEN'},
    {id:'mcp',type:'mcpToolCall',appContext:{appName:'GitHub'},arguments:'HIDDEN',result:'HIDDEN'},
    {id:'files',type:'fileChange',changes:[{path:'HIDDEN',diff:'HIDDEN'}]},
    {id:'agent',type:'subAgentActivity',kind:'completed',agentPath:'/root/code_check'},
    {id:'context',type:'contextCompaction'},
    {id:'answer',type:'agentMessage',phase:'final_answer',text:'HIDDEN'}
  ]
  let backfills = 0, reads = 0
  const rpc = async (method,params) => {
    assert.equal(params.threadId,sessionId)
    if (method==='thread/turns/list') return {data:[active,prior]}
    assert.equal(method,'thread/items/list')
    assert.equal(params.deferImages,true)
    assert.equal(params.deferOutput.commandExecution,true)
    const {turnId,cursor} = params
    if (turnId==='prior') {
      backfills++
      return {data:[{turnId,item:{id:'prior-action',type:'webSearch'}}]}
    }
    reads++
    const rows = items.map(item=>({turnId,item}))
    if (!cursor) return {data:rows.slice(0,4),nextCursor:'next'}
    return {data:[...rows.slice(3),{turnId:'foreign',item:{...items[0],id:'other',text:'HIDDEN'}}]}
  }
  // Simulate a database with a message cursor but no activity table entries yet.
  db.sync(db.bindings()[0],{latest:'active',turns:[]})
  async function sync() {
    const [b] = db.bindings()
    const snapshot = await history(rpc,b,id=>db.activity(b,id))
    assert.equal(JSON.stringify(snapshot).includes('HIDDEN'),false)
    return db.sync(b,snapshot)
  }
  assert.equal(await sync(),true)
  const messages = () => db.state().projects[0].messages
  assert.deepEqual(messages().map(m=>m.kind),['prompt','activity','reply','prompt','activity'])
  const live = messages().at(-1)
  assert.equal(live.activity.status,'running')
  assert.equal(live.activity.completedAt,null)
  assert.deepEqual(live.activity.steps.map(s=>s.kind),['commentary','tool','agent','context'])
  assert.equal(live.activity.steps[1].text,'使用了 GitHub，编辑了 1 个文件，读取了 1 个文件，搜索文件 1 次，运行了 1 条命令')
  assert.equal(await sync(),false)
  items.push({id:'new',type:'agentMessage',phase:'commentary',text:'检查结束'})
  assert.equal(await sync(),true)
  assert.equal(messages().at(-1).id,live.id)
  assert.equal(messages().at(-1).activity.steps.at(-1).text,'检查结束')
  Object.assign(active,{status:'completed',completedAt:238,durationMs:38100,items:[prompt,reply]})
  assert.equal(await sync(),true)
  assert.deepEqual(messages().slice(-3).map(m=>m.kind),['prompt','activity','reply'])
  const finished = messages().at(-2).activity
  assert.equal(finished.status,'completed')
  assert.equal(finished.completedAt-finished.startedAt,38100)
  assert.equal(backfills,1)
  const before = reads
  db.close()
  db = openWorkbench(home)
  assert.equal(await sync(),false)
  assert.equal(reads,before)
  assert.equal(backfills,1)
  bind(null)
  assert.equal(messages().length,0)
  bind(sessionId)
  assert.equal(db.activity(db.bindings()[0],'active'),undefined)
})

test('activity reads fail independently of final replies and never reopen a stopped turn', async () => {
  const binding = {sessionId:'s',projectId:'p',lastTurn:null}
  const turn = {id:'last',startedAt:2,completedAt:9,status:'failed',items:[prompt,reply]}
  const rpc = async method => {
    if (method==='thread/turns/list') return {data:[turn]}
    throw Error('HIDDEN')
  }
  const previous = {status:'running',startedAt:2000,completedAt:null,steps:[{kind:'command',text:'运行了 1 条命令'}]}
  const {turns} = await history(rpc,binding,()=>previous)
  assert.equal(turns[0].entries.at(-1).text,reply.text)
  assert.equal(turns[0].activity.status,'failed')
  assert.equal(turns[0].activity.completedAt,9000)
  assert.deepEqual(turns[0].activity.steps,previous.steps)
  turn.status='interrupted'
  assert.equal((await history(rpc,binding,()=>previous)).turns[0].activity.status,'interrupted')
})

test('image previews require an explicit view event and hide paths outside the project', async t => {
  const home = temp(t)
  const path = join(home,'project')
  mkdirSync(path)
  const png = Buffer.from('iVBORw0KGgo=','base64')
  const screenshot = join(home,'snapshot.png')
  writeFileSync(screenshot,png,{mode:0o600})
  const media = createMedia()
  const activity = {steps:[{kind:'image',text:'查看了图片',imagePath:screenshot},
    {kind:'image',text:'查看了图片',imagePath:'/outside-project/private.png'}]}
  const project = {id:'p',path,coordinator:{id:'s'},messages:[
    {id:'q',text:'![preview]('+screenshot+')'},
    {id:'a',text:'执行过程',activity}]}
  const [prompt,details] = media.present({version:1,projects:[project]}).projects[0].messages
  assert.equal(prompt.media,undefined)
  assert.equal(JSON.stringify(details).includes('imagePath'),false)
  assert.equal(details.activity.steps[1].url,undefined)
  assert.deepEqual(await media.read(details.activity.steps[0].url),{mime:'image/png',bytes:png})
})

test('mixed input images use Desktop positions without following foreign item references', async () => {
  const content = [{type:'text',text:'附件'}, {type:'image'},
    {type:'image',imageRef:{turnId:'turn',itemId:'prompt',index:4}},
    {type:'image',imageRef:{turnId:'other',itemId:'private',index:90}}]
  const result = await history(async()=>({data:[{id:'turn',items:[{...prompt,content}]}]}),
    {projectId:'p',sessionId:'s',lastTurn:null})
  const images = result.turns[0].entries[0].attachments
  assert.deepEqual(images.map(a=>a.index),[1,4,3])
  assert.ok(images.every(a=>a.turnId==='turn' && a.itemId==='prompt'))
})
