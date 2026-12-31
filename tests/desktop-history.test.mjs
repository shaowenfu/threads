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
  const message = {id:'m',text:names.map(name=>'![图片]('+name+')').join('\n')}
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
