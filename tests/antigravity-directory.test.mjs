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

test('Antigravity group Stop only returns replies for the matching clean native input', async t => {
  const file = join(workspace(t), 'transcript.jsonl')
  const sessionId = randomUUID()
  const messageId = randomUUID()
  const input = {type:'USER_INPUT', content:'[Threads message:' + messageId + ' from:user]\ngroup question'}
  const final = {type:'PLANNER_RESPONSE', content:'matching response'}
  const received = []
  const stop = (lines, projectId = 'native-project') => {
    writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n'))
    return handleAntigravityStopHook({conversationId:sessionId,projectId,transcriptPath:file},{
      projectId:'native-project',
      callRpc:async (_socket, method, params) => {
        if (method === 'antigravity/pendingForSession') return {
          messageId, projectId:'native-project', groupReplyId:messageId,
          groupPromptDigest:antigravityGroupPromptDigest(input.content),
        }
        received.push(params)
        return {updated:true}
      },
    })
  }
  await stop([input,{type:'USER_INPUT',content:'private prompt'},final])
  await stop([{...input,content:input.content + '\nmerged private input'},final])
  await stop([input,{type:'SYSTEM_MESSAGE',content:'unidentified private input'},final])
  await stop([{...input,type:'SYSTEM_MESSAGE'},final])
  await stop([input,final], 'other-project')
  assert.deepEqual(received, [])
  await stop([{...input,content:'<USER_REQUEST>\n' + input.content + '\n</USER_REQUEST>'},final])
  assert.equal(received.length, 1)
  assert.equal(received[0].groupReplyId, messageId)
  assert.equal(received[0].projectId, 'native-project')
  assert.equal(received[0].reply, final.content)
})
