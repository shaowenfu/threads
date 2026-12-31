import {execFile} from 'node:child_process'
import {lstat, readdir, realpath, stat} from 'node:fs/promises'
import {homedir} from 'node:os'
import {dirname, isAbsolute, join, resolve} from 'node:path'
import {promisify} from 'node:util'

const execFileAsync = promisify(execFile)

export const DIRECTORY_ENTRY_LIMIT = 200
const GH_TIMEOUT_MS = 15_000
const CLONE_TIMEOUT_MS = 300_000
const MAX_OUTPUT_BYTES = 1024 * 1024

export type DirectoryEntry = {name:string; path:string}
export type DirectoryListing = {path:string; parent:string|null; entries:DirectoryEntry[]}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/
const REPO = /^[A-Za-z0-9._-]{1,100}$/
const SHORTHAND = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/
// The URL form is matched on the raw text so that dot segments, encoded
// characters, userinfo, ports, queries and fragments are rejected rather than
// silently normalised away by the URL parser.
const URL_FORM = /^https:\/\/github\.com\/([^/?#@\\%]+)\/([^/?#@\\%]+)\/?$/i

async function isDirectory(path:string):Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

export async function browseDirectories(path?:string):Promise<DirectoryListing> {
  let target = homedir()
  if (path !== undefined) {
    if (typeof path !== 'string' || path.length === 0 || path.includes('\0') || !isAbsolute(path))
      throw new Error('目录路径必须是绝对路径')
    target = path
  }
  let real:string
  try {
    real = await realpath(target)
  } catch {
    throw new Error('目录不存在或无法访问')
  }
  if (!await isDirectory(real)) throw new Error('指定路径不是目录')
  let dirents
  try {
    dirents = await readdir(real, {withFileTypes:true})
  } catch {
    throw new Error('无法读取该目录')
  }
  const names = dirents
    // Symlinked directories report isDirectory() === false, so only real
    // directories survive.
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
    .slice(0, DIRECTORY_ENTRY_LIMIT)
  const parent = dirname(real)
  return {
    path: real,
    parent: parent === real ? null : parent,
    entries: names.map(name => ({name, path: join(real, name)}))
  }
}

export function normalizeRepo(input:string):string {
  if (typeof input !== 'string') throw new Error('仓库名称无效')
  const text = input.trim()
  let owner:string|undefined
  let name:string|undefined
  const url = URL_FORM.exec(text)
  if (url) {
    owner = url[1]
    name = url[2]
  } else {
    const shorthand = SHORTHAND.exec(text)
    if (!shorthand) throw new Error('只接受 GitHub 的 owner/repo 或 https://github.com/owner/repo')
    owner = shorthand[1]
    name = shorthand[2]
  }
  if (name.toLowerCase().endsWith('.git')) name = name.slice(0, -4)
  if (!OWNER.test(owner) || !REPO.test(name) || name.toLowerCase().endsWith('.git') || name.startsWith('-') || name.startsWith('.') && !/^\.[A-Za-z0-9_-]/.test(name) || name.endsWith('.'))
    throw new Error('仓库名称无效')
  return `${owner}/${name}`
}

export async function githubRepos():Promise<{repos:string[]}> {
  try {
    const {stdout} = await execFileAsync('gh', ['repo', 'list', '--json', 'nameWithOwner', '--limit', '100'], {
      timeout: GH_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
      env: {...process.env, GH_PROMPT_DISABLED:'1', GH_NO_UPDATE_NOTIFIER:'1', NO_COLOR:'1'}
    })
    const parsed:unknown = JSON.parse(stdout)
    if (!Array.isArray(parsed)) return {repos:[]}
    const repos = new Set<string>()
    for (const item of parsed) {
      const name = (item as {nameWithOwner?:unknown} | null)?.nameWithOwner
      if (typeof name !== 'string') continue
      try {
        repos.add(normalizeRepo(name))
      } catch {
        // Names that are not plain owner/repo pairs are never offered.
      }
    }
    return {repos:[...repos]}
  } catch {
    // gh missing, not logged in, timed out or returned unexpected output.
    return {repos:[]}
  }
}

export async function cloneRepo(repo:string, destination:string, options?:{timeoutMs?:number}):Promise<void> {
  const normalized = normalizeRepo(repo)
  if (typeof destination !== 'string' || destination.length === 0 || destination.includes('\0') || !isAbsolute(destination))
    throw new Error('目标路径必须是绝对路径')
  const target = resolve(destination)
  let exists = false
  try {
    await lstat(target)
    exists = true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new Error('无法检查目标路径')
  }
  if (exists) throw new Error('目标目录已存在，拒绝覆盖')
  if (!await isDirectory(dirname(target))) throw new Error('目标目录的上级目录不存在')
  const timeout = typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : CLONE_TIMEOUT_MS
  try {
    await execFileAsync('git', [
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'protocol.allow=never',
      '-c', 'protocol.https.allow=always',
      'clone', '--', `https://github.com/${normalized}.git`, target
    ], {
      timeout,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
      env: {...process.env, GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE:'never'}
    })
  } catch (error) {
    const timedOut = (error as {killed?:unknown}).killed === true
    throw new Error(timedOut ? '克隆超时，已中止' : '克隆仓库失败，请检查网络与 GitHub 登录状态')
  }
}
