import {execFileSync} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {closeSync, lstatSync, mkdirSync, openSync, readFileSync, statSync} from 'node:fs'
import {release} from 'node:os'
import {isAbsolute, join, resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'

type ThreadStatus = 'open' | 'done'
type MessageKind = 'message' | 'created' | 'done' | 'reopened'

type Thread = {id: string; title: string; status: ThreadStatus; createdAt: number}
type Message = {id: string; threadId: string | null; kind: MessageKind; text: string; createdAt: number}
type Project = {id: string; name: string; path: string; environment: string}
type ProjectDetails = Omit<Project, 'id'>
type Action = {type: 'createProject'; project: ProjectDetails}
  | {type: 'editProject'; projectId: string; project: ProjectDetails}
  | {type: 'createThread'; projectId: string; title: string; text: string}
  | {type: 'split'; projectId: string; titles: string[]}
  | {type: 'setStatus'; projectId: string; threadId: string; status: ThreadStatus}
  | {type: 'message'; projectId: string; threadId: string | null; text: string}

export class WorkbenchError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const repoPath = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const localEnvironment = detectEnvironment()
const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu

function detectEnvironment() {
  const environmentNames: Record<string, string> = {linux: 'Linux', darwin: 'macOS', win32: 'Windows', freebsd: 'FreeBSD'}
  if (process.platform !== 'linux' || !/microsoft|wsl/iu.test(release())) {
    return environmentNames[process.platform] ?? process.platform
  }
  let distro = process.env.WSL_DISTRO_NAME?.trim()
  if (!distro) {
    try {
      distro = /^NAME="?([^"\n]+)"?$/mu.exec(readFileSync('/etc/os-release', 'utf8'))?.[1]
    } catch {
      return 'WSL'
    }
  }
  return distro ? `WSL · ${distro}` : 'WSL'
}

function readText(value: unknown, label: string, limit: number, optional = false) {
  if (value === undefined && optional) return ''
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0') || value.length > limit) {
    throw new WorkbenchError(400, `${label}格式无效，最多允许 ${limit} 个字符。`)
  }
  const text = value.trim()
  if (!text && !optional) throw new WorkbenchError(400, `请输入${label}。`)
  return text
}

function readId(value: unknown, label: string) {
  if (typeof value !== 'string' || value.length !== 36 || !uuidPattern.test(value)) {
    throw new WorkbenchError(400, `${label}格式无效。`)
  }
  return value.toLowerCase()
}

function readRequest(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkbenchError(400, '操作必须是 JSON 对象。')
  }
  const input = value as Record<string, unknown>
  const requestId = readId(input.requestId, '请求编号')
  return {requestId, action: readAction(input)}
}

function readAction(input: Record<string, unknown>): Action {
  const type = input.type
  if (type === 'createProject' || type === 'editProject') {
    const name = readText(input.name, '项目名称', 200)
    const path = readText(input.path, '项目目录', 4096, true)
    if (path && !isAbsolute(path)) throw new WorkbenchError(400, '请输入绝对的项目目录。')
    const project = {name, path: path ? resolve(path) : '', environment: readText(input.environment, '环境标签', 100, true) || localEnvironment}
    return type === 'createProject'
      ? {type, project}
      : {type, project, projectId: readId(input.projectId, '项目编号')}
  }
  if (type === 'createThread') {
    return {type, projectId: readId(input.projectId, '项目编号'), title: readText(input.title, '会话标题', 200),
      text: readText(input.text, '消息', 32_000, true)}
  }
  if (type === 'split') {
    if (!Array.isArray(input.titles) || input.titles.length < 1 || input.titles.length > 12) {
      throw new WorkbenchError(400, '请提供 1 到 12 个会话标题。')
    }
    return {type, projectId: readId(input.projectId, '项目编号'),
      titles: input.titles.map(title => readText(title, '会话标题', 200))}
  }
  if (type === 'setStatus') {
    if (input.status !== 'open' && input.status !== 'done') throw new WorkbenchError(400, '会话状态无效。')
    const status: ThreadStatus = input.status
    return {type, projectId: readId(input.projectId, '项目编号'), threadId: readId(input.threadId, '会话编号'), status}
  }
  if (type === 'message') {
    return {type, projectId: readId(input.projectId, '项目编号'),
      threadId: input.threadId == null ? null : readId(input.threadId, '会话编号'), text: readText(input.text, '消息', 32_000)}
  }
  throw new WorkbenchError(400, '无法识别此操作。')
}

