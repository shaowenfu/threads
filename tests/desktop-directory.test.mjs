import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {chmodSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {desktopSessions,inspectDiscussionReply,projectSession,sessions} from '../apps/web/src/codex-desktop.ts'
import {claudeDesktopDirectory,findClaudeSession,listClaudeSessions} from '../packages/adapters/src/claude.ts'

function workspace(t) {
  const root=mkdtempSync(join(tmpdir(),'threads-desktop-directory-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const cwd=join(root,'project'), alias=join(root,'alias'), copy=join(root,'copy')
  mkdirSync(cwd)
  mkdirSync(copy)
  symlinkSync(cwd,alias,'dir')
  return {root,cwd,alias,copy}
}

test('Codex cross-directory lookup uses indexed metadata and verifies the exact native ID',async t=>{
  const {cwd,alias,copy}=workspace(t)
  const session={id:randomUUID(),cwd:alias,name:'  Private fixture title  ',source:'vscode',originator:'Codex Desktop',
    status:{type:'idle'},preview:'secret preview',path:'/secret/transcript.jsonl',turns:[{text:'secret content'}]}
  const second={...session,id:randomUUID(),cwd:copy}
  const calls=[]
  const rpc=async(method,params)=>{
    calls.push({method,params})
    assert.equal(method,'thread/list')
    assert.equal(params.archived,false)
    if (params.cwd) return {data:[session,second].filter(row=>row.cwd===params.cwd)}
    assert.equal(params.useStateDbOnly,true)
    assert.deepEqual(params.sourceKinds,['vscode'])
    // Simulate an older server that does not implement includedThreadIds.
    if (params.cursor==='older') return {data:[session,{...session,cwd}]}
    return {data:[second,{...session,id:randomUUID(),originator:'VS Code'},
      {...session,id:randomUUID(),originator:undefined},
      {...session,id:randomUUID(),threadSource:'automation'},
      {...session,id:randomUUID(),parentThreadId:session.id},
      {...session,id:randomUUID(),archived:true},
      {...session,id:randomUUID(),source:'cli'}],nextCursor:'older'}
  }
  const page=await desktopSessions(rpc)
  assert.deepEqual(page,{sessions:[{id:second.id,cwd:copy,name:'Private fixture title',status:'idle'}],nextCursor:'older'})
  assert.deepEqual(await desktopSessions(rpc,{cursor:page.nextCursor}),{
    sessions:[{id:session.id,cwd,name:'Private fixture title',status:'idle'}],nextCursor:null
  })
  assert.deepEqual((await desktopSessions(rpc,{id:session.id})).sessions,[{id:session.id,cwd,name:'Private fixture title',status:'idle'}])
  assert.deepEqual(calls.at(-1).params.includedThreadIds,[session.id])
  assert.deepEqual(await desktopSessions(rpc,{id:session.id.slice(0,8)}),{sessions:[],nextCursor:null})
  assert.deepEqual(await sessions(rpc,alias),[{id:session.id,name:'Private fixture title',status:'idle'}])
  assert.equal((await projectSession(rpc,cwd,session.id)).id,session.id)
  assert.equal(await projectSession(rpc,copy,session.id),undefined)
})

test('Claude directory uses live native registrations, pages by ID and rejects overlapping owners',async t=>{
  const {root,cwd,alias,copy}=workspace(t)
  const dir=join(root,'sessions')
  mkdirSync(dir)
  const dead=new Set()
  const options={dir,isRunning:pid=>!dead.has(pid)}
  const socket=join(root,'fixture.sock')
  const server=createServer()
  await new Promise((resolve,reject)=>server.once('error',reject).listen(socket,resolve))
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  chmodSync(socket,0o600)
  const ids=Array.from({length:5},()=>randomUUID()).sort()
  function register(pid,fields) {
    writeFileSync(join(dir,pid+'.json'),JSON.stringify({
      pid,procStart:'1',sessionId:ids[0],cwd:alias,name:'Named session',status:'running',
      entrypoint:'claude-desktop-3p',peerProtocol:1,messagingSocketPath:socket,private:'secret',...fields
    }),{mode:0o600})
  }
  register(100,{})
  register(101,{sessionId:ids[1],cwd:copy,status:'idle'})
  register(102,{sessionId:ids[2],entrypoint:'cli'})
  register(103,{sessionId:ids[3],entrypoint:undefined})
  register(104,{sessionId:ids[4]})
  dead.add(104)
  const page=claudeDesktopDirectory({limit:1},options)
  assert.deepEqual(page,{sessions:[{id:ids[0],cwd,name:'Named session',status:'active'}],nextCursor:ids[0]})
  assert.deepEqual(claudeDesktopDirectory({limit:1,cursor:page.nextCursor},options),{
    sessions:[{id:ids[1],cwd:copy,name:'Named session',status:'idle'}],nextCursor:null
  })
  assert.deepEqual(claudeDesktopDirectory({id:ids[0]},options).sessions,page.sessions)
  assert.deepEqual(claudeDesktopDirectory({id:ids[0].slice(0,8)},options).sessions,[])
  assert.equal(findClaudeSession(cwd,ids[0],options)?.pid,100)
  assert.ok(listClaudeSessions(cwd,options).some(row=>row.id===ids[3]))
  assert.equal(findClaudeSession(copy,ids[0],options),undefined)
  register(105,{cwd:copy})
  assert.deepEqual(claudeDesktopDirectory({id:ids[0]},options).sessions,[])
  assert.equal(findClaudeSession(cwd,ids[0],options),undefined)
  dead.add(105)
  register(106,{})
  dead.add(100)
  assert.equal(findClaudeSession(cwd,ids[0],options)?.pid,106)
  assert.deepEqual(claudeDesktopDirectory({id:ids[0]},options).sessions,page.sessions)
})

test('Discussion reads only an explicit final answer after checking all turn pages for steering',async()=>{
  const target={sessionId:randomUUID(),messageId:randomUUID(),turnId:randomUUID(),marker:'[Threads · unique '+randomUUID()+']'}
  const prompt={type:'userMessage',clientId:target.messageId,content:[{type:'text',text:'submitted input'}]}
  const final={type:'agentMessage',phase:'final_answer',text:'approved reply'}
  const steering={type:'userMessage',content:[{type:'text',text:'private native input'}]}
  const markerPrompt={type:'userMessage',content:[{type:'text',text:target.marker+'\nsubmitted input'}]}
  const metadata={type:'hookPrompt',content:[{type:'text',text:'private metadata'}]}
  function rpc(first,last) {
    return async(method,params)=>{
      assert.equal(params.threadId,target.sessionId)
      if (method==='thread/turns/list') return {data:[{id:target.turnId,status:'completed'}]}
      assert.equal(method,'thread/items/list')
      assert.equal(params.turnId,target.turnId)
      assert.equal(params.deferImages,true)
      const data=(params.cursor ? last : first).map(item=>({turnId:target.turnId,item}))
      return {data,nextCursor:params.cursor ? null : 'more'}
    }
  }
  const answered={status:'answered',turnId:target.turnId,reply:final.text}
  const ambiguous={status:'ambiguous',turnId:target.turnId}
  assert.deepEqual(await inspectDiscussionReply(rpc([metadata,prompt],[final]),target),answered)
  assert.deepEqual(await inspectDiscussionReply(rpc([metadata,prompt],[final]),{...target,turnId:undefined}),answered)
  assert.deepEqual(await inspectDiscussionReply(rpc([markerPrompt],[final]),target),answered)
  assert.deepEqual(await inspectDiscussionReply(rpc([prompt],[final]),{...target,expectedText:'submitted input'}),answered)
  assert.deepEqual(await inspectDiscussionReply(rpc([prompt],[final]),{...target,expectedText:'only the first half'}),ambiguous)
  assert.deepEqual(await inspectDiscussionReply(rpc([markerPrompt],[final]),{...target,expectedText:target.marker}),ambiguous)
  assert.deepEqual(await inspectDiscussionReply(rpc([{...prompt,content:[...prompt.content,{type:'image'}]}],[final]),
    {...target,expectedText:'submitted input'}),ambiguous)
  assert.deepEqual(await inspectDiscussionReply(rpc([markerPrompt],[final]),{...target,turnId:undefined}),{status:'pending',turnId:undefined})
  assert.deepEqual(await inspectDiscussionReply(rpc([prompt,final],[steering]),target),ambiguous)
  assert.deepEqual(await inspectDiscussionReply(rpc([prompt],[steering,final]),target),ambiguous)
  assert.deepEqual(await inspectDiscussionReply(rpc([steering],[final]),target),ambiguous)
  assert.deepEqual(await inspectDiscussionReply(rpc([{...markerPrompt,clientId:'different'}],[final]),target),ambiguous)
  assert.deepEqual(await inspectDiscussionReply(rpc([prompt],[{...final,phase:undefined}]),target),{status:'pending',turnId:target.turnId})
  assert.deepEqual(await inspectDiscussionReply(rpc([prompt],[{...final,display:{mode:'hide'}}]),target),ambiguous)
})
