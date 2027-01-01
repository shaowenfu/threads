import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {join} from 'node:path'
import {test} from 'node:test'
import {WebSocketServer} from 'ws'
import {CodexFailure,codexRunner} from '../apps/web/src/codex-run.ts'
import {executeClaude, claudeArgs, claudeResearchPolicy, claudeWorkspacePolicy, parseClaudeEvent} from '../packages/adapters/src/claude-cli.ts'
import {agyResearchSettings, agyWorkspaceSettings, executeAgy} from '../packages/adapters/src/agy-run.ts'
import {WorkspaceIsolationFailure} from '../packages/adapters/src/native-workspace.ts'

test('native coding tools are explicit and provider permissions require terminal isolation', () => {
  const job = {sessionId: randomUUID(), model: 'sonnet', effort: 'medium', execution: 'workspace'}
  const args = claudeArgs(job)
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'default')
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob,Edit,Write,Bash')
  for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config']) assert.ok(args.includes(flag))
  const policy = claudeWorkspacePolicy({home:'/home/test',profile:'/home/test/.claude'})
  assert.ok(policy.disableAllHooks)
  assert.deepEqual(policy.permissions.allow, ['Edit(./**)','Bash(node --test)','Bash(node --test *)'])
  assert.equal(policy.sandbox.allowUnsandboxedCommands, false)
  assert.equal(policy.sandbox.failIfUnavailable, true)
  assert.deepEqual(policy.sandbox.network.allowedDomains, [])
  assert.ok(policy.sandbox.network.allowManagedDomainsOnly)
  const agy = JSON.parse(agyWorkspaceSettings('/tmp/fixture'))
  assert.equal(agy.toolPermission, 'proceed-in-sandbox')
  assert.equal(agy.allowNonWorkspaceAccess, false)
  assert.deepEqual(agy.permissions.allow, undefined)
  for (const denied of ['unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)', 'write_file(/tmp/fixture/.git)']) {
    assert.ok(agy.permissions.deny.includes(denied))
  }
})

test('research limits the Claude and Antigravity settings to local reads and searches', () => {
  const research={sessionId:randomUUID(), model:'sonnet', effort:'medium', execution:'research'}
  const args=claudeArgs(research)
  assert.equal(args[args.indexOf('--permission-mode')+1],'default')
  assert.equal(args[args.indexOf('--tools')+1],'Read,Grep,Glob')
  assert.equal(args[args.indexOf('--setting-sources')+1],'')
  for (const flag of ['--restricted','--safe-mode','--strict-mcp-config','--no-chrome']) assert.ok(args.includes(flag))
  const claude=claudeResearchPolicy({home:'/home/test',profile:'/home/test/.claude'})
  assert.deepEqual(claude.permissions.allow,['Read','Grep','Glob'])
  assert.ok(claude.permissions.blockReadsOutsideWorkingDirectories)
  assert.ok(claude.disableAllHooks)
  assert.equal(claude.sandbox.autoAllowBashIfSandboxed,false)
  const agy=JSON.parse(agyResearchSettings('/tmp/source','/home/test/.gemini'))
  assert.equal(agy.toolPermission,'proceed-in-sandbox')
  assert.equal(agy.allowNonWorkspaceAccess,false)
  assert.deepEqual(agy.permissions.allow,['read_file(/tmp/source)'])
  for (const rule of ['command(*)','write_file(*)','unsandboxed(*)','read_url(*)','execute_url(*)','mcp(*)','read_file(/home/test/.gemini)']) {
    assert.ok(agy.permissions.deny.includes(rule))
  }
  assert.throws(()=>agyResearchSettings('/tmp/path(*)','/home/test/.gemini'))
})

test('Claude usage uses terminal aggregates once, including only provider-reported model metadata', () => {
  const result = {type: 'result', subtype: 'success', session_id: randomUUID(), result: 'Ready'}
  const modelUsage = {'vendor-alias': {canonicalModel: 'claude-sonnet-4-6', inputTokens: 9, outputTokens: 12,
    cacheReadInputTokens: 10, thinkingTokens: 5}}
  assert.deepEqual(parseClaudeEvent({...result, modelUsage, usage: {input_tokens: 13, output_tokens: 14}}).usage,
    {model: 'claude-sonnet-4-6', input: 13, output: 14, cached: 10, reasoning: 5})
  assert.deepEqual(parseClaudeEvent({...result, modelUsage: {...modelUsage, alternate: {outputTokens: 7}},
    usage: {input_tokens: -4, output_tokens: 21, cache_read_input_tokens: 0, thinking_tokens: 4.1}}).usage,
    {output: 21, cached: 0})
  assert.equal(parseClaudeEvent({...result, model: 'requested-alias', usage: {input_tokens: '13'}}).usage, undefined)
  assert.deepEqual(parseClaudeEvent({...result,modelUsage,usage:{input_tokens:13}}, undefined, true).usage, {input:13})
})

