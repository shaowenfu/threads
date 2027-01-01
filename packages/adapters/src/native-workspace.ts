import {execFile} from 'node:child_process'
import {closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync} from 'node:fs'
import type {BigIntStats} from 'node:fs'
import {homedir} from 'node:os'
import {basename, dirname, isAbsolute, join, relative, sep} from 'node:path'
import {promisify} from 'node:util'

const bwrap = '/usr/bin/bwrap'
const systemPath = '/usr/local/bin:/usr/bin:/bin'
const exec = promisify(execFile)
export const claudeGatewayInSandbox = '/etc/threads-claude-gateway.json'

export class WorkspaceIsolationFailure extends Error {
  constructor(detail = '请检查 Linux/WSL2、bubblewrap 及用户命名空间。') {
    super(`工作副本隔离不可用。${detail}`)
  }
}

function inside(root: string, path: string) {
  const child = relative(root, path)
  return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`)
}

function optionalExists(path: string) {
  try { lstatSync(path); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// The native terminal sandbox is a second boundary. Confirm that the host
// permits it to start from inside our filesystem/process namespace.
async function checkNamespaces(signal: AbortSignal) {
  if (process.platform !== 'linux' || !existsSync(bwrap)) throw new WorkspaceIsolationFailure()
  try {
    const runtime = ['--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev']
    await exec(bwrap, ['--die-with-parent', '--unshare-all', '--share-net', ...runtime, '--',
      bwrap, '--die-with-parent', '--unshare-all', ...runtime, '--', '/usr/bin/true'],
    {cwd: '/', env: {}, signal, timeout: 2500, maxBuffer: 4096})
  } catch {
    if (signal.aborted) throw new Error('执行已取消。')
    throw new WorkspaceIsolationFailure()
  }
}

type WorkspaceProvider =
  | {kind: 'claude'; policy: (paths: {home: string; profile: string}) => object; gateway?: string | {entry:number;profile:number}}
  | {kind: 'agy'; settings: string}

const agyWorkspaceConfig = [
  '.agents/hooks.json', '.agents/mcp_config.json', '.agents/plugins', '.agents/plugins.json',
  '.agents/workflows', '.agents/workflows.json', '.agents/agents', '.agents/agents.json',
  '.agents/skills', '.agents/skills.json', '.gemini/config.json',
]

const claudeMountFiles = ['.env', '.env.local', '.env.development', '.env.development.local',
  '.env.production', '.env.production.local', '.env.test', '.env.test.local', '.npmrc', '.yarnrc', '.yarnrc.yml',
  'bunfig.toml', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', '.gitmodules']
const claudeMountDirectories = ['.claude','.claude/agents','.claude/commands','.claude/.cc-writes','node_modules','node_modules/.bin']

// Claude's credential scrubber bind-mounts these files and can leave targets
// behind after exit. Own only fresh targets and never clean up an edited one.
function reserveClaudeMounts(cwd: string, owned: Map<string,BigIntStats>) {
  for (const name of claudeMountFiles) {
    const path = join(cwd,name)
    let descriptor: number
    try { descriptor = openSync(path,'wx',0o600) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    try { owned.set(path,fstatSync(descriptor,{bigint:true})) }
    finally { closeSync(descriptor) }
  }
  for (const name of claudeMountDirectories) {
    const path = join(cwd,name)
    if (!lstatSync(dirname(path),{throwIfNoEntry:false})?.isDirectory()) continue
    try { mkdirSync(path,{mode:0o700}) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    owned.set(path,lstatSync(path,{bigint:true}))
  }
}

function releaseClaudeMounts(owned: Map<string,BigIntStats>) {
  for (const [path,created] of [...owned].reverse()) {
    const current = lstatSync(path,{bigint:true,throwIfNoEntry:false})
    if (!current || current.dev!==created.dev || current.ino!==created.ino) continue
    if (current.isDirectory() && created.isDirectory() && current.mode===created.mode) {
      try { rmdirSync(path) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
      }
    } else if (current.isFile() && created.isFile() && current.size===0n &&
               current.mtimeNs===created.mtimeNs && current.ctimeNs===created.ctimeNs) unlinkSync(path)
  }
}

export async function nativeWorkspaceLaunch(binary: string, path: string, provider: WorkspaceProvider, signal: AbortSignal,
  execution: 'workspace' | 'research' = 'workspace') {
  const home = realpathSync(homedir())
  if (!isAbsolute(path) || !statSync(path).isDirectory()) {
    throw new WorkspaceIsolationFailure('需要绝对工作副本路径。')
  }
  const cwd = realpathSync(path)
  const configuredProfile = provider.kind === 'claude' ? process.env.CLAUDE_CONFIG_DIR || join(home, '.claude') : join(home, '.gemini')
  if (!isAbsolute(configuredProfile)) throw new WorkspaceIsolationFailure('本机 CLI 配置必须使用绝对路径。')
  const profile = existsSync(configuredProfile) ? realpathSync(configuredProfile) : configuredProfile
  if (cwd === '/' || inside(cwd, home) || inside(cwd, profile) || inside(profile, cwd) ||
      ['/usr', '/etc', '/dev', '/proc', '/sys', '/run', '/bin', '/sbin', '/lib', '/lib64'].some(root => inside(root, cwd))) {
    throw new WorkspaceIsolationFailure('工作副本与系统目录或本机配置重叠。')
  }
  if (execution === 'research' && ['.git', 'node_modules'].some(name => optionalExists(join(cwd, name)))) {
    throw new WorkspaceIsolationFailure('研究需要不含 Git 元数据或已安装依赖的提交快照。')
  }
  if (provider.kind === 'agy' && agyWorkspaceConfig.some(file => optionalExists(join(cwd, file)))) {
    throw new WorkspaceIsolationFailure('Antigravity 工作副本含可执行的项目配置。')
  }
  const candidate = isAbsolute(binary) ? binary : systemPath.split(':')
    .map(dir => join(dir, binary)).find(file => existsSync(file))
  if (!candidate || !existsSync(candidate)) throw new WorkspaceIsolationFailure('找不到已安装的 CLI。')
  const executable = realpathSync(candidate)
  if (inside(cwd, executable)) throw new WorkspaceIsolationFailure('CLI 必须安装在工作副本之外。')
  await checkNamespaces(signal)

  const directory = mkdtempSync('/tmp/threads-native-')
  const owned = new Map<string,BigIntStats>()
  const cleanup = () => {
    try { releaseClaudeMounts(owned) }
    finally { rmSync(directory, {recursive:true,force:true}) }
  }
  const args = ['--die-with-parent', '--unshare-all', '--share-net', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp']
  function mount(source: string, target = source, writable = false) {
    args.push(writable ? '--bind' : '--ro-bind', source, target)
  }
  function replace(target: string, value: string) {
    const file = join(directory, basename(target))
    writeFileSync(file, value, {mode: 0o600, flag: 'wx'})
    mount(file, target)
  }
  const env: NodeJS.ProcessEnv = {HOME: home, PATH: systemPath, TMPDIR: '/tmp', LANG: 'C.UTF-8', TERM: 'dumb',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'}
  try {
    for (const system of ['/usr', '/bin', '/lib', '/lib64', '/etc/ssl', '/etc/ca-certificates', '/etc/ld.so.cache',
      '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/localtime', '/etc/passwd', '/etc/group']) {
      if (existsSync(system)) mount(system)
    }
    const runtime = realpathSync(process.execPath)
    const runtimeDir = dirname(runtime)
    const externalNode = !inside('/usr', runtime) && !inside(cwd, runtime) && !inside(profile, runtime)
    const privateSocat = provider.kind === 'claude' && process.arch === 'x64' &&
      !['/usr/bin/socat','/usr/local/bin/socat','/bin/socat'].some(existsSync) &&
      existsSync(join(home,'.threads-local','tools','socat','usr','bin','socat'))
    if (provider.kind === 'claude' && (externalNode || privateSocat)) {
      // The native credential scrubber limits the shell to system paths.
      // Publish only known executables there, using a private ephemeral layer.
      const bin = '/usr/local/bin'
      args.push('--overlay-src',bin,'--tmp-overlay',bin)
      if (externalNode) {
        mount(runtime,join(bin,'node'))
        const nodeModules = join(dirname(runtimeDir),'lib','node_modules','npm')
        if (basename(runtimeDir)==='bin' && existsSync(nodeModules)) {
          mount(nodeModules,'/opt/threads-node/npm')
          for (const command of ['npm','npx']) {
            args.push('--symlink',`/opt/threads-node/npm/bin/${command}-cli.js`,join(bin,command))
          }
        }
      }
      if (privateSocat) {
        mount(join(home,'.threads-local','tools','socat'),'/opt/threads-socat')
        const wrapper = join(directory,'socat')
        writeFileSync(wrapper,'#!/bin/sh\nexport LD_LIBRARY_PATH=/opt/threads-socat/usr/lib/x86_64-linux-gnu\nexec /opt/threads-socat/usr/bin/socat "$@"\n',
          {mode:0o700,flag:'wx'})
        mount(wrapper,join(bin,'socat'))
      }
      args.push('--remount-ro',bin)
    } else if (externalNode) {
      // Keep installed Node tools available without mounting other personal executables.
      const prefix = dirname(runtimeDir)
      if (basename(runtimeDir) === 'bin' && existsSync(join(prefix, 'lib', 'node_modules', 'npm'))) mount(prefix)
      else mount(runtime)
      env.PATH = `${runtimeDir}:${systemPath}`
    }
    if (!inside('/usr', executable)) mount(executable)
    args.push('--dir', home)
    if (provider.kind === 'claude') {
      if (existsSync(profile)) mount(profile, profile, true)
      const global = join(home, '.claude.json')
      if (existsSync(global)) mount(global)
      if (process.env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = profile
      if (provider.gateway) {
        if(typeof provider.gateway==='string') mount(provider.gateway,claudeGatewayInSandbox)
        else args.push('--ro-bind-fd',String(provider.gateway.entry),claudeGatewayInSandbox,
          '--ro-bind-fd',String(provider.gateway.profile),join(profile,'settings.json'))
        env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1'
      }
      replace('/etc/claude-code/managed-settings.json', JSON.stringify(provider.policy({home,profile})))
      env.DISABLE_AUTOUPDATER = '1'
    } else {
      // Mount the vendor's state directories. Keep other Gemini tooling and
      // executable customizations outside this process's file view.
      for (const name of ['antigravity-cli','antigravity']) {
        const target = join(profile,name)
        if (existsSync(target)) mount(target, target, true)
      }
      const global = join(profile,'config','config.json')
      if (optionalExists(global)) mount(global)
      const bus = `/run/user/${process.getuid?.()}/bus`
      if (existsSync(bus) && statSync(bus).isSocket() && process.env.DBUS_SESSION_BUS_ADDRESS === `unix:path=${bus}`) {
        // agy can use the existing OS keyring for its own login.
        mount(bus)
        env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${bus}`
      }
      const settings = join(profile, 'antigravity-cli', 'settings.json')
      if (optionalExists(settings)) replace(settings, provider.settings)
      for (const config of ['antigravity-cli/hooks.json','antigravity-cli/mcp_config.json','antigravity-cli/plugins.json']) {
        const target = join(profile, config)
        if (optionalExists(target)) replace(target, '')
      }
      for (const config of ['antigravity-cli/plugins', 'antigravity-cli/skills']) {
        const target = join(profile, config)
        if (optionalExists(target)) args.push('--tmpfs', target, '--remount-ro', target)
      }
      env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
    }
    mount(cwd, cwd, execution === 'workspace')
    if (execution === 'workspace') {
      const git = join(cwd, '.git')
      if (optionalExists(git)) mount(git)
    }
    args.push('--chdir', cwd, '--', executable)
    if (execution === 'workspace' && provider.kind === 'claude' && provider.gateway) reserveClaudeMounts(cwd,owned)
    return {binary: bwrap, args, cwd, env, cleanup}
  } catch {
    cleanup()
    throw new WorkspaceIsolationFailure('无法构建隔离文件视图。')
  }
}

export function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function reportedModel(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,127}$/iu.test(value) ? value : undefined
}
