import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {codexRunner} from '../apps/web/src/codex-run.ts'
import {wakeQueuedDiscussion} from '../apps/web/src/codex-desktop.ts'

function fixture(t,options={}) {
  const path=mkdtempSync(join(tmpdir(),'threads-text-assistant-'))
  t.after(()=>rmSync(path,{recursive:true,force:true}))
  const threadId=randomUUID(),turnId=randomUUID()
  const text='Compare these two short descriptions.'
  const user={id:'u',type:'userMessage',content:[{type:'text',text}]}
  const final={id:'a',type:'agentMessage',phase:'final_answer',text:'The second description is clearer.'}
  const calls=[],identified=[],progress=[]
  let replies=0
  const connect=(_socket,work,observer)=>{
    function frame(method,params={},id) {
      observer.frame({method,params:{threadId,turnId,...params},id},()=>replies++)
    }
    return work(async(method,params)=>{
      calls.push({method,params})
      if (method==='model/list') return {data:[]}
      if (method==='account/rateLimits/read') return {ordinaryUsageAllowed:true}
      if (method==='thread/start') return {
        thread:{id:threadId,cwd:path,ephemeral:true,...options.thread},
        ...(options.profile?options.profile(params):{}),
        sandbox:{type:'readOnly',networkAccess:false,access:{type:'restricted',includePlatformDefaults:false,
          readableRoots:[path]},...options.sandbox}
      }
      if (method==='mcpServerStatus/list') {
        if(!params.threadId) return {data:[{name:'codex_apps'},{name:'example'}]}
        return options.mcp ? options.mcp(params) : {data:[]}
      }
      if (method==='turn/start') {
        const {beforeFinish,turnItems,startItems}=options
        beforeFinish?.(frame,{user,final,turnId})
        frame('item/completed',{item:{type:'agentMessage',phase:'commentary',text:'Undelivered commentary.'}})
        frame('turn/completed',{turn:{id:turnId,status:'completed',items:turnItems?.({user,final}) ?? [user,final]}})
        return {turn:{id:turnId,status:'inProgress',items:startItems ?? [user]}}
      }
      if (method==='turn/interrupt') {
        frame('turn/completed',{turn:{id:turnId,status:'interrupted'}})
        return {}
      }
      assert.fail('Unexpected RPC '+method)
    })
  }
  const runner=codexRunner(undefined,connect)
  const job={path,sessionId:'pending',resume:false,execution:'review',textOnly:true,model:'default',effort:'low',
    text,memberInstructions:'Private upstream job instructions'}
  return {
    path,text,calls,identified,progress,get replies(){return replies},
    run(overrides={},hooks={}) {
      return runner({...job,...overrides},(...args)=>progress.push(args),new AbortController().signal,id=>identified.push(id),hooks)
    }
  }
}

test('text assistant asks for the restricted ephemeral profile and returns only its verified final answer',async t=>{
  const f=fixture(t,{mcp:params=>params.cursor
    ? {data:[{runtimeStatus:'disabled',tools:{}}]} : {data:[],nextCursor:'older'}})
  assert.equal(await f.run(),'The second description is clearer.')
  assert.equal(f.identified.length,1)
  const start=f.calls.find(call=>call.method==='thread/start').params
  assert.equal(start.cwd,f.path)
  assert.equal(start.ephemeral,true)
  assert.equal(start.approvalPolicy,'never')
  assert.match(start.developerInstructions,/只依据本轮提供的问题/u)
  assert.doesNotMatch(start.developerInstructions,/Private upstream/u)
  assert.equal(start.dynamicTools,undefined)
  assert.deepEqual(start.config.permissions[start.permissions],{filesystem:{[f.path]:'read'},network:{enabled:false}})
  for (const feature of ['hooks','plugins','multi_agent','multi_agent_v2','apps','shell_tool','unified_exec','js_repl','code_mode']) {
    assert.equal(start.config.features[feature],false,feature)
  }
  assert.equal(start.config.web_search,'disabled')
  const native=f.calls.find(call=>call.method==='turn/start').params
  assert.deepEqual(native.input,[{type:'text',text:f.text,text_elements:[]}])
  assert.equal(native.effort,'low')
  const statuses=f.calls.filter(call=>call.method==='mcpServerStatus/list')
  assert.deepEqual(start.config.mcp_servers,{example:{enabled:false}})
  assert.equal(statuses.length,3)
  assert.equal(statuses[0].params.threadId,undefined)
  assert.equal(statuses[1].params.threadId,f.identified[0])
  assert.ok(!f.progress.some(([kind])=>kind==='commentary'))
})

test('text assistant rejects nonempty folders, resume and tool hooks before connecting',async t=>{
  const f=fixture(t)
  await assert.rejects(f.run({resume:true}),/临时文本助手/u)
  await assert.rejects(f.run({execution:'workspace'}),/临时文本助手/u)
  await assert.rejects(f.run({},{lookup:()=>({})}),/临时文本助手/u)
  await assert.rejects(f.run({},{delegate:()=>({})}),/临时文本助手/u)
  await assert.rejects(f.run({},{manage:()=>({})}),/临时文本助手/u)
  writeFileSync(join(f.path,'fixture.txt'),'private synthetic project content')
  await assert.rejects(f.run(),/临时文本助手/u)
  assert.deepEqual(f.calls,[])
})

