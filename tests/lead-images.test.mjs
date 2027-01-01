import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync,readdirSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setImmediate as tick,setTimeout as pause} from 'node:timers/promises'
import {bluePng,gifData,jpegData,png,pngData,pngWithSize,webpData} from './fixtures/pasted-images.mjs'
import {createCliRunner} from '../apps/web/src/cli-tasks.ts'
import {createWorkbenchServer} from '../apps/web/src/index.ts'
import {OpenRouterProvider} from '../packages/adapters/src/responses-provider.ts'
import {createLeadRuntime} from '../apps/web/src/lead-runtime.ts'
import {createMedia} from '../apps/web/src/media.ts'
import {openWorkbench,readRequest} from '../apps/web/src/workbench-store.ts'

const provider='openrouter'
const atLimit=pngWithSize(5*1024*1024)
const oversized=pngWithSize(5*1024*1024+1)
const withDimensions=(width,height)=>{
  const bytes=Buffer.from(png)
  bytes.writeUInt32BE(width,16)
  bytes.writeUInt32BE(height,20)
  return bytes.toString('base64')
}

// The workbench, SQLite queue, receipts and Coordinator loop are real. Only
// the account, the model responses and the member processes are synthetic.
function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'threads-lead-images-'))
  const profileId=randomUUID()
  const config={provider,profileId,model:'vision',effort:'default',maxParallel:1,policy:'confirm',
    agents:['codex-cli'],shareReports:false,shareMembers:false}
  const calls=[],gates=new Map(),failures=new Set()
  let runtime,cli,store,projectId,notifications=0
  let models=[{id:'vision',label:'Vision',imageInput:true},{id:'text',label:'Text'}]
  const changed=()=>{notifications++;runtime.kick()}
  const run=(task,progress,signal,identify)=>{
    identify(randomUUID())
    progress('agent','Synthetic member ready')
    return Promise.resolve('Checked '+task.messageId)
  }
  const model={
    id:provider,
    async *streamTurn(turn) {
      const last=turn.messages.at(-1)
      calls.push({model:turn.model,messages:structuredClone(turn.messages),last:structuredClone(last)})
      if(last.text==='安排截图中的任务' && last.type==='image') {
        yield {type:'completed',responseId:randomUUID(),actualModel:turn.model,continuation:{},
          toolCalls:[{name:'dispatch',callId:randomUUID(),arguments:JSON.stringify({
            key:'picture-check',title:'Check screenshot',agent:'codex-cli',mode:'review',goal:'Check text from a screenshot',
            scope:'Sample only.',deliverable:'One finding.',acceptance:'Give an example.',priority:1,after:[]
          })}],text:''}
        return
      }
      if(gates.has(last.text)) await gates.get(last.text).promise
      if(failures.has(last.text)) {
        yield {type:'failed',error:{code:'incomplete_response',message:'Synthetic interruption'}}
        return
      }
      yield {type:'completed',responseId:randomUUID(),actualModel:turn.model,continuation:{},
        toolCalls:[],text:'Acknowledged.'}
    },
  }
  const accounts={
    state:()=>({accounts:[{provider,profileId,canInfer:true,status:'ready',models}]}),
    provider:(id,profile)=>id===provider && profile===profileId?model:undefined,
  }
  function open() {
    store=openWorkbench(home)
    projectId=store.state().projects[0].id
    cli=createCliRunner(store.cli,run,changed,run,run)
    runtime=createLeadRuntime(store,cli,accounts,changed)
    runtime.start()
  }
  function close() {runtime.close();cli.close();store.close()}
  open()
  t.after(()=>{
    close()
    for(const gate of gates.values()) gate.resolve()
    rmSync(home,{recursive:true,force:true})
  })
  const view=()=>store.lead.view(projectId)
  const action=(type,fields={})=>runtime.action({type,projectId,
    version:store.lead.get(projectId)?.version??0,requestId:randomUUID(),...fields})
  const configure=(fields={})=>action('configure',{expectedOwner:store.lead.get(projectId)?.owner??null,
    config:{...config,...fields},consent:true})
  // No time-based threshold. An unchanged pump pass means all ungated work settled.
  async function settle() {
    for(let pass=0;pass<100;pass++) {
      const before=notifications
      runtime.kick()
      await tick()
      if(before===notifications) return view()
    }
    assert.fail('Coordinator continued scheduling without new input')
  }
  const files=()=>readdirSync(home).filter(name=>name.startsWith('paste-'))
  configure()
  return {home,config,calls,action,configure,settle,view,files,
    get store(){return store},get runtime(){return runtime},get projectId(){return projectId},
    lead:()=>runtime.view(projectId).lead,
    hold(text){const gate=Promise.withResolvers();gates.set(text,gate);return gate.resolve},
    fail(text,enabled=true){if(enabled) failures.add(text);else failures.delete(text)},
    catalog(value){models=value;runtime.kick()},
  }
}

