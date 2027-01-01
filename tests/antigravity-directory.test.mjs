import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {createAntigravityBridge} from '../apps/web/src/antigravity-bridge.ts'
import {antigravityGroupPromptDigest} from '../packages/protocol/src/antigravity.ts'
import {handleAntigravityStopHook, startAntigravitySidecarBridge} from '../packages/adapters/src/antigravity-session.ts'

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'threads-ag-directory-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  return dir
}

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (await predicate()) return
    await wait(20)
  }
  assert.fail('Expected Antigravity bridge state was not reached')
}

function native(projectId, name, id = randomUUID()) {
  return {id, metadata:{projectId}, annotations:{title:name}, state:{runState:'RUN_STATE_IDLE'}}
}

function sidecar(socketPath, conversations, service = {}) {
  const sent = []
  const connection = startAntigravitySidecarBridge({
    socketPath, reconnectDelayMs:20,
    service:{
      lsAddress:'synthetic', csrfToken:'test',
      fetchImpl:async (url, init) => {
        const {conversationId} = JSON.parse(init.body)
        if (url.endsWith('/GetConversation')) return Response.json(conversations.find(c => c.id === conversationId) ?? {})
        // Simulate a native host that ignores projectId in ListConversations.
        return Response.json({conversations})
      },
      execSend:async args => {
        sent.push(args)
        return {stdout:'ok', stderr:''}
      },
      ...service,
    },
  })
  return {...connection, sent}
}

test('Antigravity directory and delivery isolate simultaneous scoped connections', {timeout:5000}, async t => {
  const cwd = workspace(t)
  const socketPath = join(cwd, 'bridge.sock')
  const bridge = createAntigravityBridge(socketPath, async () => null, () => {})
  const a = native('project-a', 'A')
  const b = native('project-b', 'B')
  const aSidecar = sidecar(socketPath, [a,b], {projectId:'project-a', projectCwd:cwd})
  const bSidecar = sidecar(socketPath, [a,b], {projectId:'project-b', projectCwd:'/nonexistent-threads-synthetic'})
  t.after(() => {
    aSidecar.close()
    bSidecar.close()
    bridge.close()
  })
  await until(() => bridge.connected('project-a') && bridge.connected('project-b'))
  assert.equal(bridge.connected(), true)
  assert.deepEqual(await bridge.directory(), [
    {projectId:'project-a', cwd:realpathSync(cwd), availability:'available', sessions:[
      {id:a.id, name:'A', status:'idle', provider:'antigravity', projectId:'project-a', cwd:realpathSync(cwd)},
    ]},
    {projectId:'project-b', cwd:undefined, availability:'available', sessions:[
      {id:b.id, name:'B', status:'idle', provider:'antigravity', projectId:'project-b'},
    ]},
  ])
  await assert.rejects(bridge.sessions(), /歧义/u)
  assert.equal(await bridge.session(b.id, 'project-a'), null)
  await assert.rejects(bridge.send(b.id, randomUUID(), 'private', 'user', 'project-a'))
  await bridge.send(b.id, randomUUID(), 'scoped', 'user', 'project-b')
  assert.equal(aSidecar.sent.length, 0)
  assert.deepEqual(bSidecar.sent.map(args => args[2]), [b.id])

  const duplicate = sidecar(socketPath, [a,b], {projectId:'project-a'})
  t.after(() => duplicate.close())
  await until(async () => (await bridge.directory('project-a'))[0].availability === 'ambiguous')
  await assert.rejects(bridge.send(a.id, randomUUID(), 'ambiguous', 'user', 'project-a'))
  assert.equal(duplicate.sent.length, 0)
  assert.equal(aSidecar.sent.length, 0)
  duplicate.close()
  await until(() => bridge.connected('project-a'))
  bSidecar.close()
  await until(async () => (await bridge.directory('project-b'))[0].availability === 'unavailable')
  await assert.rejects(bridge.session(b.id, 'project-b'))
  const [readOnly] = await bridge.directory('project-b')
  assert.equal(readOnly.availability, 'unavailable')
  assert.deepEqual(readOnly.sessions.map(session => session.id), [b.id])
  await assert.rejects(bridge.send(b.id, randomUUID(), 'read-only directory result', 'user', 'project-b'))
})

