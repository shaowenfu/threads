import assert from 'node:assert/strict'
import {jpegData,png,pngData,pngWithSize} from './fixtures/pasted-images.mjs'
import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import {CodexSubscriptionProvider,OpenRouterProvider} from '../packages/adapters/src/responses-provider.ts'
import {ProviderError,failure} from '../packages/adapters/src/model-provider.ts'
import {responsesStream} from '../packages/adapters/src/responses-stream.ts'

const id='fixture/m'
function message(text) { return {type:'message',role:'assistant',content:[{type:'output_text',text}]} }
const complete=(output=[message('两个进行中，三个完成')],extra={})=>({type:'response.completed',
  response:{status:'completed',id:'resp_1',model:id,output,...extra}})
const call={type:'function_call',call_id:'call_1',name:'get_project_status',id:'item_1',arguments:'{"projectId":"演示"}'}
const added={type:'response.output_item.added',output_index:1,item:{...call,arguments:''}}
const fragment=delta=>({type:'response.function_call_arguments.delta',item_id:'item_1',output_index:1,delta})
const itemDone={type:'response.output_item.done',output_index:1,item:call}
const frame=row=>typeof row==='string'?row:'data: '+JSON.stringify(row)+'\r\n\r\n'
function stream(events,split=false,headers={}) {
  const bytes=new TextEncoder().encode(events.map(frame).join(''))
  return new Response(split?new ReadableStream({start(c){for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close()}}):bytes,
    {headers:{'content-type':'text/event-stream','x-request-id':'request-0',...headers}})
}
function fixture(responses,Provider=CodexSubscriptionProvider,token) {
  const calls=[],access=[]
  const service=new Provider(async profile=>{access.push(profile);return token??'synthetic-'+profile},{fetch:async(url,options)=>{
    assert.equal(options.redirect,'error')
    if (url.endsWith('/models')) {
      assert.equal(options.method,'GET')
      return Response.json(Provider===OpenRouterProvider?{data:[{id,name:'Example'}]}:
        {models:[{slug:'invisible',visibility:'hide'},{slug:id,visibility:'list',display_name:'Example'}]})
    }
    calls.push({url,body:JSON.parse(options.body),headers:options.headers})
    const result=responses.shift()
    if (result instanceof Error) throw result
    return result
  }})
  const send=async (opts={})=>Array.fromAsync(service.streamTurn({
    profileId:'profile',conversationId:'conversation',requestId:randomUUID(),model:id,
    instructions:'Only read status',messages:[{type:'text',role:'user',text:'进度'}],
    tools:[{name:call.name,description:'仅查询',inputSchema:{type:'object'}}],signal:new AbortController().signal,...opts}))
  return {service,calls,send,access}
}

for (const Provider of [CodexSubscriptionProvider,OpenRouterProvider]) {
  test(Provider.name+' only uses the selected catalog, waits for completion and replays opaque items in order',async()=>{
    const item={type:'reasoning',id:'opaque',encrypted_content:'INTERNAL',summary:[]}
    const {service,calls,send}=fixture([stream([': keepalive\n\n',added,fragment('{"project'),fragment('Id":"演示"}'),
      {type:'response.function_call_arguments.done',arguments:call.arguments,output_index:1,item_id:call.id},
      itemDone,complete([item,call]),complete([item,call])],true),
      stream([{type:'response.output_text.delta',delta:'两个进行中，三个完成'},complete(undefined,
        {usage:{input_tokens:23,output_tokens:10,input_tokens_details:{cached_tokens:2},output_tokens_details:{reasoning_tokens:1}}})],true)],Provider)
    assert.equal((await send())[0].error.code,'model_unavailable')
    assert.deepEqual(await service.listModels('profile'),[{id,label:'Example'}])
    assert.equal((await send({model:'invisible'}))[0].error.code,'model_unavailable')
    const first=await send()
    assert.equal(first.length,1)
    assert.equal(first[0].type,'completed')
    assert.deepEqual(first[0].toolCalls,[{name:call.name,callId:call.call_id,arguments:call.arguments}])
    assert.equal(first[0].usage,undefined)
    assert.ok(!JSON.stringify(first).includes('INTERNAL'))
    const expected=Provider===OpenRouterProvider?'https://openrouter.ai/api/v1':'https://api.openai.com/v1'
    assert.equal(calls[0].url,expected+'/responses')
    assert.equal(calls[0].body.stream,true)
    assert.equal(calls[0].body.store,false)
    assert.equal(calls[0].headers.Authorization,'Bearer synthetic-profile')
    assert.ok(!('previous_response_id' in calls[0].body))
    if (Provider===OpenRouterProvider) assert.equal(calls[0].body.provider.allow_fallbacks,false)
    const messages=[{type:'text',role:'user',text:'进度'},{type:'continuation',ref:first[0].continuation},
      {type:'tool_result',callId:'call_1',output:'{"active":2,"completed":3}'}]
    await service.listModels('other')
    for (const options of [{conversationId:'wrong'},{profileId:'other'},{messages:messages.slice(0,-1)}]) {
      assert.equal((await send({messages,...options}))[0].error.code,'protocol_error')
    }
    const second=await send({messages})
    assert.equal(second[0].type,'text_delta')
    assert.equal(second[1].text,'两个进行中，三个完成')
    assert.equal(second[1].requestId,'request-0')
    assert.deepEqual(second[1].usage,{inputTokens:23,outputTokens:10,cachedTokens:2,reasoningTokens:1})
    assert.deepEqual(calls[1].body.input,[{role:'user',content:'进度'},item,call,
      {type:'function_call_output',call_id:'call_1',output:'{"active":2,"completed":3}'}])
    assert.equal(calls.length,2)
  })
}