function checkProjectDirectory(path: string) {
  if (!path) return
  try {
    if (statSync(path).isDirectory()) return
  } catch {
    // A missing or inaccessible path is invalid.
  }
  throw new WorkbenchError(400, '项目目录不存在或无法访问。')
}

function getBranch(path: string) {
  if (!path) return ''
  try {
    return execFileSync('git', ['-C', path, 'symbolic-ref', '--quiet', '--short', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500, maxBuffer: 4096,
    }).trim()
  } catch {
    return ''
  }
}

function openDatabase(home: string) {
  if (!isAbsolute(home)) throw new Error('THREADS_HOME 必须是绝对路径。')
  mkdirSync(home, {recursive: true, mode: 0o700})
  const owner = process.getuid?.()
  const directory = lstatSync(home)
  if (!directory.isDirectory() || (owner !== undefined && (directory.uid !== owner || (directory.mode & 0o022) !== 0))) {
    throw new Error('工作台需要当前用户独占写权限的目录。')
  }

  const path = join(home, 'workbench.sqlite')
  try {
    closeSync(openSync(path, 'wx', 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const file = lstatSync(path)
  if (!file.isFile() || file.nlink !== 1 || (owner !== undefined && (file.uid !== owner || (file.mode & 0o077) !== 0))) {
    throw new Error('工作台需要当前用户独占访问权限的数据库文件。')
  }
  return new DatabaseSync(path, {timeout: 5000})
}

export function openWorkbench(home: string) {
  const db = openDatabase(home)
  function transaction<T>(operation: () => T, begin = 'BEGIN IMMEDIATE'): T {
    db.exec(begin)
    try {
      const result = operation()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  try {
    transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          path TEXT NOT NULL,
          environment TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS threads (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id),
          status TEXT NOT NULL CHECK (status IN ('open', 'done')),
          title TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE (project_id, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id),
          thread_id TEXT,
          kind TEXT NOT NULL CHECK (kind IN ('message', 'created', 'done', 'reopened')),
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          FOREIGN KEY (project_id, thread_id) REFERENCES threads(project_id, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS receipts (
          request_id TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          result_id TEXT NOT NULL
        ) STRICT;
      `)
      const initialized = db.prepare('INSERT OR IGNORE INTO state (id, version) VALUES (1, 0)').run()
      if (initialized.changes) {
        db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run(randomUUID(), 'Threads', repoPath, localEnvironment)
      }
    })
  } catch (error) {
    db.close()
    throw error
  }

  const findProject = db.prepare('SELECT id FROM projects WHERE id = ?')
  const findThread = db.prepare('SELECT id, title, status FROM threads WHERE project_id = ? AND id = ?')
  const findReceipt = db.prepare('SELECT fingerprint, result_id AS id FROM receipts WHERE request_id = ?')
  const addMessage = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)')

  function record(projectId: string, threadId: string | null, kind: MessageKind, text: string) {
    const id = randomUUID()
    addMessage.run(id, projectId, threadId, kind, text, Date.now())
    return id
  }

  function requireThread(projectId: string, threadId: string) {
    const thread = findThread.get(projectId, threadId) as Pick<Thread, 'title' | 'status'> | undefined
    if (!thread) throw new WorkbenchError(404, '找不到此会话。')
    return thread
  }

  function createThread(projectId: string, title: string) {
    const id = randomUUID()
    db.prepare("INSERT INTO threads VALUES (?, ?, 'open', ?, ?)").run(id, projectId, title, Date.now())
    record(projectId, id, 'created', title)
    return id
  }

  function applyAction(action: Action) {
    if (action.type === 'createProject') {
      const {name, path, environment} = action.project
      checkProjectDirectory(path)
      const id = randomUUID()
      db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run(id, name, path, environment)
      return {id, changed: true}
    }
    const projectId = action.projectId
    if (!findProject.get(projectId)) throw new WorkbenchError(404, '找不到此项目。')
    if (action.type === 'editProject') {
      const {name, path, environment} = action.project
      checkProjectDirectory(path)
      const result = db.prepare(`
        UPDATE projects SET name = ?, path = ?, environment = ?
        WHERE id = ? AND (name != ? OR path != ? OR environment != ?)
      `).run(name, path, environment, projectId, name, path, environment)
      return {id: projectId, changed: Boolean(result.changes)}
    }
    if (action.type === 'createThread') {
      const id = createThread(projectId, action.title)
      if (action.text) record(projectId, id, 'message', action.text)
      return {id, changed: true}
    }
    if (action.type === 'split') {
      const [id] = action.titles.map(title => createThread(projectId, title))
      return {id, changed: true}
    }
    if (action.type === 'setStatus') {
      const {threadId, status} = action
      const thread = requireThread(projectId, threadId)
      if (thread.status === status) return {id: threadId, changed: false}
      db.prepare('UPDATE threads SET status = ? WHERE id = ?').run(status, threadId)
      record(projectId, threadId, status === 'done' ? 'done' : 'reopened', thread.title)
      return {id: threadId, changed: true}
    }
    if (action.threadId && requireThread(projectId, action.threadId).status === 'done') {
      throw new WorkbenchError(409, '子会话已完成，请先重新打开。')
    }
    return {id: record(projectId, action.threadId, 'message', action.text), changed: true}
  }

  return {
    action(input: unknown) {
      const {requestId, action} = readRequest(input)
      const fingerprint = createHash('sha256').update(JSON.stringify(action)).digest('hex')
      return transaction(() => {
        const receipt = findReceipt.get(requestId) as {id: string; fingerprint: string} | undefined
        if (receipt) {
          if (receipt.fingerprint !== fingerprint) throw new WorkbenchError(409, '该请求编号已用于其他操作。')
          return {id: receipt.id, changed: false}
        }
        const result = applyAction(action)
        db.prepare('INSERT INTO receipts VALUES (?, ?, ?)').run(requestId, fingerprint, result.id)
        if (result.changed) db.exec('UPDATE state SET version = version + 1 WHERE id = 1')
        return result
      })
    },
    state() {
      const {version, projects} = transaction(() => {
        const {version} = db.prepare('SELECT version FROM state').get() as {version: number}
        const projects = (db.prepare('SELECT id, name, path, environment FROM projects ORDER BY rowid').all() as Project[])
          .map(project => ({...project, threads: [] as Thread[], messages: [] as Message[]}))
        const byId = new Map(projects.map(project => [project.id, project]))
        const threads = db.prepare(`
          SELECT id, project_id AS projectId, title, status, created_at AS createdAt FROM threads ORDER BY rowid
        `).all() as (Thread & {projectId: string})[]
        const messages = db.prepare(`
          SELECT id, project_id AS projectId, thread_id AS threadId, kind, text, created_at AS createdAt FROM messages ORDER BY rowid
        `).all() as (Message & {projectId: string})[]
        for (const {projectId, ...thread} of threads) byId.get(projectId)?.threads.push(thread)
        for (const {projectId, ...message} of messages) byId.get(projectId)?.messages.push(message)
        return {version, projects}
      }, 'BEGIN')
      return {version, projects: projects.map(project => ({...project, branch: getBranch(project.path)}))}
    },
    close() {
      db.close()
    },
  }
}