test('a pasted image reaches the model with its own turn, is stored once, and stays out of traces and later turns',async t=>{
  const f=fixture(t)
  assert.equal(f.lead().imageInput,true)
  const requestId=randomUUID()
  const fields={text:'看这张截图',pictures:[pngData]}
  const sent=f.action('send',{...fields,requestId})
  // A replay of the same request returns the same receipt and stores nothing twice.
  assert.deepEqual(f.action('send',{...fields,requestId}),sent)
  const view=await f.settle()
  const turn=view.turns.find(row=>row.id===sent.id)
  assert.equal(turn.status,'completed')
  assert.equal(f.calls.length,1)
  const last=f.calls[0].messages.at(-1)
  assert.equal(last.type,'image')
  assert.equal(last.role,'user')
  assert.equal(last.text,'看这张截图')
  assert.equal(last.images.length,1)
  assert.equal(last.images[0].mime,'image/png')
  assert.ok(Buffer.from(last.images[0].data,'base64').equals(png),'the model receives the pasted bytes')
  // No other message, trace or record carries the image bytes.
  assert.ok(!f.calls[0].messages.slice(0,-1).some(message=>JSON.stringify(message).includes(last.images[0].data)))
  assert.equal(turn.traces.length,1)
  assert.equal(turn.traces[0].images,1)
  assert.ok(!JSON.stringify(view).includes(last.images[0].data))
  assert.ok(!JSON.stringify(f.store.state()).includes(last.images[0].data))
  const [name]=f.files()
  assert.match(name,/^paste-[a-f0-9-]{36}\.png$/u)
  assert.ok(readFileSync(join(f.home,name)).equals(png))
  assert.equal(statSync(join(f.home,name)).mode&0o777,0o600)
  // The next turn is text only. Earlier images are never replayed.
  f.action('send',{text:'下一轮'})
  await f.settle()
  assert.equal(f.calls.length,2)
  assert.ok(f.calls[1].messages.every(message=>message.type!=='image'))
  assert.equal(f.files().length,1)
})