test('truncated, malformed and conflicting calls are never executable, no automatic POST replay',async()=>{
  const invalid=[
    [added,fragment('incomplete')],[added,'data: [DONE]\n\n'],
    [added,{type:'response.failed',response:{error:{message:'PRIVATE'}}}],
    [added,{type:'response.incomplete'}],['data: {broken}\n\n'],[complete([{...call,call_id:undefined}])],
    [complete([call,call])],[added,complete()],[added,fragment('mismatch'),itemDone,complete([message(''),call])],
    [added,fragment(call.arguments),itemDone,complete([message(''),{...call,name:'archive'}])],
    [{type:'response.created',response:{id:'a'}},complete()],[complete(undefined,{status:'incomplete'})],
    [{type:'response.output_text.delta',delta:'partial'},complete()]
  ]
  const {calls,service,send}=fixture(invalid.map(rows=>stream(rows)))
  await service.listModels('profile')
  for (const [index] of invalid.entries()) {
    const events=await send()
    assert.equal(events.at(-1).type,'failed','sample '+index)
    assert.ok(!JSON.stringify(events).includes('PRIVATE'))
    assert.ok(!events.some(e=>e.type==='completed'))
    assert.equal(calls.length,index+1)
  }
})

test('abort during a stalled read releases the stream without waiting for another byte',async()=>{
  const abort=new AbortController()
  let cancelled=false
  const body=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(frame(added)))},cancel(){cancelled=true}})
  const {send,service}=fixture([new Response(body)])
  await service.listModels('profile')
  const result=send({signal:abort.signal})
  await new Promise(resolve=>setImmediate(resolve))
  abort.abort()
  assert.equal((await result)[0].error.code,'cancelled')
  assert.ok(cancelled)
})