test('explicit native project queries constrain a legacy sidecar without claiming a directory', {timeout:5000}, async t => {
  const socketPath = join(workspace(t), 'bridge.sock')
  const bridge = createAntigravityBridge(socketPath, async () => null, () => {})
  const a = native('project-a', 'A')
  const b = native('project-b', 'B')
  const legacy = sidecar(socketPath, [a,b])
  t.after(() => {
    legacy.close()
    bridge.close()
  })
  await until(() => bridge.connected())
  assert.deepEqual((await bridge.directory()).map(item => [item.projectId,item.availability]),
    [['project-a','available'],['project-b','available']])
  const [scoped] = await bridge.directory('project-a')
  assert.deepEqual(scoped.sessions.map(session => session.id), [a.id])
  assert.equal(scoped.cwd, undefined)
  assert.equal(await bridge.session(b.id, 'project-a'), null)
  await assert.rejects(bridge.send(b.id, randomUUID(), 'wrong project', 'user', 'project-a'))
  await bridge.send(a.id, randomUUID(), 'verified project', 'user', 'project-a')
  assert.deepEqual(legacy.sent.map(args => args[2]), [a.id])
})

function groupStop(t) {
  const folder = workspace(t)
  const file = join(folder, 'transcript.jsonl')
  const full = join(folder, 'transcript_full.jsonl')
  const sessionId = randomUUID()
  const messageId = randomUUID()
  const projectId = 'native-project'
  const input = {type:'USER_INPUT', content:'[Threads message:' + messageId + ' from:user]\ngroup question'}
  const final = {type:'PLANNER_RESPONSE', content:'matching response'}
  const receipt = {sessionId,messageId,projectId,groupReplyId:messageId}
  async function stop(lines, {group=true,...event}={}) {
    const received = []
    writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n'))
    await handleAntigravityStopHook({conversationId:sessionId,projectId,transcriptPath:file,...event},{
      projectId,
      callRpc:async (_socket, method, params) => {
        if (method === 'antigravity/pendingForSession') return {
          messageId, projectId, ...group?{groupReplyId:messageId,groupPromptDigest:antigravityGroupPromptDigest(input.content)}:{},
        }
        assert.equal(method,'antigravity/reply')
        received.push(params)
        return {updated:true}
      },
    })
    return received
  }
  return {stop,input,final,receipt,full}
}

test('Antigravity group Stop acknowledges mixed input without forwarding any private material', async t => {
  const {stop,input,final,receipt}=groupStop(t)
  const privateInput={type:'USER_INPUT',content:'private prompt'}
  const privateSystem={type:'SYSTEM_MESSAGE',content:'private inserted input'}
  const mixed=[{...receipt,discussionError:'mixed'}]
  const cases=[
    [input,privateInput,final],
    [privateInput,input,final],
    [{...input,content:input.content+'\nmerged private input'},final],
    [input,privateSystem,final],
    [input,{type:'PLANNER_RESPONSE',tool_calls:[{name:'private tool'}]},privateInput,final],
    [input,input,final],
    [{...input,truncated_fields:['content']},final],
  ]
  for (const lines of cases) {
    assert.deepEqual(await stop(lines),mixed)
  }
  assert.deepEqual(await stop(cases[0],{terminationReason:'ERROR',error:'private credential'}),mixed)

  assert.deepEqual(await stop([privateInput,final]),[])
  assert.deepEqual(await stop([{...privateInput,content:'Quoted marker\n'+input.content},final]),[])
  assert.deepEqual(await stop([input,final,privateInput]),[])
  assert.deepEqual(await stop([input,final,privateInput,{...final,content:'private reply'}]),[])
  assert.deepEqual(await stop([{...input,type:'SYSTEM_MESSAGE'},final]),[])
  assert.deepEqual(await stop([input,final],{projectId:'other-project'}),[])

  const clean = await stop([privateInput,final,{...input,content:'<USER_REQUEST>\n'+input.content+'\n</USER_REQUEST>'},
    {type:'PLANNER_RESPONSE',tool_calls:[{name:'private tool'}]},final])
  assert.deepEqual(clean,[{...receipt,reply:final.content,terminationReason:'NO_TOOL_CALL',error:undefined}])
})