test('an image-only message and an exact-limit image are accepted; forged, oversized and extra images are rejected before anything is stored',async t=>{
  const f=fixture(t)
  const rejected=[
    ['/tmp/other.png'],
    [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')],
    [Buffer.from('%PDF-1.4 synthetic').toString('base64')],
    [pngData+' '],
    [pngData.slice(1)],
    Array.from({length:5},()=>pngData),
    [oversized.toString('base64')],
    [atLimit.toString('base64'),pngData],
    [withDimensions(8193,1)],
    [withDimensions(8192,8192)],
    [withDimensions(0,8)],
    [png.subarray(0,24).toString('base64')],
    'not-an-array',[],null,[null],[123],
  ]
  for(const [index,pictures] of rejected.entries()) {
    assert.throws(()=>f.action('send',{text:'带图',pictures}),{status:400},'case '+index)
  }
  assert.deepEqual(f.files(),[])
  assert.equal(f.view().turns.length,0)
  assert.equal(f.calls.length,0)
  const only=f.action('send',{text:'',pictures:[pngData]})
  const limit=f.action('send',{text:'整 5 MiB',pictures:[atLimit.toString('base64')]})
  const view=await f.settle()
  assert.equal(view.turns.find(row=>row.id===only.id).input,'')
  assert.equal(view.turns.find(row=>row.id===only.id).status,'completed')
  assert.equal(view.turns.find(row=>row.id===limit.id).status,'completed')
  assert.equal(f.calls[0].last.text,'')
  assert.equal(f.calls[1].last.images[0].data,atLimit.toString('base64'))
  assert.equal(f.files().length,2)
})

test('a model without confirmed image input refuses pictures, queues nothing and stores nothing',async t=>{
  const f=fixture(t)
  f.configure({model:'text'})
  assert.equal(f.lead().imageInput,false)
  assert.throws(()=>f.action('send',{text:'看图',pictures:[pngData]}),
    {status:409,message:/未确认支持图片输入/u})
  assert.deepEqual(f.files(),[])
  assert.equal(f.view().turns.length,0)
  assert.equal(f.calls.length,0)
  // The same channel still sends ordinary text.
  f.action('send',{text:'只发文字'})
  await f.settle()
  assert.equal(f.calls.length,1)
  assert.equal(f.calls[0].last.type,'text')
  // A model whose catalog omits the capability is treated the same way.
  f.configure({model:'vision'})
  f.catalog([{id:'vision',label:'Vision'}])
  assert.equal(f.lead().imageInput,false)
  assert.throws(()=>f.action('send',{text:'看图',pictures:[pngData]}),{status:409})
  assert.equal(f.calls.length,1)
})

test('image messages cannot follow a model change, be retried on it, or be discussed as a clarification',async t=>{
  const f=fixture(t)
  const release=f.hold('先占住')
  f.action('send',{text:'先占住'})
  await f.settle()
  f.action('send',{text:'排队的图片',pictures:[pngData]})
  await f.settle()
  assert.throws(()=>f.configure({model:'text'}),{status:409,message:/队列中有带图片的消息/u})
  release()
  await f.settle()
  f.fail('失败的图片轮')
  const failed=f.action('send',{text:'失败的图片轮',pictures:[pngData]})
  const view=await f.settle()
  assert.equal(view.turns.find(row=>row.id===failed.id).status,'failed')
  // With no image message queued the change is allowed, but the failed image
  // turn cannot be retried on a model that does not confirm image input.
  f.configure({model:'text'})
  assert.throws(()=>f.action('retryTurn',{id:failed.id,confirm:true}),{status:409,message:/附带图片/u})
  assert.equal(f.calls.length,3)
  // Discussion turns are text only.
  f.configure({model:'vision'})
  for(const fields of [{text:'/in-your-own-words 先复述'},{text:'找术语',clarification:'reframe'}]) {
    assert.throws(()=>f.action('send',{...fields,pictures:[pngData]}),{status:400,message:/讨论/u})
  }
  assert.equal(f.files().length,2)
})

test('a failed image turn can be retried with the same stored image',async t=>{
  const f=fixture(t)
  f.fail('会失败的一轮')
  const sent=f.action('send',{text:'会失败的一轮',pictures:[pngData]})
  let view=await f.settle()
  assert.equal(view.turns.find(row=>row.id===sent.id).status,'failed')
  assert.equal(view.turns.find(row=>row.id===sent.id).error.code,'incomplete_response')
  assert.equal(f.calls.length,1)
  f.fail('会失败的一轮',false)
  const retried=f.action('retryTurn',{id:sent.id,confirm:true})
  view=await f.settle()
  assert.equal(view.turns.find(row=>row.id===retried.id).status,'completed')
  assert.equal(view.turns.find(row=>row.id===retried.id).retryOf,sent.id)
  assert.equal(f.calls.length,2)
  assert.equal(f.calls[1].last.type,'image')
  assert.ok(Buffer.from(f.calls[1].last.images[0].data,'base64').equals(png))
  // The retry reuses the stored file instead of writing a second copy.
  assert.equal(f.files().length,1)
})

test('a missing or altered image fails the turn instead of sending text only',async t=>{
  const f=fixture(t)
  const release=f.hold('占位')
  f.action('send',{text:'占位'})
  await f.settle()
  const altered=f.action('send',{text:'被改写的图片',pictures:[pngData]})
  const missing=f.action('send',{text:'丢失的图片',pictures:[pngData]})
  await f.settle()
  const [first]=f.store.lead.images(altered.id)
  const [second]=f.store.lead.images(missing.id)
  writeFileSync(join(f.home,first),Buffer.from(bluePng,'base64'))
  rmSync(join(f.home,second))
  release()
  const view=await f.settle()
  for(const id of [altered.id,missing.id]) {
    const turn=view.turns.find(row=>row.id===id)
    assert.equal(turn.status,'failed')
    assert.equal(turn.error.code,'image_unavailable')
  }
  // The model only ever saw the placeholder turn.
  assert.deepEqual(f.calls.map(call=>call.last.text),['占位'])
})

test('images stay inside their own project, turn and media URL',async t=>{
  const f=fixture(t)
  const sent=f.action('send',{text:'甲的图片',pictures:[pngData]})
  await f.settle()
  const names=f.store.lead.images(sent.id)
  assert.equal(names.length,1)
  const other=f.store.action(readRequest({type:'createProject',requestId:randomUUID(),name:'Other',path:f.home})).id
  const requestId=randomUUID()
  // Another project cannot claim this turn or its images.
  assert.throws(()=>f.runtime.action({type:'retryTurn',id:sent.id,confirm:true,projectId:other,version:0,requestId}),{status:409})
  f.runtime.action({type:'configure',projectId:other,version:0,expectedOwner:null,consent:true,config:f.config,requestId:randomUUID()})
  f.runtime.action({type:'send',projectId:other,version:1,requestId:randomUUID(),text:'乙的文字'})
  await f.settle()
  assert.equal(f.calls.length,2)
  assert.ok(f.calls[1].messages.every(message=>message.type!=='image'))
  assert.equal(f.store.lead.view(other).turns.length,1)
  assert.ok(!f.store.lead.view(other).turns.some(row=>row.id===sent.id))
  assert.deepEqual(f.store.lead.images(f.store.lead.view(other).turns[0].id),[])
  // The browser only gets an opaque URL bound to this project and turn.
  const media=createMedia(undefined,f.home,f.store.lead.viewImage)
  const [own]=media.turnAttachments(f.projectId,sent.id,names)
  assert.match(own.url,/^\/api\/media\/[0-9a-f]{64}$/u)
  assert.deepEqual(own.alt,'粘贴的图片')
  media.invalidate()
  assert.ok((await media.read(own.url)).bytes.equals(png))
  const [foreign]=media.turnAttachments(other,sent.id,names)
  await assert.rejects(media.read(foreign.url),{status:404})
  await assert.rejects(media.read('/api/media/'+'0'.repeat(64)),{status:404})
  assert.deepEqual(media.turnAttachments(f.projectId,sent.id,['../../etc/passwd','paste-x.png']),[])
})

test('PNG, JPEG, GIF and WebP reach the chosen model once each',async t=>{
  const f=fixture(t)
  f.action('send',{text:'单轮去重',pictures:[pngData,jpegData,pngData,gifData]})
  await f.settle()
  f.action('send',{text:'WebP',pictures:[webpData]})
  await f.settle()
  assert.deepEqual(f.calls.map(call=>call.last.images.map(image=>[image.mime,image.data])),[
    [['image/png',pngData],['image/jpeg',jpegData],['image/gif',gifData]],[['image/webp',webpData]],
  ])
  assert.equal(f.files().length,4)
})

test('recovering a committed receipt never resends its images after a model change',async t=>{
  const f=fixture(t)
  const fields={text:'本机已接受，浏览器断线',version:f.lead().version,pictures:[pngData],requestId:randomUUID()}
  const first=f.action('send',fields)
  await f.settle()
  f.configure({model:'text'})
  assert.deepEqual(f.action('send',fields),first)
  await f.settle()
  assert.equal(f.calls.length,1)
  assert.equal(f.files().length,1)
})

test('the loopback API accepts a full-size screenshot, sends its bytes to Responses, and serves scoped history',async t=>{
  const home=mkdtempSync(join(tmpdir(),'threads-image-http-'))
  const profileId=randomUUID()
  const requests=[]
  const adapter=new OpenRouterProvider(async()=>'synthetic-vision-token',{fetch:async(url,init)=>{
    if(url.endsWith('/models')) return Response.json({data:[{
      id:'vision',architecture:{input_modalities:['text','image'],output_modalities:['text']}
    }]})
    requests.push(JSON.parse(init.body))
    const completion={type:'response.completed',response:{id:'synthetic-response',status:'completed',model:'vision',
      output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'Checked the image.'}]}]}}
    return new Response('data: '+JSON.stringify(completion)+'\n\n',{headers:{'Content-Type':'text/event-stream'}})
  }})
  const models=await adapter.listModels(profileId)
  const app=createWorkbenchServer(home,join(home,'unused-codex.sock'),{dir:join(home,'empty-claude')},
    {claudeProjects:join(home,'empty-claude-history'),antigravityBrain:join(home,'empty-agy-history')},
    async()=>assert.fail('a member process was started'),undefined,()=>({
      state:()=>({accounts:[{provider,profileId,canInfer:true,status:'ready',models}]}),
      provider:(name,profile)=>name===provider && profile===profileId?adapter:undefined,
      close() {},
    }))
  t.after(async()=>{
    const closed=once(app.server,'close')
    app.close()
    await closed
    rmSync(home,{recursive:true,force:true})
  })
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const origin='http://127.0.0.1:'+app.server.address().port
  const get=path=>fetch(origin+path)
  const state=async()=>await (await get('/api/state')).json()
  const post=(path,body,from=origin)=>fetch(origin+path,{method:'POST',
    headers:{Origin:from,'Content-Type':'application/json'},
    body:JSON.stringify({requestId:randomUUID(),...body})})
  assert.equal((await get('/compose-images.js')).status,200)
  await get('/api/lead/accounts')
  const [project]=(await state()).projects
  const projectId=project.id
  const config={provider,profileId,model:'vision',effort:'default',policy:'confirm',maxParallel:1,agents:['codex-cli'],
    shareReports:false,shareMembers:false}
  const configured=await post('/api/lead',{type:'configure',projectId,version:0,expectedOwner:null,config,consent:true})
  assert.equal(configured.status,200)
  const encoded=atLimit.toString('base64')
  const send={type:'send',projectId,version:1,text:'',pictures:[encoded]}
  assert.equal((await post('/api/lead/images',send,'http://127.0.0.1:1')).status,403)
  assert.equal((await post('/api/lead',send)).status,413)
  assert.equal((await post('/api/lead/images',{type:'send',projectId,version:1,text:'No attachment'})).status,400)
  const response=await post('/api/lead/images',send)
  assert.equal(response.status,200)
  const {id}=await response.json()
  const deadline=Date.now()+3000
  let turn
  while(Date.now()<deadline) {
    const [current]=(await state()).projects
    turn=current.coordination.turns.find(row=>row.id===id)
    if(turn?.status==='completed') break
    await pause(20)
  }
  assert.equal(turn?.status,'completed')
  assert.equal(requests.length,1)
  assert.equal(requests[0].input.at(-1).content[0].image_url,'data:image/png;base64,'+encoded)
  assert.equal(turn.input,'')
  const [{url}]=turn.attachments
  assert.match(url,/^\/api\/media\/[a-f0-9]{64}$/u)
  assert.ok(!JSON.stringify(turn).includes(encoded.slice(0,32)))
  assert.ok(!JSON.stringify(turn).includes('paste-'))
  const image=await get(url)
  assert.equal(image.headers.get('content-type'),'image/png')
  assert.equal(image.headers.get('cache-control'),'no-store')
  assert.ok(Buffer.from(await image.arrayBuffer()).equals(atLimit))

  assert.equal((await post('/api/action',{type:'deleteProject',projectId,name:project.name})).status,200)
  assert.equal((await get(url)).status,404)
})

test('a screenshot grants the chosen model image access, not automatic disclosure of its derived task',async t=>{
  const f=fixture(t)
  f.configure({policy:'auto'})
  f.action('send',{text:'安排截图中的任务',pictures:[pngData]})
  const {orders}=await f.settle()
  assert.equal(orders.length,1)
  assert.equal(orders[0].status,'suggested')
  assert.match(orders[0].dispatchText,/Check text from a screenshot/)
  assert.ok(!JSON.stringify(orders).includes(pngData))
  assert.equal(f.store.state().projects[0].threads.length,0)
  assert.throws(()=>f.action('approve',{ids:[orders[0].id]}),{status:409})
})
