import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {executeClaude, claudeArgs, claudeWorkspacePolicy, parseClaudeEvent} from '../packages/adapters/src/claude-cli.ts'
import {agyWorkspaceSettings, executeAgy} from '../packages/adapters/src/agy-run.ts'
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

function fixture(t, provider) {
  const dir = mkdtempSync('/tmp/threads-native-test-')
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const path = join(dir, 'workspace')
  const home = join(dir, 'home')
  mkdirSync(path)
  mkdirSync(join(path,'.claude'))
  mkdirSync(join(home, '.gemini', 'config'), {recursive: true})
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), {recursive: true})
  mkdirSync(join(home, '.claude'))
  const gateway = join(dir, 'gateway.json')
  const privateFile = join(home, 'unrelated')
  const git = join(path, '.git')
  writeFileSync(git, 'gitdir: /other-checkout/unused\n')
  writeFileSync(join(path,'yarn.lock'),'')
  writeFileSync(privateFile, 'private')
  writeFileSync(gateway, '{"model":"synthetic"}')
  writeFileSync(join(home, '.gemini', 'config', 'hooks.json'), '{"stray":"hook"}')
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{"stray":"configuration"}')
  const env = {HOME: home, AMBIENT_TEST_KEY: 'synthetic-service-key', CLAUDE_CONFIG_DIR: undefined,
    THREADS_CLAUDE_SETTINGS: provider === 'claude' ? gateway : undefined}
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const sessionId = randomUUID()
  const executable = join(dir, 'cli')
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const child = require('node:child_process');
const jobPath = ${JSON.stringify(path)};
const privateFile = ${JSON.stringify(privateFile)};
const id = ${JSON.stringify(sessionId)};
const isClaude = ${provider === 'claude'};
const argv = process.argv.slice(2);
const get = option => argv[argv.indexOf(option) + 1];
const emit = value => console.log(JSON.stringify(value));
async function main() {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  if (!isClaude) prompt = JSON.parse(prompt).message.content;
  if (!['workspace','resume','cancel','wrong','duplicate'].includes(prompt)) process.exit(9);
  if (process.cwd() !== jobPath || process.env.AMBIENT_TEST_KEY || process.env.THREADS_CLAUDE_SETTINGS) process.exit(10);
  if (fs.existsSync(privateFile) || fs.existsSync(${JSON.stringify(gateway)})) process.exit(11);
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
      effort: provider === 'claude' ? 'medium' : 'default', execution: 'workspace', onUsage}, progress, signal, () => {})}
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
}

test('workspace returns a clear isolation failure without launching a worker when namespaces are unavailable', {skip: bwrap}, async t => {
  const {run} = fixture(t, 'claude')
  await assert.rejects(run('workspace', () => assert.fail('unexpected usage')), WorkspaceIsolationFailure)
})
