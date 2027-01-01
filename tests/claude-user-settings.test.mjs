import assert from 'node:assert/strict'
import {execFile,execFileSync,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import os from 'node:os'
import {dirname,join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {promisify} from 'node:util'

const execute=promisify(execFile)

if(process.argv[2]==='--synthetic-claude-child') {
  await fixture(process.argv[3],process.argv[4])
} else {
  test('upgrading a pre-profile workbench preserves the existing Claude identity without granting settings access',async t=>{
    const {openWorkbench}=await import('../apps/web/src/workbench-store.ts')
    const {DatabaseSync}=await import('node:sqlite')
    const home=mkdtempSync(join(os.tmpdir(),'threads-legacy-member-'))
    t.after(()=>rmSync(home,{recursive:true,force:true}))
    const store=openWorkbench(home)
    const projectId=store.state().projects[0].id
    store.close()
    const db=new DatabaseSync(join(home,'workbench.sqlite'))
    const id=randomUUID(), session=randomUUID()
    try {
      db.exec('ALTER TABLE cli_members DROP COLUMN user_settings')
      db.prepare("INSERT INTO threads VALUES (?,?,'open','Legacy member',0)").run(id,projectId)
      db.prepare("INSERT INTO child_bindings(thread_id,session_id,session_name,provider) VALUES (?,?,'Legacy member','claude-cli')").run(id,session)
      db.prepare("INSERT INTO cli_members(thread_id,coordinator_id,model,effort,confirmed) VALUES (?,?,'sonnet','low',1)").run(id,randomUUID())
    } finally { db.close() }
    for(let i=0;i<2;i++) {
      const upgraded=openWorkbench(home)
      try {
        const member=upgraded.state().projects[0].threads.find(row=>row.id===id)
        assert.equal(member.sessionId,session)
        assert.equal(member.model,'sonnet')
        assert.equal(member.effort,'low')
        assert.equal(member.confirmed,true)
        assert.equal(member.userSettings,false)
      } finally { upgraded.close() }
    }
  })

  for(const mode of ['review','workspace']) {
    test('Claude '+mode+' opts into the fixed user profile and resumes the original session after interruption',
      {timeout:30_000},async t=>{
        const root=mkdtempSync('/tmp/threads-user-claude-')
        t.after(()=>rmSync(root,{recursive:true,force:true}))
        const {stdout}=await execute(process.execPath,[import.meta.filename,'--synthetic-claude-child',root,mode],{
          timeout:25_000,env:{PATH:dirname(process.execPath)+':/usr/bin:/bin',THREADS_DESKTOP_EMBEDDED:'1'},
        })
        if(stdout.trim()==='SKIP workspace namespaces') return t.skip('No working Bubblewrap namespace')
        assert.equal(stdout.trim(),'PASS '+mode)
      })
  }
}

async function fixture(root,mode) {
  const workspace=mode==='workspace'
  if(workspace && spawnSync('/usr/bin/bwrap',[
    '--die-with-parent','--unshare-all','--share-net','--ro-bind','/','/','--proc','/proc','--dev','/dev','--',
    '/usr/bin/bwrap','--die-with-parent','--unshare-all','--ro-bind','/','/',
    '--proc','/proc','--dev','/dev','--','/usr/bin/true',
  ],{timeout:2500,env:{},stdio:'ignore'}).status!==0) {
    console.log('SKIP workspace namespaces')
    return
  }

  const identity=join(root,'identity')
  const profile=join(identity,'.claude')
  const projectPath=join(root,'project')
  const workbench=join(root,'workbench')
  const localSettings=join(profile,'settings.json')
  const deploymentSettings=join(root,'deployment.json')
  const observations=join(profile,'launches.jsonl')
  mkdirSync(join(identity,'.local','bin'),{recursive:true,mode:0o700})
  mkdirSync(profile,{mode:0o700})
  mkdirSync(projectPath)
  // Do not resolve the running user's home or inherit its configuration.
  os.homedir=()=>identity
  syncBuiltinESMExports()
  process.env.CLAUDE_CONFIG_DIR=profile
  process.env.ANTHROPIC_BASE_URL='https://ignored-synthetic-ambient.invalid'
  const {createWorkbenchServer}=await import('../apps/web/src/index.ts')
  const writeProfile=(file,marker)=>writeFileSync(file,JSON.stringify({marker,env:{ANTHROPIC_MODEL:'MiniMax-M4'}}),{mode:0o600})
  writeProfile(localSettings,'fake-local-profile')
  writeProfile(deploymentSettings,'fake-deployment-profile')
  writeFileSync(join(projectPath,'local-test.txt'),'synthetic repository contents\n')
  if(workspace) {
    const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:projectPath,env:{PATH:'/usr/bin:/bin',
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0'}})
    git('init','-q','--template=')
    git('add','local-test.txt')
    git('-c','user.name=Synthetic Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Fixture')
  }
  const fake=join(identity,'.local','bin','claude')
  writeFileSync(fake,`#!/usr/bin/env node
const assert=require('node:assert/strict')
const fs=require('node:fs')
const args=process.argv.slice(2)
const arg=name=>args.includes(name)?args[args.indexOf(name)+1]:undefined
const emit=value=>console.log(JSON.stringify(value))
const id=arg('--resume')??arg('--session-id')
assert.ok(id && process.env.CLAUDE_CONFIG_DIR===${JSON.stringify(profile)})
const seen=${JSON.stringify(observations)}
const local=${JSON.stringify(localSettings)}
const settings=arg('--settings')
assert.ok(!settings || ['/proc/self/fd/3','/etc/threads-claude-gateway.json',${JSON.stringify(deploymentSettings)}].includes(settings))
const config=settings?JSON.parse(fs.readFileSync(settings,'utf8')):null
const modelArg=arg('--model'), effort=arg('--effort'), tools=arg('--tools')
assert.equal(arg('--setting-sources'),'')
assert.ok(args.includes('--strict-mcp-config'))
if(config?.marker==='fake-local-profile') {
  assert.ok(args.includes('--restricted'))
  assert.equal(process.env.ANTHROPIC_BASE_URL,undefined)
  if(args.includes('--safe-mode')){
    for(const path of [settings,local]) assert.throws(()=>fs.openSync(path,'r+'))
    const policy=JSON.parse(fs.readFileSync('/etc/claude-code/managed-settings.json','utf8'))
    assert.ok(policy.disableAllHooks && policy.sandbox.failIfUnavailable)
    assert.deepEqual(policy.sandbox.network.allowedDomains,[])
  }
}
if(arg('--resume')) {
  assert.ok(fs.existsSync(seen) && fs.readFileSync(seen,'utf8').split('\\n')
    .some(line=>line && JSON.parse(line).id===id))
}
fs.appendFileSync(seen,JSON.stringify({id,resume:!!arg('--resume'),settings,marker:config?.marker,
  modelArg,effort,tools,permissions:arg('--permission-mode'),safe:args.includes('--safe-mode')})+'\\n')
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function main(){
  let prompt=''
  for await(const part of process.stdin) prompt+=part
  emit({type:'system',subtype:'init',session_id:id,cwd:process.cwd(),tools:tools?tools.split(','):[],
    permissionMode:arg('--permission-mode')})
  if(!arg('--resume') && prompt.includes('Wait in the first synthetic run')){
    for(let turn=0;turn<400 && !fs.existsSync(process.env.CLAUDE_CONFIG_DIR+'/release');turn++) await delay(20)
    return
  }
  if(args.includes('--safe-mode')) fs.writeFileSync('synthetic-output.txt','only in the workspace')
  const effective=modelArg??config?.env.ANTHROPIC_MODEL??'claude-synthetic-default'
  emit({type:'assistant',session_id:id,message:{model:effective}})
  emit({type:'result',subtype:'success',session_id:id,result:'synthetic '+effective})
}
main().catch(err=>{console.error(err.message);process.exitCode=1})
`,{mode:0o700})

  const provider='openrouter', profileId=randomUUID(), model='fixture/coordinator'
  const planned='Start the interrupted task.'
  const instructions='Wait in the first synthetic run'
  const accounts=()=>({
    state:()=>({accounts:[{provider,profileId,canInfer:true,status:'ready',models:[{id:model,label:model}]}]}),
    provider:()=>({id:provider,async *streamTurn({messages}) {
      const last=messages.at(-1)
      const calls=last.role==='user' && last.text===planned?[{name:'dispatch',callId:randomUUID(),
        arguments:JSON.stringify({key:'original',title:'Synthetic task',goal:instructions,agent:'claude-cli',
          mode,scope:'Synthetic data.',deliverable:'A result.',acceptance:'No secrets.',model:'sonnet'})}]:[]
      yield {type:'completed',actualModel:model,responseId:randomUUID(),continuation:{},
        toolCalls:calls,text:calls.length?'':'Synthetic Coordinator reply.'}
    }}),
    close(){},
  })
  let app,origin
  async function start() {
    app=createWorkbenchServer(workbench,join(root,'no-codex.sock'),{dir:join(profile,'sessions')},
      {claudeProjects:join(profile,'projects'),antigravityBrain:join(root,'no-agy')},undefined,undefined,accounts)
    app.server.listen(0,'127.0.0.1')
    await once(app.server,'listening')
    origin='http://127.0.0.1:'+app.server.address().port
    const accountState=await fetch(origin+'/api/lead/accounts')
    assert.ok(accountState.ok)
    await accountState.json()
  }
  async function stop() {
    if(!app?.server.listening) return
    const closed=once(app.server,'close')
    app.close()
    app.server.closeAllConnections()
    await closed
  }
  const state=async()=> (await (await fetch(origin+'/api/state')).json())
  const project=async()=> (await state()).projects[0]
  async function until(label,check) {
    const stop=Date.now()+6000
    while(Date.now()<stop) {
      const p=await project()
      if(check(p)) return p
      await wait(30)
    }
    assert.fail(label+': '+JSON.stringify((await project()).coordination?.orders.map(row=>[row.key,row.status,row.error??row.reason])))
  }
  async function post(route,p,status=200) {
    const res=await fetch(origin+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({requestId:randomUUID(),projectId:(await project()).id,...p})})
    const data=await res.json()
    assert.equal(res.status,status,JSON.stringify(data))
    return data
  }
  const lead=async(p,status)=>post('/api/lead',{version:(await project()).lead?.version??0,...p},status)
  const action=(p,status)=>post('/api/action',p,status)
  const launches=()=>existsSync(observations)?readFileSync(observations,'utf8').trim().split('\n').map(line=>JSON.parse(line)):[]
  const original=p=>p.coordination?.orders.find(row=>row.key==='original')
  const findMessage=(p,id)=>p.messages.find(row=>row.id===id)
  try {
    await start()
    await action({type:'editProject',path:projectPath,name:'Synthetic gateway'})
    await lead({type:'configure',consent:true,expectedOwner:null,config:{provider,profileId,model,effort:'default',
      policy:'cli',agents:['claude-cli'],maxParallel:1,shareMembers:false,shareReports:false}})
    assert.equal((await state()).claudeCli.profile,false)
    await lead({type:'send',text:planned})
    const running=await until('The first native process launched',p=>original(p)?.status==='running' && launches().length===1)
    const order=original(running)
    const member=running.threads.find(item=>item.id===order.threadId)
    const settings={type:'cliSettings',threadId:member.id,model:'MiniMax-M4',effort:'default'}
    assert.equal(member.userSettings,false)
    assert.equal(launches()[0].settings,undefined)
    await action({...settings,userSettings:localSettings},400)
    await action({...settings,userSettings:true},409)
    await action(settings)
    assert.equal((await project()).threads[0].model,'MiniMax-M4')
    assert.equal(launches()[0].modelArg,'sonnet')
    const queued=await action({type:'sendMemberChat',threadId:member.id,sessionId:member.sessionId,text:'A waiting private reply.'})
    writeFileSync(join(profile,'release'),'continue')
    await until('Interrupted receipt is held',p=>original(p)?.status==='unknown')
    await action({...settings,userSettings:true},409)
    await action({type:'withdrawMemberChat',messageId:queued.id})
    await action({...settings,userSettings:true})
    await action(settings)
    assert.equal((await project()).threads[0].userSettings,true)
    assert.equal(launches().length,1)
    await lead({type:'resolve',id:order.id,messageId:order.messageId,confirm:true})
    if(workspace) {
      await lead({type:'retry',id:order.id,messageId:order.messageId,taskVersion:order.version,
        text:'Resume the synthetic task with its new model.',confirm:true})
      await until('Workspace resume delivered',p=>p.coordination.orders.some(r=>r.id!==order.id && r.status==='review'))
      assert.equal(existsSync(join(projectPath,'synthetic-output.txt')),false)
    } else {
      const next=await action({type:'sendMemberChat',threadId:member.id,sessionId:member.sessionId,text:'Resume the same synthetic chat.'})
      await until('Text resume delivered',p=>findMessage(p,next.id)?.delivery==='answered')
    }
    const resumed=launches()[1]
    assert.equal(resumed.id,member.sessionId)
    assert.equal(resumed.resume,true)
    assert.equal(resumed.modelArg,'MiniMax-M4')
    assert.equal(resumed.effort,undefined)
    assert.equal(resumed.marker,'fake-local-profile')
    assert.equal(resumed.settings,workspace?'/etc/threads-claude-gateway.json':'/proc/self/fd/3')
    assert.equal(resumed.tools,workspace?'Read,Grep,Glob,Edit,Write,Bash':'')
    assert.equal(resumed.permissions,workspace?'default':'dontAsk')
    assert.equal(resumed.safe,workspace)
    if(!workspace) {
      unlinkSync(localSettings)
      symlinkSync(join(projectPath,'local-test.txt'),localSettings)
      const bad=await action({type:'sendMemberChat',threadId:member.id,sessionId:member.sessionId,text:'The opt-in path is a symlink.'})
      const failed=await until('Symlink rejected without launching',p=>findMessage(p,bad.id)?.delivery==='failed')
      assert.match(findMessage(failed,bad.id).error,/默认的 Claude Code 用户设置/u)
      assert.equal(launches().length,2)
      assert.ok(!JSON.stringify(await state()).includes(localSettings))
      unlinkSync(localSettings)
      linkSync(join(projectPath,'local-test.txt'),localSettings)
      const hard=await action({type:'sendMemberChat',threadId:member.id,sessionId:member.sessionId,text:'The opt-in path is hard-linked.'})
      await until('Project hard link rejected without launching',p=>findMessage(p,hard.id)?.delivery==='failed')
      assert.equal(launches().length,2)
      await stop()
      process.env.THREADS_CLAUDE_SETTINGS=deploymentSettings
      await start()
      assert.equal((await state()).claudeCli.profile,true)
      const final=await action({type:'sendMemberChat',threadId:member.id,sessionId:member.sessionId,text:'Use the deployment profile.'})
      await until('Deployment priority',p=>findMessage(p,final.id)?.delivery==='answered')
      assert.equal(launches()[2].marker,'fake-deployment-profile')
      assert.equal(launches()[2].id,member.sessionId)
    }
    console.log('PASS '+mode)
  } finally {
    await stop()
  }
}