test('text assistant fails closed if permissions, ephemeral status or MCP shutdown cannot be confirmed',async t=>{
  for (const options of [
    {sandbox:{networkAccess:true}},
    {sandbox:{access:{type:'restricted',includePlatformDefaults:true,readableRoots:[]}}},
    {thread:{ephemeral:false}},
    {mcp:()=>({data:[{runtimeStatus:'ready',tools:{fixture:{}}}]})},
    {mcp:()=>({data:[],nextCursor:'repeated'})},
    {mcp:()=>{throw Error('unsupported')}},
  ]) {
    const f=fixture(t,options)
    await assert.rejects(f.run(),/临时文本助手/u)
    assert.ok(!f.calls.some(call=>call.method==='turn/start'))
    assert.deepEqual(f.identified,[])
  }
})

test('text assistant suppresses any outcome after an unsafe early request, tool event or mixed input',async t=>{
  for (const options of [
    {beforeFinish:frame=>frame('item/tool/call',{tool:'threads_research',callId:'should-fail'},'request')},
    {beforeFinish:frame=>frame('item/started',{item:{type:'commandExecution'}})},
    {beforeFinish:frame=>frame('item/permissions/requestApproval',{turnId:undefined},'request')},
    {beforeFinish:frame=>frame('turn/started',{turnId:randomUUID()})},
    {startItems:[{type:'dynamicToolCall',tool:'threads_research'}]},
    {turnItems:({user,final})=>[user,{type:'fileChange'},final]},
    {turnItems:({user,final})=>[user,{type:'userMessage',content:[{type:'text',text:'Unrelated native input'}]},final]},
    {turnItems:({user,final})=>[user,{...final,phase:undefined}]},
  ]) {
    const f=fixture(t,options)
    await assert.rejects(f.run(),/临时文本助手/u)
    assert.equal(f.calls.filter(call=>call.method==='turn/interrupt').length,1)
    assert.equal(f.replies,0)
  }
})

test('newer clients must attest the exact one-use profile, clean workspace and no instruction files',async t=>{
  const profile=params=>({approvalPolicy:'never',activePermissionProfile:{id:params.permissions,extends:null},
    runtimeWorkspaceRoots:[params.cwd],instructionSources:[]})
  const sandbox={access:undefined}
  const f=fixture(t,{sandbox,profile})
  assert.equal(await f.run(),'The second description is clearer.')
  for (const bad of [{activePermissionProfile:{id:'threads'}},{instructionSources:['outside']},
    {runtimeWorkspaceRoots:['unrelated']},{approvalPolicy:'always'},{runtimeWorkspaceRoots:undefined}]) {
    const rejected=fixture(t,{sandbox,profile:params=>({...profile(params),...bad})})
    await assert.rejects(rejected.run(),/临时文本助手/u)
    assert.ok(!rejected.calls.some(row=>row.method==='turn/start'))
  }
})

test('a final-only snapshot can use the same turn’s verified input event without hiding private steering',async t=>{
  const finalOnly=({final})=>[final]
  const f=fixture(t,{startItems:[],turnItems:finalOnly,beforeFinish:(frame,{user})=>{
    frame('item/started',{item:user})
    frame('item/completed',{item:user})
  }})
  assert.equal(await f.run(),'The second description is clearer.')
  for (const events of [[],['started'],['completed','steered'],['completed','mutated']]) {
    const mixed=fixture(t,{startItems:[],turnItems:finalOnly,beforeFinish:(frame,{user})=>{
      for(const event of events) frame(event==='started'?'item/started':'item/completed',
        {item:event==='steered'?{...user,id:'another'}:event==='mutated'?{...user,content:[{type:'text',text:'other'}]}:user})
    }})
    await assert.rejects(mixed.run(),/临时文本助手/u)
  }
})

test('only the exact public submission may load an idle, unloaded Desktop thread without its history',async()=>{
  const sessionId=randomUUID(), messageId=randomUUID(), queueId=randomUUID(), cwd=process.cwd()
  const delivery={delivery:'queued',sessionId,messageId,queueId}
  async function check(options={}) {
    const wakes=[]
    const row={id:sessionId,cwd,source:'vscode',originator:'Codex Desktop',status:{type:options.status??'notLoaded'}}
    const rpc=async(method,args)=>{
      if(method==='thread/list') return {data:options.missing?[]:[row]}
      if(method==='thread/turns/list') {
        assert.equal(args.itemsView,'notLoaded')
        return {data:[{id:'last',status:options.turn??'completed'}]}
      }
      if(method==='thread/queue/list')return {data:[{id:queueId,clientUserMessageId:messageId,...options.entry}],nextCursor:options.more}
      if(method==='thread/resume') {
        wakes.push(args)
        return {thread:row}
      }
      assert.fail(method)
    }
    let checks=0
    const result=await wakeQueuedDiscussion(rpc,cwd,{...delivery,...options.job},()=>++checks===1 || !options.stopped)
    assert.equal(result,wakes.length===1)
    return wakes
  }
  assert.deepEqual(await check(),[{threadId:sessionId,excludeTurns:true}])
  for(const options of [{status:'active'},{status:'idle'},{turn:'interrupted'},{turn:'inProgress'},
    {entry:{id:'foreign'}},{entry:{clientUserMessageId:'other'}},{more:'second'},{stopped:true},
    {job:{delivery:'unknown'}},{job:{threadId:'child'}},{job:{turnId:'known'}}]) {
    assert.deepEqual(await check(options),[])
  }
})