test('HTTP and in-stream admission errors stay redacted, quotas pause the affected profile only',async()=>{
  const {send,service,calls}=fixture([Response.json({error:{message:'PRIVATE'}},{status:429,headers:{'Retry-After':'5'}}),
    Response.json({error:{message:'PRIVATE'}},{status:403}),new Error('PRIVATE'),
    stream([{type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded',message:'PRIVATE'}}}]),
    stream([complete()])])
  await service.listModels('profile')
  await service.listModels('other')
  for (const code of ['rate_limited','auth_rejected','delivery_unknown','subscription_sharing_usage_limit_exceeded','subscription_sharing_usage_limit_exceeded']) {
    const [event]=await send()
    assert.equal(event.error.code,code)
    assert.ok(!JSON.stringify(event).includes('PRIVATE'))
    if (code==='rate_limited') assert.equal(event.error.retryAfterMs,5000)
  }
  assert.equal(calls.length,4)
  assert.equal((await send({profileId:'other'}))[0].type,'completed')
})

test('opaque continuations count serialized characters and oversized inputs never request access',async()=>{
  const item={type:'reasoning',id:'opaque',encrypted_content:'PRIVATE'+'x'.repeat(200_000)}
  const output=[item,call]
  const {service,send,calls,access}=fixture([stream([complete(output)])])
  await service.listModels('profile')
  const [first]=await send()
  assert.equal(first.opaqueCharacters,JSON.stringify(output).length)
  assert.doesNotMatch(JSON.stringify(first),/PRIVATE/u)
  for (const options of [
    {messages:[{type:'continuation',ref:first.continuation},{type:'tool_result',callId:call.call_id,output:'{}'}]},
    {messages:[{type:'text',role:'user',text:'"'.repeat(54_000)}]},
    {instructions:'中'.repeat(180_000)},
    {tools:[{name:'inspect',description:'x'.repeat(512*1024),inputSchema:{}}]},
  ]) {
    const [error]=await send(options)
    assert.equal(error.error.code,'budget_exhausted')
  }
  assert.equal(access.length,2)
  assert.equal(calls.length,1)
})

test('input and body limits are inclusive and count JSON syntax and UTF-8 bytes respectively',async()=>{
  const {service,send,calls,access}=fixture([stream([complete()]),stream([complete()])])
  await service.listModels('profile')
  const empty=JSON.stringify([{role:'user',content:''}]).length
  const messages=[{type:'text',role:'user',text:'界'.repeat(108_000-empty)}]
  assert.equal((await send({messages,instructions:''}))[0].type,'completed')
  const space=512*1024-Buffer.byteLength(JSON.stringify(calls[0].body))
  assert.equal((await send({messages,instructions:'a'.repeat(space)}))[0].type,'completed')
  assert.equal((await send({messages,instructions:'a'.repeat(space+1)}))[0].error.code,'budget_exhausted')
  messages[0].text+='x'
  assert.equal((await send({messages}))[0].error.code,'budget_exhausted')
  assert.equal(access.length,3)
  assert.equal(calls.length,2)
})

test('catalog reader stops a never-ending response at its byte cap and cancels stalled reads',async()=>{
  let cancelled=0,pulls=0
  const block=new Uint8Array(1024*1024).fill(32)
  const unlimited=new ReadableStream({pull(c){pulls++;c.enqueue(block)},cancel(){cancelled++}})
  const waiting=new ReadableStream({cancel(){cancelled++}})
  const streams=[unlimited,waiting]
  const provider=new CodexSubscriptionProvider(async()=>'fake',{fetch:async()=>new Response(streams.shift())})
  await assert.rejects(provider.listModels('profile'),e=>e.detail.code==='protocol_error')
  assert.equal(cancelled,1)
  assert.ok(pulls<=18)
  const ctl=new AbortController()
  const active=provider.listModels('profile',ctl.signal)
  await new Promise(resolve=>setImmediate(resolve))
  ctl.abort()
  await assert.rejects(active,e=>e.detail.code==='cancelled')
  assert.equal(cancelled,2)
})

test('tool identity, output index and argument fragments must agree through the final item',async()=>{
  const end=item=>complete([message(''),item])
  const samples=[
    [added,end({...call,id:undefined})],
    [added,{...itemDone,item:{...call,id:undefined}},end(call)],
    [added,{...itemDone,item_id:'different'},end(call)],
    [added,end({...call,id:'different'})],
    [added,fragment(''),end(call)],
    [added,{...fragment(call.arguments),item_id:'different'},end(call)],
    [{...added,item:{...call,arguments:'wrong'}},end(call)],
    [added,{...itemDone,item:message('replaced')},end(call)],
    [{...added,item:message('not a function')},end(call)],
    [complete([call,{...call,call_id:'second'}])],
    [added,itemDone,fragment('extra'),end(call)],
  ]
  const {service,send}=fixture(samples.map(events=>stream(events)))
  await service.listModels('profile')
  for (const [index] of samples.entries()) {
    const result=await send()
    assert.equal(result.at(-1).error?.code,'protocol_error','case '+index)
    assert.ok(!result.some(e=>e.type==='completed'))
  }
})

test('untrusted failure details never override an allowlisted UI error',async()=>{
  const untrusted={code:'PRIVATE',message:'PRIVATE',requestId:'Bearer PRIVATE',raw:'PRIVATE'}
  const mapped=failure(new ProviderError('auth_rejected',untrusted))
  assert.equal(mapped.code,'auth_rejected')
  assert.doesNotMatch(JSON.stringify(mapped),/PRIVATE/u)
  const {service,send}=fixture([stream([{type:'response.failed',response:{error:{
    code:'subscription_sharing_invalid_user',message:'PRIVATE',requestId:'PRIVATE',
  }}}])])
  await service.listModels('profile')
  const [event]=await send()
  assert.equal(event.error.code,'auth_rejected')
  assert.doesNotMatch(JSON.stringify(event),/PRIVATE/u)
})

const echoedKey='sk-or-v1-synthetic-output-echo'
const textDelta=delta=>({type:'response.output_text.delta',delta})
const summaryDelta=delta=>({type:'response.reasoning_summary_text.delta',delta})
const newSignal=()=>new AbortController().signal

test('Responses completes mixed text and refusal streams and refusal-only streams',async()=>{
  const itemId='item_refusal'
  const plain='已核对。', refusal='无法提供额外内容。'
  const refusalDelta=(delta,content_index)=>({type:'response.refusal.delta',output_index:0,item_id:itemId,content_index,delta})
  const terminal=(content)=>complete([{id:itemId,type:'message',status:'completed',role:'assistant',content}])
  const refused={type:'refusal',refusal}
  const mixed=terminal([{type:'output_text',text:plain,annotations:[]},refused])
  const mixedDeltas=[{...textDelta(plain),output_index:0,item_id:itemId,content_index:0},
    refusalDelta('无法提供',1),refusalDelta('额外内容。',1)]
  const {service,send}=fixture([
    stream([...mixedDeltas,mixed],true),
    stream([refusalDelta(refusal,0),terminal([refused])],true),
    stream([mixedDeltas[0],refusalDelta('与终态不一致。',1),mixed]),
  ])
  await service.listModels('profile')
  for(const text of [plain+refusal,refusal]) {
    const events=await send()
    assert.equal(events.filter(event=>event.type==='text_delta').map(event=>event.text).join(''),text)
    assert.equal(events.at(-1).type,'completed')
    assert.equal(events.at(-1).text,text)
    assert.deepEqual(events.at(-1).toolCalls,[])
  }
  const mismatch=(await send()).at(-1)
  assert.equal(mismatch.type,'failed')
  assert.equal(mismatch.error.code,'protocol_error')
})

test('streaming withholds split credential echoes from public text and summaries',async()=>{
  const first=echoedKey.slice(0,12), last=echoedKey.slice(12)
  for (const frames of [
    [textDelta('Safe '+first),textDelta(last),complete([message('Safe '+echoedKey)])],
    [textDelta('Safe '+first),summaryDelta('Unrelated'),textDelta(last)],
    [summaryDelta('Safe '+first),summaryDelta(last),complete()],
    [textDelta('Safe '+first),summaryDelta(last)],
    [textDelta('Safe '+first),{type:'response.refusal.delta',delta:last}],
  ]) {
    const events=[]
    await assert.rejects(async()=>{
      for await (const event of responsesStream(stream(frames,true),newSignal(),echoedKey)) events.push(event)
    },e=>e instanceof ProviderError && e.detail.code==='protocol_error' && !String(e).includes(echoedKey))
    assert.equal(events[0].text,'Safe ')
    assert.ok(!JSON.stringify(events).includes(first))
    assert.ok(!JSON.stringify(events).includes(last))
  }
  await assert.rejects(responsesStream(stream([textDelta('Safe '+echoedKey)]),newSignal(),echoedKey).next(),
    e=>e instanceof ProviderError && e.detail.code==='protocol_error' && !String(e).includes(echoedKey))
})

test('prefix withholding releases normal text and forwards only the public reasoning summary',async()=>{
  const prefix=echoedKey.slice(0,12)
  const text='Safe '+prefix+' is a prefix. Final '+prefix
  const events=await Array.fromAsync(responsesStream(stream([
    textDelta('Safe '+prefix),
    {type:'response.reasoning_text.delta',delta:'HIDDEN_REASONING'},
    summaryDelta('Public summary'),
    textDelta(' is a prefix. Final '+prefix),complete([message(text)])
  ]),newSignal(),echoedKey))
  assert.equal(events.filter(e=>e.type==='text_delta').map(e=>e.text).join(''),text)
  assert.equal(events.at(-1).text,text)
  assert.deepEqual(events.find(e=>e.type==='summary_delta'),{type:'summary_delta',text:'Public summary'})
  assert.ok(!JSON.stringify(events).includes('HIDDEN_REASONING'))
})

test('response and tool metadata plus split and escaped arguments cannot carry the credential',async()=>{
  const escapedArgs='{"projectId":"\\u0073'+echoedKey.slice(1)+'"}'
  const escapedCall={...call,arguments:escapedArgs}
  const nestedSecret={private:{[echoedKey]:true}}
  for (const frames of [
    [{type:'response.created',response:{id:'resp_'+echoedKey}},complete()],
    [complete(undefined,{id:'resp_'+echoedKey})],
    [complete(undefined,{model:'fixture/'+echoedKey})],
    [complete([message(echoedKey.slice(0,12)),message(echoedKey.slice(12))])],
    [complete([{...call,id:'item_'+echoedKey}])],
    [complete([{...call,call_id:'call_'+echoedKey}])],
    [complete([{...call,name:echoedKey}])],
    [complete([{...call,metadata:nestedSecret}])],
    [complete([message('Safe'),{type:'reasoning',encrypted_content:echoedKey}])],
    [added,fragment(escapedArgs.slice(0,25)),fragment(escapedArgs.slice(25)),
      {...itemDone,item:escapedCall},complete([message(''),escapedCall])],
  ]) {
    const events=[]
    await assert.rejects(async()=>{
      for await (const event of responsesStream(stream(frames),newSignal(),echoedKey)) events.push(event)
    },e=>e instanceof ProviderError && e.detail.code==='protocol_error' && !String(e).includes(echoedKey))
    assert.deepEqual(events,[])
  }
})

test('a credential-shaped correlation header is omitted from success and fixed failure metadata',async()=>{
  const headers={'x-request-id':'req_'+echoedKey}
  const events=await Array.fromAsync(responsesStream(stream([complete()],false,headers),newSignal(),echoedKey))
  assert.equal(events[0].type,'complete')
  assert.equal(events[0].requestId,undefined)
  for (const frame of [
    {type:'error',error:{code:echoedKey,message:'PRIVATE '+echoedKey,requestId:echoedKey}},
    {type:'response.failed',response:{error:{code:echoedKey,message:echoedKey}}},
    complete(undefined,{error:{code:echoedKey,message:echoedKey}}),
  ]) {
    await assert.rejects(Array.fromAsync(responsesStream(stream([frame],false,headers),newSignal(),echoedKey)),e=>{
      assert.deepEqual(e.detail,failure({},'upstream_unavailable'))
      assert.ok(!String(e).includes(echoedKey))
      return true
    })
  }
  const readError=new Response(new ReadableStream({start(controller){controller.error(Error(echoedKey))}}))
  await assert.rejects(Array.fromAsync(responsesStream(readError,newSignal(),echoedKey)),e=>{
    assert.deepEqual(e.detail,failure({},'delivery_unknown'))
    assert.ok(!String(e).includes(echoedKey))
    return true
  })
  const [short]=await Array.fromAsync(responsesStream(stream([complete([message('use a fake token for tests')])]),newSignal(),'fake'))
  assert.equal(short.type,'complete')
})

test('the provider blocks echoes of the exact credential sent with the synthetic request',async()=>{
  const headers={'x-request-id':'req_'+echoedKey}
  const {service,calls,send}=fixture([
    stream([complete()],false,headers),
    stream([complete(undefined,{id:echoedKey})]),
    Response.json({error:{code:'unknown',message:echoedKey}},{status:500,headers}),
  ],OpenRouterProvider,echoedKey)
  await service.listModels('profile')
  const [done]=await send()
  assert.equal(done.type,'completed')
  assert.equal(done.requestId,undefined)
  assert.deepEqual((await send()).map(event=>event.error),[failure({},'protocol_error')])
  const [remoteFailure]=await send()
  assert.deepEqual(remoteFailure.error,{...failure({},'delivery_unknown'),httpStatus:500})
  assert.equal(calls.length,3)
  assert.ok(calls.every(call=>call.headers.Authorization==='Bearer '+echoedKey))
})

test('OpenRouter selects Responses text models with tools, accepts floating aliases and preserves effort',async()=>{
  const alias='~sample/team-latest:demo'
  const rows=[
    {id:alias,name:'Example',endpoints:['/api/v1/responses'],supported_parameters:['reasoning','tools'],
      architecture:{input_modalities:['text'],output_modalities:['text']},
      reasoning:{supported_efforts:['max','high','max','none','bad level']}},
    {id:'chat-only',endpoints:['/api/v1/chat/completions']},
    {id:'no-tools',supported_parameters:['temperature']},
    {id:'no-text-input',architecture:{input_modalities:['audio']}},
    {id:'no-text-output',architecture:{output_modalities:['image']}},
    {id:'malformed',endpoints:'invalid'},
    {id:'alias~not-leading'},{id:'~'},{id:'~~'},{id:'~'+'x'.repeat(200)},
    {id:'legacy/no-fields'}
  ]
  const posted=[]
  const service=new OpenRouterProvider(async()=>'synthetic-only-key',{fetch:async(url,init)=>{
    if(url.endsWith('/models')) return Response.json({data:rows})
    const body=JSON.parse(init.body)
    posted.push(body)
    return stream([complete(undefined,{model:body.model})])
  }})
  assert.deepEqual(await service.listModels('profile'),[
    {id:alias,label:'Example',efforts:['max','high','none']},{id:'legacy/no-fields',label:'legacy/no-fields'}
  ])
  const send=(model,effort)=>Array.fromAsync(service.streamTurn({
    profileId:'profile',model,effort,requestId:randomUUID(),conversationId:'fixture',
    messages:[{type:'text',role:'user',text:'Synthetic review'}],tools:[],instructions:'Reply in text.',
    signal:new AbortController().signal
  }))
  assert.equal((await send('no-tools','default'))[0].error.code,'model_unavailable')
  assert.equal((await send(alias,'medium'))[0].error.code,'model_unavailable')
  assert.equal((await send(alias,'max'))[0].actualModel,alias)
  assert.equal(posted.length,1)
  assert.deepEqual(posted[0].reasoning,{effort:'max'})
  assert.deepEqual(posted[0].provider,{require_parameters:true,allow_fallbacks:false})
})

const imageCatalog=[
  {id:'vision',name:'Vision',architecture:{input_modalities:['text','image'],output_modalities:['text']}},
  {id:'text-only',name:'Text only',architecture:{input_modalities:['text'],output_modalities:['text']}},
  {id:'unlisted'}
]
function imageService() {
  const posted=[]
  const service=new OpenRouterProvider(async()=>'synthetic-only-key',{fetch:async(url,init)=>{
    if(url.endsWith('/models')) return Response.json({data:imageCatalog})
    const body=JSON.parse(init.body)
    posted.push({body,bytes:Buffer.byteLength(init.body)})
    return stream([complete(undefined,{model:body.model})])
  }})
  const send=(model,messages)=>Array.fromAsync(service.streamTurn({
    profileId:'profile',model,requestId:randomUUID(),conversationId:'fixture',
    messages,tools:[],instructions:'Reply in text.',signal:new AbortController().signal
  }))
  return {service,posted,send}
}

test('pasted images reach the model as decodable image parts, never as a text placeholder',async()=>{
  const {service,posted,send}=imageService()
  // Only a catalog that names image input earns the capability.
  assert.deepEqual(await service.listModels('profile'),[
    {id:'vision',label:'Vision',imageInput:true},{id:'text-only',label:'Text only'},{id:'unlisted',label:'unlisted'}])
  const image={type:'image',role:'user',text:'看这张截图',images:[{mime:'image/png',data:pngData},{mime:'image/jpeg',data:jpegData}]}
  const [done]=await send('vision',[{type:'text',role:'user',text:'之前的问题'},
    {type:'text',role:'assistant',text:'之前的回答'},image])
  assert.equal(done.type,'completed')
  assert.equal(posted.length,1)
  assert.deepEqual(posted[0].body.input.slice(0,2),[{role:'user',content:'之前的问题'},{role:'assistant',content:'之前的回答'}])
  const message=posted[0].body.input[2]
  assert.equal(message.role,'user')
  assert.deepEqual(message.content[0],{type:'input_text',text:'看这张截图'})
  assert.deepEqual(message.content.slice(1).map(part=>part.type),['input_image','input_image'])
  for(const [part,expected,mime] of [[message.content[1],png,'image/png'],[message.content[2],Buffer.from(jpegData,'base64'),'image/jpeg']]) {
    const url=part.image_url
    assert.ok(url.startsWith('data:'+mime+';base64,'),url.slice(0,30))
    assert.ok(Buffer.from(url.slice(url.indexOf(',')+1),'base64').equals(expected),'the model receives the pasted bytes')
  }
  // An image-only message has no text part at all.
  await send('vision',[{type:'image',role:'user',text:'',images:[{mime:'image/png',data:pngData}]}])
  assert.deepEqual(posted[1].body.input,[{role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,'+pngData}]}])
  // Text turns keep their original string content.
  await send('vision',[{type:'text',role:'user',text:'纯文字'}])
  assert.deepEqual(posted[2].body.input,[{role:'user',content:'纯文字'}])
  // A model without the confirmation is never asked, and nothing is sent for it.
  for(const model of ['text-only','unlisted']) {
    const [refused]=await send(model,[image])
    assert.equal(refused.type,'failed')
    assert.equal(refused.error.code,'image_input_unsupported')
  }
  assert.equal(posted.length,3)
})

test('a model request re-checks image content, media type, count and size before sending',async()=>{
  const {service,posted,send}=imageService()
  await service.listModels('profile')
  const oversized=pngWithSize(5*1024*1024+1)
  const atLimit=pngWithSize(5*1024*1024)
  const forged=[
    [{mime:'image/png',data:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')}],
    [{mime:'image/png',data:jpegData}],
    [{mime:'image/jpeg',data:pngData}],
    [{mime:'image/svg+xml',data:pngData}],
    [{mime:'image/png',data:pngData+' '}],
    [{mime:'image/png',data:pngData.slice(1)}],
    [{mime:'image/png',data:''}],
    [{mime:'image/png',data:pngData},{mime:'image/png',data:null}],
    Array.from({length:5},()=>({mime:'image/png',data:pngData})),
    [{mime:'image/png',data:oversized.toString('base64')}],
    [{mime:'image/png',data:atLimit.toString('base64')},{mime:'image/png',data:pngData}],
    []
  ]
  for(const [index,images] of forged.entries()) {
    const [event]=await send('vision',[{type:'image',role:'user',text:'x',images}])
    assert.equal(event.type,'failed','case '+index)
    assert.equal(event.error.code,'protocol_error','case '+index)
  }
  assert.equal(posted.length,0)
  // The limit is inclusive, and an image turn may exceed the text-only body cap.
  const [accepted]=await send('vision',[{type:'image',role:'user',text:'x',images:[{mime:'image/png',data:atLimit.toString('base64')}]}])
  assert.equal(accepted.type,'completed')
  assert.equal(posted.length,1)
  assert.ok(posted[0].bytes>512*1024 && posted[0].bytes<8*1024*1024)
  // The text budget still applies beside an image.
  const [overBudget]=await send('vision',[{type:'image',role:'user',text:'界'.repeat(108_000),images:[{mime:'image/png',data:pngData}]}])
  assert.equal(overBudget.error.code,'budget_exhausted')
  assert.equal(posted.length,1)
})

test('a subscription catalog without image confirmation never receives an image turn',async()=>{
  const {service,calls,send}=fixture([stream([complete()])])
  await service.listModels('profile')
  const [event]=await send({messages:[{type:'image',role:'user',text:'看图',images:[{mime:'image/png',data:pngData}]}]})
  assert.equal(event.error.code,'image_input_unsupported')
  assert.equal(calls.length,0)
})

test('the subscription adapter accepts a model with explicit image input',async()=>{
  const requests=[]
  const service=new CodexSubscriptionProvider(async()=>'fixture-subscription-token',{fetch:async(url,init)=>{
    if(url.endsWith('/models')) return Response.json({models:[
      {slug:id,visibility:'list',input_modalities:['text','image']}
    ]})
    requests.push(JSON.parse(init.body))
    return stream([complete()])
  }})
  assert.deepEqual(await service.listModels('profile'),[{id,label:id,imageInput:true}])
  const [result]=await Array.fromAsync(service.streamTurn({
    profileId:'profile',model:id,requestId:randomUUID(),conversationId:'fixture',instructions:'Reply.',tools:[],
    signal:new AbortController().signal,messages:[{type:'image',role:'user',text:'',images:[{mime:'image/png',data:pngData}]}]
  }))
  assert.equal(result.type,'completed')
  assert.deepEqual(requests[0].input,[{role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,'+pngData}]}])
})