test('Antigravity group Stop sends a limit receipt without a reply preview or partial text',async t=>{
  const {stop,input,final,receipt,full}=groupStop(t)
  const limit=[{...receipt,discussionError:'limit'}]
  const preview={...final,step_index:9,content:'private preview',truncated_fields:['content']}
  assert.deepEqual(await stop([input,preview]),limit)
  assert.deepEqual(await stop([input,{...final,content:'x'.repeat(32_001)}]),limit)

  const complete='  '+ '完整公开回复。\n' + '保留原格式。  '
  writeFileSync(full, [
    {...final,step_index:9,content:'older response with reused step index'},
    {...final,step_index:9,content:complete,truncated_fields:['content']},
  ].map(row=>JSON.stringify(row)).join('\n'))
  assert.deepEqual(await stop([input,preview]),limit)
  writeFileSync(full,JSON.stringify({...final,step_index:9,content:'x'.repeat(32_001)}))
  assert.deepEqual(await stop([input,preview]),limit)
  const direct=await stop([input,{...final,content:'x'.repeat(32_001)}],{group:false})
  assert.equal(direct[0].reply.length,32_001)
  assert.equal(direct[0].discussionError,undefined)

  writeFileSync(full,JSON.stringify({...final,step_index:9,content:complete}))
  assert.deepEqual(await stop([input,preview]),[{...receipt,reply:complete,terminationReason:'NO_TOOL_CALL',error:undefined}])
})

test('only the same native input can own a clock wrapper and its adjacent context event',async t=>{
  const {stop,input,final,receipt,full}=groupStop(t)
  const time='2026-12-30T12:00:00Z'
  const explicit={...input,source:'USER_EXPLICIT',status:'DONE',step_index:8,created_at:time,
    content:'<USER_REQUEST>\n'+input.content+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n'+
      'The current local time is: 2026-12-30T20:00:00+08:00.\n</ADDITIONAL_METADATA>'}
  const metadata={type:'SYSTEM_MESSAGE',source:'SYSTEM',status:'DONE',step_index:9,created_at:time,
    content:'Automatic <SYSTEM_MESSAGE> context\n\n<SYSTEM_MESSAGE>\nclient metadata\n</SYSTEM_MESSAGE>'}
  const success=[{...receipt,reply:final.content,terminationReason:'NO_TOOL_CALL',error:undefined}]
  const mixed=[{...receipt,discussionError:'mixed'}]
  assert.deepEqual(await stop([explicit,metadata,final]),success)
  assert.deepEqual(await stop([explicit,final]),success)
  for(const changed of [{created_at:'other'},{source:'USER_EXPLICIT'},{step_index:10},{type:'USER_INPUT'},
    {content:'private'},{content:metadata.content.replace('client metadata','<USER_REQUEST>private')},
    {truncated_fields:['content']}]) {
    assert.deepEqual(await stop([explicit,{...metadata,...changed},final]),mixed)
  }
  assert.deepEqual(await stop([explicit,metadata,metadata,final]),mixed)
  assert.deepEqual(await stop([{...explicit,content:explicit.content.replace('The current','Extra. The current')},metadata,final]),mixed)
  const partial={...explicit,content:explicit.content.split('group question')[0],truncated_fields:['content']}
  writeFileSync(full,JSON.stringify(explicit))
  assert.deepEqual(await stop([partial,metadata,final]),success)
  writeFileSync(full,JSON.stringify({...explicit,content:explicit.content+' private'}))
  assert.deepEqual(await stop([partial,metadata,final]),mixed)
})