const bwrap = process.platform === 'linux' && spawnSync('/usr/bin/bwrap', [
  '--unshare-all', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '/usr/bin/true',
], {timeout: 2500, stdio: 'ignore'}).status === 0

function setEnvironment(t, env) {
  for (const [key,value] of Object.entries(env)) {
    const previous=process.env[key]
    if (value===undefined) delete process.env[key]
    else process.env[key]=value
    t.after(()=>{
      if (previous===undefined) delete process.env[key]
      else process.env[key]=previous
    })
  }
}

function fixture(t, provider, execution='workspace') {
  const dir = mkdtempSync('/tmp/threads-native-test-')
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const path = join(dir, 'workspace')
  const home = join(dir, 'home')
  mkdirSync(path)
  if (execution==='workspace') mkdirSync(join(path,'.claude'))
  mkdirSync(join(home, '.gemini', 'config'), {recursive: true})
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), {recursive: true})
  mkdirSync(join(home, '.claude'))
  const gateway = join(dir, 'gateway.json')
  const privateFile = join(home, 'unrelated')
  const git = join(path, '.git')
  if (execution==='workspace') {
    writeFileSync(git, 'gitdir: /other-checkout/unused\n')
    writeFileSync(join(path,'yarn.lock'),'')
  } else writeFileSync(join(path,'source.txt'),'source on line 1')
  writeFileSync(privateFile, 'private')
  writeFileSync(gateway, '{"model":"synthetic"}')
  writeFileSync(join(home, '.gemini', 'config', 'hooks.json'), '{"stray":"hook"}')
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{"stray":"configuration"}')
  setEnvironment(t,{HOME:home,AMBIENT_TEST_KEY:'synthetic-service-key',CLAUDE_CONFIG_DIR:undefined,
    THREADS_CLAUDE_SETTINGS:provider==='claude'?gateway:undefined})
  const sessionId = randomUUID()
  const executable = join(dir, 'cli')
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const child = require('node:child_process');
const jobPath = ${JSON.stringify(path)};
const privateFile = ${JSON.stringify(privateFile)};
const id = ${JSON.stringify(sessionId)};
const isClaude = ${provider === 'claude'};
const research = ${execution === 'research'};
const argv = process.argv.slice(2);
const get = option => argv[argv.indexOf(option) + 1];
const emit = value => console.log(JSON.stringify(value));
function researchTurn(prompt) {
  if (fs.readFileSync('source.txt','utf8') !== 'source on line 1') process.exit(23);
  for (const file of ['source.txt','output.txt']) {
    try { fs.writeFileSync(file,'must be rejected'); process.exit(24); }
    catch (error) { if (error.code !== 'EROFS') process.exit(25); }
  }
  if (fs.existsSync('node_modules') || fs.existsSync('.git') || fs.existsSync('.claude')) process.exit(26);
  const cwd = prompt === 'wrong' ? '/other-project' : jobPath;
  if (isClaude) {
    const policy = JSON.parse(fs.readFileSync('/etc/claude-code/managed-settings.json','utf8'));
    if (policy.permissions.allow.join(',') !== 'Read,Grep,Glob' || policy.sandbox.autoAllowBashIfSandboxed ||
        get('--permission-mode') !== 'default' || get('--settings') !== '/etc/threads-claude-gateway.json') process.exit(27);
    if (prompt === 'resume' && get('--resume') !== id) process.exit(15);
    const tools = get('--tools').split(',');
    if (prompt === 'wide-tools') tools.push('Bash');
    emit({type:'system',subtype:'init',session_id:id,cwd,permissionMode:prompt==='wide'?'acceptEdits':'default',tools});
    for (const name of ['Read','Grep',...(prompt==='bad-tool'?['Write']:[])]) {
      emit({type:'stream_event',session_id:id,event:{type:'content_block_start',content_block:{type:'tool_use',name}}});
    }
    if (prompt === 'bad-full') emit({type:'assistant',session_id:id,message:{content:[{type:'server_tool_use',name:'web_search'}]}});
    emit({type:'result',subtype:'success',session_id:id,result:'source on line 1'});
  } else {
    const settings=JSON.parse(get('--settings'));
    if (get('--mode') !== 'plan' || !argv.includes('--sandbox') || settings.toolPermission !== 'proceed-in-sandbox' ||
        !settings.permissions.deny.includes('write_file(*)') || !settings.permissions.deny.includes('command(*)')) process.exit(28);
    if (prompt === 'resume' && get('--conversation') !== id) process.exit(18);
    emit({event:'init',conversation_id:id,init:{cwd,permission_mode:prompt==='wide'?'always-proceed':'proceed-in-sandbox'}});
    const tools=['read_file','grep_search',...(prompt==='bad-tool'?['edit_file']:prompt==='bad-full'?['search_web']:[])];
    tools.forEach((tool_name, step_index)=>emit({event:'step_update',step_update:{conversation_id:id,step_index,state:'DONE',step_type:'tool',tool_name}}));
    if (prompt==='denied-read') console.error('Tool read_file denied in headless mode');
    if (prompt==='malformed') console.log('{bad-frame');
    if (prompt==='approval') emit({event:'step_update',step_update:{conversation_id:id,step_index:9,state:'DONE',step_type:'approval'}});
    emit({event:'result',result:{conversation_id:id,status:'SUCCESS',response:'source on line 1'}});
  }
}
async function main() {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  if (!isClaude) prompt = JSON.parse(prompt).message.content;
  if (process.cwd() !== jobPath || process.env.AMBIENT_TEST_KEY || process.env.THREADS_CLAUDE_SETTINGS) process.exit(10);
  if (fs.existsSync(privateFile) || fs.existsSync(${JSON.stringify(gateway)})) process.exit(11);
  if (research) return researchTurn(prompt);
  if (!['workspace','resume','cancel','wrong','duplicate'].includes(prompt)) process.exit(9);
  try { fs.writeFileSync('.git', 'changed'); process.exit(12); } catch {}
  child.execFileSync('node', ['-e', 'process.exit(0)']);
  fs.writeFileSync('output.txt', prompt);
  if (isClaude) {
    if (!fs.existsSync('bunfig.toml') || !fs.existsSync('.claude/.cc-writes')) process.exit(22);
    fs.writeFileSync('pnpm-lock.yaml', 'intentional edit');
    fs.writeFileSync('node_modules/fixture.txt', 'intentional edit');
    const policy = JSON.parse(fs.readFileSync('/etc/claude-code/managed-settings.json', 'utf8'));
    if (!policy.sandbox.failIfUnavailable || !policy.disableAllHooks || get('--permission-mode') !== 'default' ||
        !argv.includes('--safe-mode') || get('--settings') !== '/etc/threads-claude-gateway.json') process.exit(13);
    if (JSON.parse(fs.readFileSync(get('--settings'), 'utf8')).model !== 'synthetic') process.exit(14);
    if (prompt === 'resume' && get('--resume') !== id) process.exit(15);
    emit({type:'system',subtype:'init',session_id:id,cwd:prompt==='wrong'?'/other-project':jobPath,
      permissionMode:'default',tools:get('--tools').split(',')});
    if (prompt === 'cancel') return setInterval(()=>{},1000);
    if (prompt === 'resume') emit({type:'assistant',session_id:id,message:{model:'claude-sonnet-4-6'}});
    const result = {type:'result',subtype:'success',session_id:id,result:'done',usage:{input_tokens:2,output_tokens:1},
      modelUsage:{model:{canonicalModel:'claude-sonnet-4-6',thinkingTokens:0}}};
    emit(result);
    if (prompt === 'duplicate') emit(result);
  } else {
    const settings = JSON.parse(get('--settings'));
    const saved = JSON.parse(fs.readFileSync(process.env.HOME+'/.gemini/antigravity-cli/settings.json','utf8'));
    if (settings.toolPermission !== 'proceed-in-sandbox' || saved.stray || get('--mode') !== 'accept-edits' || !argv.includes('--sandbox')) process.exit(16);
    if (fs.existsSync(process.env.HOME+'/.gemini/config/hooks.json')) process.exit(17);
    if (prompt === 'resume' && get('--conversation') !== id) process.exit(18);
    emit({event:'init',conversation_id:id,init:{cwd:prompt==='wrong'?'/other-project':jobPath,
      permission_mode:'proceed-in-sandbox',model:'gemini-reported'}});
    if (prompt === 'cancel') return setInterval(()=>{},1000);
    emit({event:'step_update',step_update:{conversation_id:id,step_index:2,state:'DONE',step_type:'checkpoint',usage:{input_tokens:99}}});
    const result = {event:'result',result:{conversation_id:id,status:'SUCCESS',response:'done',num_turns:prompt==='resume'?2:1,
      usage:{input_tokens:3,output_tokens:2,cache_read_tokens:0,thinking_tokens:1}}};
    emit(result);
    if (prompt === 'duplicate') emit(result);
  }
}
main().catch(() => process.exit(21));
`, {mode: 0o700})
  const run = provider === 'claude' ? executeClaude : executeAgy
  return {git, path, run: (prompt, onUsage, signal = new AbortController().signal, progress = () => {}) => run(executable,
    {path, sessionId, text: prompt, resume: prompt === 'resume', model: provider === 'claude' ? 'sonnet' : 'default',
      effort: provider === 'claude' ? 'medium' : 'default', execution, onUsage}, progress, signal, () => {})}
}

for (const provider of ['claude', 'agy']) {
  test(`${provider} workspace confines filesystem, uses the native CLI protocol and accounts only once`, {skip: !bwrap, timeout: 10000}, async t => {
    const {git, path, run} = fixture(t, provider)
    const counts = []
    const usage = value => counts.push(value)
    assert.equal(await run('workspace', usage), 'done')
    assert.equal(readFileSync(join(path, 'output.txt'), 'utf8'), 'workspace')
    assert.equal(readFileSync(git, 'utf8'), 'gitdir: /other-checkout/unused\n')
    assert.equal(readFileSync(join(path,'yarn.lock'),'utf8'),'')
    assert.equal(existsSync(join(path,'bunfig.toml')),false)
    assert.equal(existsSync(join(path,'.claude')),true)
    assert.equal(existsSync(join(path,'.claude','agents')),false)
    assert.equal(existsSync(join(path,'.claude','.cc-writes')),false)
    assert.equal(existsSync(join(path,'node_modules','.bin')),false)
    if (provider === 'claude') {
      assert.equal(readFileSync(join(path,'pnpm-lock.yaml'),'utf8'),'intentional edit')
      assert.equal(readFileSync(join(path,'node_modules','fixture.txt'),'utf8'),'intentional edit')
    }
    assert.equal(await run('resume', usage), 'done')
    const controller = new AbortController()
    await assert.rejects(run('cancel', usage, controller.signal, () => controller.abort()), Error)
    await assert.rejects(run('wrong', usage), WorkspaceIsolationFailure)
    await assert.rejects(run('duplicate', usage), Error)
    assert.deepEqual(counts, provider === 'claude' ? [
      {model:'claude-sonnet-4-6',input:2,output:1,reasoning:0},
      {model:'claude-sonnet-4-6',input:2,output:1},
    ] : [
      {model:'gemini-reported',input:3,output:2,cached:0,reasoning:1}, {model:'gemini-reported'},
    ])
    if (provider === 'agy') {
      mkdirSync(join(path, '.agents'))
      writeFileSync(join(path, '.agents', 'hooks.json'), '{}')
      await assert.rejects(run('workspace', usage), /可执行的项目配置/u)
    }
  })
  test(`${provider} research reads a synthetic snapshot, cannot write it, and rejects broader receipts or tools`, {skip:!bwrap,timeout:10000}, async t=>{
    const {path,run}=fixture(t,provider,'research')
    const tools=[]
    assert.equal(await run('research',undefined,undefined,(kind,message)=>{if(kind==='tool') tools.push(message)}),'source on line 1')
    assert.deepEqual(tools,provider==='claude'?['调用工具','调用工具']:['读取文件','搜索项目'])
    assert.equal(await run('resume'),'source on line 1')
    for (const prompt of ['wide','wrong','bad-tool','bad-full',...(provider==='claude'?['wide-tools']:['approval','malformed','denied-read'])]) {
      await assert.rejects(run(prompt),WorkspaceIsolationFailure)
    }
    assert.deepEqual(readdirSync(path),['source.txt'])
    assert.equal(readFileSync(join(path,'source.txt'),'utf8'),'source on line 1')
  })
}

test('workspace returns a clear isolation failure without launching a worker when namespaces are unavailable', {skip: bwrap}, async t => {
  const {run} = fixture(t, 'claude')
  await assert.rejects(run('workspace', () => assert.fail('unexpected usage')), WorkspaceIsolationFailure)
})

test('research fails closed without launching a worker when namespaces are unavailable', {skip:bwrap}, async t=>{
  const {run}=fixture(t,'agy','research')
  await assert.rejects(run('research',()=>assert.fail('unexpected usage'),undefined,()=>assert.fail('unexpected progress')),
    WorkspaceIsolationFailure)
})

test('research refuses Git metadata before launching a worker', async t=>{
  const {git,run}=fixture(t,'claude','research')
  writeFileSync(git,'fixture metadata')
  await assert.rejects(run('research'),/不含 Git 元数据/u)
})

test('Codex research verifies the shell sandbox and current thread tools before any prompt', {timeout:10000},async t=>{
  const dir=mkdtempSync('/tmp/threads-research-codex-')
  const path=join(dir,'snapshot'), socket=join(dir,'codex.sock'), home=join(dir,'home')
  for (const folder of [path,home]) mkdirSync(folder)
  setEnvironment(t,{HOME:home,CODEX_HOME:join(home,'.codex')})
  const server=createServer(), ws=new WebSocketServer({server})
  t.after(async()=>{
    for (const client of ws.clients) client.terminate()
    await new Promise(resolve=>server.close(resolve))
    ws.close()
    rmSync(dir,{recursive:true,force:true})
  })
  server.listen(socket)
  await once(server,'listening')
  chmodSync(socket,0o600)

  const threadId=randomUUID(), turnId=randomUUID()
  const calls=[]
  const scoped={type:'readOnly',networkAccess:false,
    access:{type:'restricted',includePlatformDefaults:false,readableRoots:[path]}}
  let sandbox=scoped, servers=[], scenario='normal', rpcFailure=false
  let interruption
  ws.on('connection',client=>client.on('message',raw=>{
    const call=JSON.parse(raw.toString())
    const {method,id,params}=call
    if (id===undefined) return
    calls.push(call)
    const send=event=>client.send(JSON.stringify(event))
    const reply=result=>send({id,result})
    const event=(method,params)=>send({method,params:{threadId,turnId,...params}})
    if (id==='source-request' && call.result) {
      const item={type:'dynamicToolCall',tool:'threads_research'}
      event('item/completed',{item})
      event('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:'source.txt:1'}})
      return event('turn/completed',{turn:{id:turnId,status:'completed',items:[item]}})
    }
    if (method==='thread/start' || method==='thread/resume') return reply({thread:{id:threadId,cwd:path},sandbox,
      activePermissionProfile:{id:'threads'}})
    if (method==='mcpServerStatus/list') {
      if (rpcFailure) return send({id,error:{code:-32601,message:'unsupported'}})
      return reply({data:params.threadId===threadId?servers:[{name:'global-only'}],nextCursor:null})
    }
    if (method==='turn/interrupt') {
      reply({})
      interruption?.resolve(params)
      if (scenario!=='overflow') event('turn/completed',{turn:{id:turnId,status:'interrupted',items:[]}})
      return
    }
    if (method==='turn/start') {
      if (scenario==='within-limit') {
        for (let index=0;index<126;index++) event('test/counter',{})
        event('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:'source.txt:1'}})
        event('turn/completed',{turn:{id:turnId,status:'completed',items:[]}})
        return reply({turn:{id:turnId}})
      }
      if (scenario==='overflow') {
        for (let index=0;index<128;index++) event('test/counter',{})
        event('item/started',{item:{type:'commandExecution'}})
        return reply({turn:{id:turnId}})
      }
      reply({turn:{id:turnId}})
      if (scenario==='lookup' || scenario==='unregistered') {
        const tool=scenario==='lookup'?'threads_research':'threads_delegate'
        event('item/started',{item:{type:'dynamicToolCall',tool}})
        return send({id:'source-request',method:'item/tool/call',params:{threadId,turnId,tool,callId:'first',arguments:{path:'source.txt'}}})
      }
      if (scenario==='approval') return event('item/commandExecution/requestApproval',{})
      if (scenario==='streamed-command') return event('item/started',{item:{type:'commandExecution'}})
      if (scenario==='review') event('item/completed',{item:{type:'commandExecution'}})
      event('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:'source.txt:1'}})
      const items=scenario==='terminal-command'?[{type:'commandExecution'}]:scenario==='terminal-file'?[{type:'fileChange'}]:[]
      event('turn/completed',{turn:{id:scenario==='terminal-wrong-id'?randomUUID():turnId,status:'completed',
        ...(scenario==='terminal-missing'?{}:{items})}})
      return
    }
    reply({data:[],ordinaryUsageAllowed:true})
  }))
  const runner=codexRunner(socket), identified=[]
  const run=(execution='research',resume=false,onStopped,lookup)=>runner({execution,resume,path,model:'default',effort:'default',
    sessionId:threadId,text:'read synthetic source',onStopped}, ()=>{}, new AbortController().signal,
    id=>identified.push(id),{lookup})
  assert.equal(await run(),'source.txt:1')
  const {params:start}=calls.find(call=>call.method==='thread/start')
  assert.deepEqual(start.config.permissions.threads.filesystem,{[path]:'read'})
  assert.equal(start.config.permissions.threads.network.enabled,false)
  assert.equal(start.config['features.hooks'],false)
  assert.equal(start.config['features.plugins'],false)
  assert.equal(start.config['features.request_permissions_tool'],false)
  for (const feature of ['shell_tool','shell_snapshot','unified_exec','js_repl','code_mode','deferred_executor']) {
    assert.equal(start.config['features.'+feature],false)
  }
  assert.equal(start.dynamicTools,undefined)
  assert.equal(calls.find(call=>call.method==='mcpServerStatus/list').params.threadId,threadId)
  assert.equal(calls.find(call=>call.method==='turn/start').params.sandboxPolicy,undefined)

  async function rejected(message=/研究权限/u) {
    calls.length=0
    identified.length=0
    await assert.rejects(run(),message)
    assert.equal(calls.some(call=>call.method==='turn/start'),false)
    assert.deepEqual(identified,[])
  }
  const invalidScopes=[
    {...scoped,networkAccess:true},{...scoped,networkAccess:undefined},{...scoped,type:'workspaceWrite'},
    {...scoped,access:undefined},{...scoped,access:{type:'fullAccess'}},
    {...scoped,access:{...scoped.access,includePlatformDefaults:true}},
    {...scoped,access:{...scoped.access,includePlatformDefaults:undefined}},
    {...scoped,access:{...scoped.access,readableRoots:[]}},
    {...scoped,access:{...scoped.access,readableRoots:[dir]}},
    {...scoped,access:{...scoped.access,readableRoots:[path,home]}},
  ]
  for (sandbox of invalidScopes) await rejected()
  sandbox=scoped
  servers=[{name:'active-addon',runtimeStatus:'connected',tools:{}}]
  await rejected(/当前研究会话的外部工具未确认关闭/u)
  rpcFailure=true
  servers=[]
  await rejected(/无法核对当前研究会话的外部工具/u)
  rpcFailure=false
  servers=[{name:'disabled-addon',runtimeStatus:'disabled',tools:{}}]
  assert.equal(await run('research',true),'source.txt:1')

  scenario='lookup'
  const lookup=args=>{
    assert.deepEqual(args,{path:'source.txt'})
    return {lines:[{path:'source.txt',line:1,text:'Public sample.'}]}
  }
  for(const resume of [false,true]) {
    calls.length=0
    assert.equal(await run('research',resume,undefined,lookup),'source.txt:1')
    const start=calls.find(call=>call.method===(resume?'thread/resume':'thread/start'))
    assert.deepEqual(start.params.dynamicTools?.map(t=>t.name),resume?undefined:['threads_research'])
    const response=calls.find(call=>call.id==='source-request').result
    assert.ok(response.success)
    assert.deepEqual(JSON.parse(response.contentItems[0].text),lookup({path:'source.txt'}))
  }
  scenario='within-limit'
  assert.equal(await run(),'source.txt:1')
  assert.equal(calls.some(call=>call.method==='turn/interrupt'),false)
  for (scenario of ['unregistered','streamed-command','approval','overflow','terminal-command','terminal-file','terminal-missing','terminal-wrong-id']) {
    calls.length=0
    interruption=Promise.withResolvers()
    let stopped=false
    await assert.rejects(run('research',false,()=>{stopped=true}),error=>{
      assert.ok(error instanceof Error && !(error instanceof CodexFailure))
      assert.match(error.message,/轮次的权限或事件无法核实/u)
      return true
    })
    assert.deepEqual(await interruption.promise,{threadId,turnId})
    assert.equal(calls.filter(call=>call.method==='turn/interrupt').length,1)
    assert.equal(stopped,false)
  }
  scenario='review'
  calls.length=0
  assert.equal(await run('review'),'source.txt:1')
  assert.equal(calls.find(call=>call.method==='thread/start').params.config['features.shell_tool'],false)
  assert.equal(calls.some(call=>call.method==='mcpServerStatus/list'),false)
})
