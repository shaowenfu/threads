import {execFileSync} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {closeSync, lstatSync, mkdirSync, openSync, readFileSync, statSync} from 'node:fs'
import {release} from 'node:os'
import {isAbsolute, join, resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import type {Attachment, Binding, History} from './desktop-history.ts'
import type {Activity} from './desktop-activity.ts'

export type ChildProvider = 'antigravity'|'claude'
type ThreadStatus = 'open' | 'done'
type MessageKind = 'message' | 'created' | 'done' | 'reopened' | 'prompt' | 'reply' | 'activity'
type Coordinator = {id:string; name:string}
type Check = {path:string; session:Coordinator; coordinatorId?:string}
export type Delivery = {
  messageId:string; projectId:string; threadId:string|null; sessionId:string; createdAt:number
  provider?:ChildProvider; delivery:'native'|'held'|'sent'|'waiting'|'sending'|'queued'|'running'|'answered'|'cancelled'|'failed'|'unknown'
  queueId:string|null; turnId:string|null
}
export type DeliveryUpdate = {
  delivery:Delivery['delivery']; queueId?:string; turnId?:string; reply?:string; error?:string
}

type Thread = {id: string; title: string; status: ThreadStatus; createdAt: number;
  provider?:ChildProvider; sessionId?:string; sessionName?:string; sessionStatus?:string}
export type Message = {
  id:string; threadId:string|null; kind:MessageKind; text:string; createdAt:number
  source?:'desktop'; sessionName?:string; images?:Attachment[]; activity?:Activity
}
type Project = {id: string; name: string; path: string; environment: string}
type ProjectDetails = Omit<Project, 'id'>
type Reporter = {threadId:string; sessionId:string; provider?:ChildProvider}
type Action = {type: 'createProject'; project: ProjectDetails}
  | {type: 'bindCoordinator'; projectId:string; sessionId:string|null}
  | {type: 'sendCoordinator'; projectId:string; sessionId:string; text:string; reporter?:Reporter}
  | {type: 'cancelCoordinator'; projectId:string; messageId:string}
  | {type:'bindThread'; provider?:ChildProvider; projectId:string; threadId:string; sessionId:string|null}
  | {type:'sendThread'; provider?:ChildProvider; projectId:string; threadId:string; sessionId:string; text:string}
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

export function readRequest(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkbenchError(400, '操作必须是 JSON 对象。')
  }
  const input = value as Record<string, unknown>
  const requestId = readId(input.requestId, '请求编号')
  return {requestId, action: readAction(input)}
}

function childProvider(value:unknown):ChildProvider {
  if (value === 'claude' || value === 'antigravity') return value
  throw new WorkbenchError(400,'请选择子会话来源。')
}

function readAction(input: Record<string, unknown>): Action {
  const type = input.type
  if (type === 'bindCoordinator') return {type, projectId:readId(input.projectId,'项目编号'),
    sessionId:input.sessionId === null ? null : readId(input.sessionId,'Codex 会话编号')}
  if (type === 'sendCoordinator') return {type, projectId:readId(input.projectId,'项目编号'),
    sessionId:readId(input.sessionId,'Codex 会话编号'), text:readText(input.text,'消息',32_000)}
  if (type === 'cancelCoordinator') return {type, projectId:readId(input.projectId,'项目编号'),
    messageId:readId(input.messageId,'消息编号')}
  if (type === 'bindThread' || type === 'sendThread') {
    const projectId = readId(input.projectId,'项目编号')
    const threadId = readId(input.threadId,'子会话编号')
    if (type === 'bindThread' && input.sessionId === null) return {type,projectId,threadId,sessionId:null}
    const sessionId = readId(input.sessionId,'会话编号')
    // Keep the original receipt fingerprint for existing Antigravity requests.
    const provider = childProvider(type === 'sendThread' && input.provider === undefined ? 'antigravity' : input.provider)
    const target = {projectId,threadId,sessionId,provider:provider === 'claude' ? provider : undefined}
    if (type === 'sendThread') return {type,...target,text:readText(input.text,'消息',32_000)}
    return {type,...target}
  }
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
        CREATE TABLE IF NOT EXISTS coordinators (
          project_id TEXT PRIMARY KEY REFERENCES projects(id),
          session_id TEXT NOT NULL,
          name TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS desktop_sync (
          project_id TEXT PRIMARY KEY REFERENCES coordinators(project_id) ON DELETE CASCADE,
          last_turn TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS desktop_activity (
          project_id TEXT NOT NULL REFERENCES coordinators(project_id) ON DELETE CASCADE,
          turn_id TEXT NOT NULL,
          prompt_id TEXT NOT NULL,
          data TEXT NOT NULL,
          PRIMARY KEY(project_id,turn_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS desktop_items (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES coordinators(project_id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK (kind IN ('prompt','reply')),
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          images TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS deliveries (
          message_id TEXT PRIMARY KEY REFERENCES messages(id),
          session_id TEXT NOT NULL,
          session_name TEXT NOT NULL,
          delivery TEXT NOT NULL,
          queue_id TEXT,
          turn_id TEXT,
          reply_id TEXT UNIQUE REFERENCES messages(id),
          error TEXT
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS one_pending_per_session ON deliveries(session_id)
          WHERE delivery IN ('sending','queued','running');
        CREATE INDEX IF NOT EXISTS delivery_by_session ON deliveries(session_id);
        CREATE TABLE IF NOT EXISTS child_bindings (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id),
          session_id TEXT NOT NULL UNIQUE,
          session_name TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS child_reports (
          message_id TEXT PRIMARY KEY REFERENCES deliveries(message_id),
          thread_id TEXT NOT NULL REFERENCES threads(id),
          session_id TEXT NOT NULL,
          submitted_at INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS coordinator_requests (
          message_id TEXT PRIMARY KEY REFERENCES deliveries(message_id),
          coordinator_id TEXT NOT NULL
        ) STRICT;
      `)
      // Older workbenches only allowed Antigravity children. Preserve their
      // provider on historical messages even if a thread is later rebound.
      if (!db.prepare("SELECT 1 FROM pragma_table_info('child_bindings') WHERE name='provider'").get()) {
        db.exec(`
          ALTER TABLE child_bindings ADD COLUMN provider TEXT NOT NULL DEFAULT 'antigravity';
          ALTER TABLE child_reports ADD COLUMN provider TEXT NOT NULL DEFAULT 'antigravity';
          ALTER TABLE deliveries ADD COLUMN provider TEXT;
          ALTER TABLE deliveries ADD COLUMN source TEXT;
          UPDATE deliveries SET provider='antigravity'
            WHERE message_id IN (SELECT id FROM messages WHERE thread_id IS NOT NULL);
          CREATE UNIQUE INDEX claude_prompt ON deliveries(session_id,turn_id) WHERE provider='claude' AND turn_id IS NOT NULL;
        `)
      }
      const initialized = db.prepare('INSERT OR IGNORE INTO state (id, version) VALUES (1, 0)').run()
      if (initialized.changes) {
        db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run(randomUUID(), 'Threads', repoPath, localEnvironment)
      }
    })
  } catch (error) {
    db.close()
    throw error
  }

  const findProject = db.prepare('SELECT path FROM projects WHERE id = ?')
  const findCoordinator = db.prepare('SELECT session_id AS id, name FROM coordinators WHERE project_id=?')
  const bindings = db.prepare(`
    SELECT c.project_id AS projectId, c.session_id AS sessionId, p.path, s.last_turn AS lastTurn
    FROM coordinators c JOIN projects p ON p.id=c.project_id LEFT JOIN desktop_sync s ON s.project_id=p.id`)
  const webTurn = db.prepare(`SELECT d.message_id AS id FROM deliveries d JOIN messages m ON m.id=d.message_id
    WHERE m.thread_id IS NULL AND m.project_id=? AND d.session_id=? AND (d.turn_id=? OR d.message_id IN (SELECT value FROM json_each(?)))`)
  const saveDesktop = db.prepare(`
    INSERT INTO desktop_items (id,project_id,kind,text,created_at,images) VALUES (?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET text=excluded.text,images=excluded.images,created_at=excluded.created_at
    WHERE text<>excluded.text OR images<>excluded.images OR created_at<>excluded.created_at`)
  const findActivity = db.prepare(`SELECT a.data FROM desktop_activity a
    JOIN coordinators c ON c.project_id=a.project_id
    WHERE a.project_id=? AND c.session_id=? AND a.turn_id=?`)
  const saveActivity = db.prepare(`
    INSERT INTO desktop_activity (project_id,turn_id,prompt_id,data) VALUES (?,?,?,?)
    ON CONFLICT(project_id,turn_id) DO UPDATE SET prompt_id=excluded.prompt_id,data=excluded.data
    WHERE prompt_id<>excluded.prompt_id OR data<>excluded.data`)
  const deliveryQuery = `
    SELECT d.message_id AS messageId, m.project_id AS projectId, m.thread_id AS threadId, d.session_id AS sessionId,
      d.provider, coalesce(a.submitted_at,m.created_at) AS createdAt, d.delivery, d.queue_id AS queueId, d.turn_id AS turnId
    FROM deliveries d JOIN messages m ON m.id=d.message_id LEFT JOIN child_reports a ON a.message_id=d.message_id`
  const pending = db.prepare(deliveryQuery + " WHERE d.delivery IN ('waiting','sending','sent','held','queued','running')")
  // Consider only the latest send. A newer completed turn must never expose
  // an earlier unconfirmed delivery to an unrelated Stop event.
  const latestChildDelivery = db.prepare(deliveryQuery + `
    JOIN child_bindings b ON b.thread_id=m.thread_id AND b.session_id=d.session_id
    WHERE b.provider='antigravity' AND d.provider=b.provider
      AND d.rowid=(SELECT max(rowid) FROM deliveries WHERE session_id=? AND provider='antigravity')
      AND d.delivery IN ('sending','running','unknown')`)
  const boundChildren = `FROM child_bindings b JOIN threads t ON t.id=b.thread_id
    JOIN coordinators c ON c.project_id=t.project_id WHERE c.session_id=?`
  const listChildren = db.prepare(`SELECT t.id AS threadId,t.title,t.status ${boundChildren} ORDER BY t.rowid`)
  const findTarget = db.prepare(`SELECT t.project_id AS projectId,b.session_id AS sessionId,b.provider ${boundChildren} AND t.id=?`)
  const reportTarget = db.prepare(`SELECT t.id AS threadId,t.project_id AS projectId,c.session_id AS id,c.name
    FROM child_bindings b JOIN threads t ON t.id=b.thread_id JOIN coordinators c ON c.project_id=t.project_id
    WHERE b.session_id=? AND b.provider=? AND t.status='open'`)
  const liveReports = `FROM child_reports a JOIN deliveries d ON d.message_id=a.message_id
    JOIN messages m ON m.id=a.message_id JOIN threads t ON t.id=a.thread_id AND t.project_id=m.project_id
    JOIN child_bindings b ON b.thread_id=t.id AND b.session_id=a.session_id AND b.provider=a.provider
    JOIN coordinators c ON c.project_id=t.project_id AND c.session_id=d.session_id`
  const reportStatus = db.prepare(`SELECT d.delivery,d.error ${liveReports} WHERE a.session_id=? AND a.message_id=? AND a.provider=?`)
  const waitingReport = db.prepare(`SELECT m.text,a.thread_id AS threadId,a.provider ${liveReports}
    WHERE a.message_id=? AND d.delivery='waiting' AND t.status='open'`)
  const cancelDetached = db.prepare(`UPDATE deliveries SET delivery='cancelled' WHERE delivery='waiting'
    AND message_id NOT IN (SELECT a.message_id ${liveReports} WHERE t.status='open')`)
  const findThread = db.prepare('SELECT id, title, status FROM threads WHERE project_id = ? AND id = ?')
  const findChild = db.prepare('SELECT session_id AS sessionId,provider FROM child_bindings WHERE thread_id=?')
  const claudeBindings = db.prepare(`SELECT b.thread_id AS threadId,b.session_id AS sessionId,b.session_name AS name,
    t.project_id AS projectId,p.path FROM child_bindings b JOIN threads t ON t.id=b.thread_id
    JOIN projects p ON p.id=t.project_id WHERE b.provider='claude'`)
  const claudeTurn = db.prepare(deliveryQuery + `
    JOIN child_bindings b ON b.thread_id=m.thread_id AND b.session_id=d.session_id AND b.provider=d.provider
    WHERE d.provider='claude' AND d.session_id=? AND d.turn_id=?`)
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

  function location(id:string) {
    const row = findProject.get(readId(id,'项目编号'))
    if (!row) throw new WorkbenchError(404, '找不到此项目。')
    return row.path as string
  }

  function applyAction(action: Action, checked?:Check) {
    if (action.type === 'createProject') {
      const {name, path, environment} = action.project
      checkProjectDirectory(path)
      const id = randomUUID()
      db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run(id, name, path, environment)
      return {id, changed: true}
    }
    const projectId = action.projectId
    const pathNow = location(projectId)
    if (action.type === 'bindCoordinator' || action.type === 'sendCoordinator') {
      const {sessionId} = action
      if (sessionId === null) {
        db.prepare('DELETE FROM coordinators WHERE project_id=?').run(projectId)
        return {id:projectId, changed:true}
      }
      if (!checked || checked.path !== pathNow || sessionId !== checked.session.id) {
        throw new WorkbenchError(409,'项目目录或 Codex 会话已变化，请重新选择')
      }
      if (action.type === 'bindCoordinator') {
        if (findCoordinator.get(projectId)?.id === sessionId) return {id:projectId,changed:false}
        db.prepare('INSERT OR REPLACE INTO coordinators VALUES (?, ?, ?)').run(projectId,sessionId,checked.session.name)
        return {id:projectId, changed:true}
      }
      if (findCoordinator.get(projectId)?.id !== sessionId) {
        throw new WorkbenchError(409,'Coordinator 已切换，请确认接收会话')
      }
      const {reporter} = action
      if (reporter && reportTarget.get(reporter.sessionId,reporter.provider ?? 'antigravity')?.threadId !== reporter.threadId) {
        throw new WorkbenchError(409,'子会话的绑定已改变。')
      }
      if (pending.all().some(row => row.sessionId === sessionId && (!reporter || row.delivery === 'waiting'))) {
        throw new WorkbenchError(409,'已有消息在等待 Coordinator 处理。')
      }
      const id = record(projectId,null,'message',action.text)
      db.prepare('INSERT INTO deliveries(message_id,session_id,session_name,delivery) VALUES (?,?,?,?)')
        .run(id,sessionId,checked.session.name,reporter ? 'waiting' : 'sending')
      if (reporter) db.prepare('INSERT INTO child_reports(message_id,thread_id,session_id,provider) VALUES (?,?,?,?)')
        .run(id,reporter.threadId,reporter.sessionId,reporter.provider ?? 'antigravity')
      return {id,changed:true}
    }
    if (action.type === 'cancelCoordinator') {
      const {changes} = db.prepare(`UPDATE deliveries SET delivery='cancelled' WHERE message_id=? AND delivery IN ('waiting','queued')
        AND message_id IN (SELECT id FROM messages WHERE project_id=? AND thread_id IS NULL)`).run(action.messageId,projectId)
      if (!changes) throw new WorkbenchError(409,'此消息已离开队列')
      return {id:action.messageId,changed:true}
    }
    if (action.type === 'bindThread' || action.type === 'sendThread') {
      const {threadId,sessionId} = action
      const thread = requireThread(projectId,threadId)
      const bound = findChild.get(threadId)
      const provider = action.provider ?? 'antigravity'
      const same = bound?.sessionId === sessionId && bound.provider === provider
      if (pending.all().some(d=>d.threadId === threadId)) throw new WorkbenchError(409,'子会话仍在等待回复。')
      if (sessionId === null) {
        db.prepare('DELETE FROM child_bindings WHERE thread_id=?').run(threadId)
        return {id:threadId,changed:Boolean(bound)}
      }
      if (!checked || checked.path !== pathNow || checked.session.id !== sessionId) {
        throw new WorkbenchError(409,'项目或目标会话已变化，请重新选择。')
      }
      if (action.type === 'bindThread') {
        if (same) return {id:threadId,changed:false}
        if (db.prepare('SELECT 1 FROM child_bindings WHERE session_id=?').get(sessionId)) {
          throw new WorkbenchError(409,'该会话已经绑定到其他子会话。')
        }
        db.prepare(`INSERT INTO child_bindings(thread_id,session_id,session_name,provider) VALUES (?,?,?,?) ON CONFLICT(thread_id)
          DO UPDATE SET session_id=excluded.session_id,session_name=excluded.session_name,provider=excluded.provider`)
          .run(threadId,sessionId,checked.session.name,provider)
        return {id:threadId,changed:true}
      }
      if (!same || thread.status !== 'open') throw new WorkbenchError(409,'子会话已关闭或绑定已改变。')
      if (checked.coordinatorId && findCoordinator.get(projectId)?.id !== checked.coordinatorId) {
        throw new WorkbenchError(409,'Coordinator 已更换。')
      }
      const id = record(projectId,threadId,'message',action.text)
      db.prepare("INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider) VALUES (?,?,?,'sending',?)")
        .run(id,sessionId,checked.session.name,provider)
      if (checked.coordinatorId) db.prepare('INSERT INTO coordinator_requests VALUES (?,?)').run(id,checked.coordinatorId)
      return {id,changed:true}
    }
    if (action.type === 'editProject') {
      const {name, path, environment} = action.project
      checkProjectDirectory(path)
      if (path !== pathNow) {
        if (pending.all().some(d=>d.projectId===projectId && d.threadId)) throw new WorkbenchError(409,'子会话仍在等待回复。')
        db.prepare('DELETE FROM child_bindings WHERE thread_id IN (SELECT id FROM threads WHERE project_id=?)').run(projectId)
        db.prepare('DELETE FROM coordinators WHERE project_id=?').run(projectId)
      }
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

  function receipt({requestId,action}:ReturnType<typeof readRequest>) {
    const fingerprint = createHash('sha256').update(JSON.stringify(action)).digest('hex')
    const found = findReceipt.get(requestId)
    if (found && found.fingerprint !== fingerprint) throw new WorkbenchError(409, '该请求编号已用于其他操作。')
    return {fingerprint,id:found?.id as string|undefined}
  }

  return {
    location,
    receipt,
    bindings: () => bindings.all() as Binding[],
    activity(binding:Binding,turnId:string):Activity|undefined {
      const row = findActivity.get(binding.projectId,binding.sessionId,turnId)
      return row && JSON.parse(row.data as string)
    },
    sync(binding:Binding, snapshot:History) {
      return transaction(() => {
        const {projectId,sessionId} = binding
        if (findCoordinator.get(projectId)?.id !== sessionId || location(projectId) !== binding.path) return false
        let changed = false
        for (const turn of snapshot.turns) {
          // Web submissions already have their own delivery record and reply.
          // Do not compare text: intentionally repeated prompts are distinct.
          const web = webTurn.get(projectId,sessionId,turn.id,JSON.stringify(turn.clients))
          const original = web && (turn.entries.find(e=>e.clientId===web.id) ?? turn.entries.find(e=>e.kind==='prompt'))
          // Anchor on the displayed prompt, including when the workbench owns
          // the message and receipt. Desktop and browser timestamps can differ.
          const prompt = turn.entries.findLast(e=>e.kind==='prompt')
          if (prompt && turn.activity) {
            const id = web && original === prompt ? web.id : prompt.id
            if (saveActivity.run(projectId,turn.id,id,JSON.stringify(turn.activity)).changes) changed = true
          }
          for (const entry of turn.entries) {
            // Additional prompts typed in Desktop can share a web-initiated turn.
            if (web && (entry === original || entry.kind === 'reply')) continue
            const {changes} = saveDesktop.run(entry.id,projectId,entry.kind,entry.text,entry.createdAt,JSON.stringify(entry.attachments))
            if (changes) changed = true
          }
        }
        if (binding.lastTurn !== snapshot.latest) {
          db.prepare('INSERT OR REPLACE INTO desktop_sync VALUES (?,?)').run(projectId,snapshot.latest)
        }
        if (changed) db.exec('UPDATE state SET version=version+1')
        return changed
      })
    },
    pending: () => pending.all() as Delivery[],
    claudeBindings: () => claudeBindings.all() as {threadId:string; sessionId:string; name:string; projectId:string; path:string}[],
    claudeTurn: (sessionId:string,promptId:string) => claudeTurn.get(sessionId,promptId) as Delivery|undefined,
    claudePrompt(sessionId:string,promptId:string,text:string,messageId?:string) {
      return transaction(() => {
        const binding = this.claudeBindings().find(b=>b.sessionId===sessionId)
        if (!binding || !promptId || claudeTurn.get(sessionId,promptId)) return false
        const {threadId,projectId,name} = binding
        if (messageId) {
          // Correlate the native prompt with this exact request. A receipt can
          // arrive before the socket write callback or after a timeout.
          const linked = db.prepare(`UPDATE deliveries SET turn_id=?,delivery='running',error=NULL
            WHERE provider='claude' AND session_id=? AND message_id=? AND turn_id IS NULL
              AND delivery IN ('sending','sent','held','unknown')
              AND message_id IN (SELECT id FROM messages WHERE thread_id=?)`)
            .run(promptId,sessionId,messageId,threadId)
          if (!linked.changes) return false
        } else {
          const id = record(projectId,threadId,'message',text)
          db.prepare(`INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider,source,turn_id)
            VALUES (?,?,?,'native','claude','desktop',?)`).run(id,sessionId,name,promptId)
        }
        db.exec('UPDATE state SET version=version+1')
        return true
      })
    },
    childDelivery: (sessionId:string) => latestChildDelivery.get(sessionId) as Delivery|undefined,
    children: (coordinatorId:string) => listChildren.all(coordinatorId),
    target(coordinatorId:string, threadId:string) {
      return findTarget.get(coordinatorId,threadId) as {projectId:string;sessionId:string;provider:ChildProvider}|undefined
    },
    // Only the private child connection can provide a reporter. The HTTP
    // request parser deliberately accepts neither reporter nor a target override.
    report(params:Record<string,unknown>) {
      const sessionId = readId(params.sessionId,'会话编号')
      const provider = childProvider(params.provider ?? 'antigravity')
      const target = reportTarget.get(sessionId,provider) as (Coordinator & {threadId:string;projectId:string})|undefined
      if (!target) throw new WorkbenchError(403,'没有为此子会话绑定可用的 Coordinator。')
      const {projectId,threadId} = target
      return this.action({requestId:readId(params.requestId,'请求编号'),action:{
        type:'sendCoordinator',projectId,sessionId:target.id,text:readText(params.text,'消息',30000),
        reporter:{threadId,sessionId,provider:provider === 'claude' ? provider : undefined},
      }},{path:location(projectId),session:target})
    },
    reportResult: (sessionId:string,messageId:string,provider:unknown='antigravity') => reportStatus.get(sessionId,messageId,childProvider(provider)),
    waitingReport: (messageId:string) => waitingReport.get(messageId) as {text:string;threadId:string;provider:ChildProvider}|undefined,
    result(coordinatorId:string,messageId:string) {
      return db.prepare(`SELECT d.delivery,d.error,r.text AS reply FROM coordinator_requests cr
        JOIN deliveries d ON d.message_id=cr.message_id JOIN messages m ON m.id=d.message_id
        JOIN coordinators c ON c.project_id=m.project_id AND c.session_id=cr.coordinator_id
        LEFT JOIN messages r ON d.reply_id=r.id WHERE cr.coordinator_id=? AND cr.message_id=?`)
        .get(coordinatorId,messageId)
    },
    update(d:Delivery, change:DeliveryUpdate) {
      return transaction(() => {
        const current = db.prepare('SELECT delivery FROM deliveries WHERE message_id=?').get(d.messageId)
        if (current?.delivery !== d.delivery || change.delivery === d.delivery) return false
        if (d.delivery === 'waiting' && change.delivery === 'sending') {
          if (!waitingReport.get(d.messageId)) return false
          db.prepare('UPDATE child_reports SET submitted_at=? WHERE message_id=?').run(Date.now(),d.messageId)
        }
        const reply = change.reply ? record(d.projectId,d.threadId,'message',change.reply) : null
        db.prepare(`UPDATE deliveries SET delivery=?,queue_id=coalesce(?,queue_id),
          turn_id=coalesce(?,turn_id),error=?,reply_id=? WHERE message_id=?`).run(
          change.delivery,change.queueId ?? null,change.turnId ?? null,change.error ?? null,reply,d.messageId)
        db.exec('UPDATE state SET version=version+1')
        return true
      })
    },
    action(request:ReturnType<typeof readRequest>, checked?:Check) {
      const {requestId,action} = request
      return transaction(() => {
        const {fingerprint,id} = receipt(request)
        if (id) return {id, changed:false}
        const result = applyAction(action,checked)
        if (result.changed && ['bindThread','bindCoordinator','editProject','setStatus'].includes(action.type)) {
          cancelDetached.run()
        }
        db.prepare('INSERT INTO receipts VALUES (?, ?, ?)').run(requestId, fingerprint, result.id)
        if (result.changed) db.exec('UPDATE state SET version = version + 1 WHERE id = 1')
        return result
      })
    },
    state() {
      const {version, projects} = transaction(() => {
        const {version} = db.prepare('SELECT version FROM state').get() as {version: number}
        const projects = (db.prepare('SELECT id, name, path, environment FROM projects ORDER BY rowid').all() as Project[])
          .map(project => ({...project, coordinator:(findCoordinator.get(project.id) as Coordinator|undefined) ?? null, threads: [] as Thread[], messages: [] as Message[]}))
        const byId = new Map(projects.map(project => [project.id, project]))
        const threads = db.prepare(`
          SELECT t.id, t.project_id AS projectId, t.title, t.status, t.created_at AS createdAt,
            b.provider,b.session_id AS sessionId, b.session_name AS sessionName
          FROM threads t LEFT JOIN child_bindings b ON b.thread_id=t.id ORDER BY t.rowid
        `).all() as (Thread & {projectId: string})[]
        const messages = db.prepare(`
          SELECT m.id, m.project_id AS projectId, m.thread_id AS threadId, m.text, m.created_at AS createdAt,
            CASE WHEN d.message_id IS NOT NULL THEN 'prompt' WHEN r.reply_id IS NOT NULL THEN 'reply' ELSE m.kind END AS kind,
            coalesce(d.provider,r.provider) AS provider,coalesce(d.source,r.source) AS source,
            CASE WHEN cr.message_id IS NOT NULL THEN 'coordinator' ELSE a.provider END AS sender,
            t.title AS senderTitle,
            CASE WHEN d.source IS NULL THEN d.delivery END AS delivery, d.error, coalesce(d.session_name,r.session_name) AS sessionName
          FROM messages m LEFT JOIN deliveries d ON d.message_id=m.id LEFT JOIN deliveries r ON r.reply_id=m.id
            LEFT JOIN coordinator_requests cr ON cr.message_id=m.id LEFT JOIN child_reports a ON a.message_id=m.id
            LEFT JOIN threads t ON t.id=a.thread_id
          WHERE coalesce(d.source,r.source) IS NULL OR EXISTS (
            SELECT 1 FROM child_bindings b WHERE b.thread_id=m.thread_id AND b.provider='claude'
              AND b.session_id=coalesce(d.session_id,r.session_id))
          ORDER BY m.rowid
        `).all() as (Omit<Message,'images'|'activity'> & {projectId: string})[]
        for (const {projectId,provider,sessionId,sessionName,...thread} of threads) {
          byId.get(projectId)?.threads.push(sessionId ? {...thread,provider,sessionId,sessionName} : thread)
        }
        for (const {projectId, ...message} of messages) byId.get(projectId)?.messages.push(message)
        const desktop = db.prepare(`
          SELECT i.project_id AS projectId, i.id, i.kind, i.text, i.created_at AS createdAt, i.images,
            c.name AS sessionName FROM desktop_items i JOIN coordinators c ON c.project_id=i.project_id ORDER BY i.rowid
        `).all() as {projectId:string; id:string; kind:'prompt'|'reply'; text:string; createdAt:number; images:string; sessionName:string}[]
        for (const {projectId,images,...item} of desktop) {
          byId.get(projectId)?.messages.push({...item,threadId:null,source:'desktop',images:JSON.parse(images)})
        }
        const activity = new Map<string,Activity>()
        for (const row of db.prepare('SELECT prompt_id,data FROM desktop_activity').all()) {
          const data:Activity = JSON.parse(row.data as string)
          if (data.steps.length || data.status === 'running') activity.set(row.prompt_id as string,data)
        }
        for (const project of projects) {
          project.messages.sort((a,b) => a.createdAt-b.createdAt)
          project.messages = project.messages.flatMap((m):Message[] => {
            const detail = activity.get(m.id)
            return detail ? [m,{id:'activity-'+m.id,threadId:null,kind:'activity',text:'执行过程',
              source:'desktop',createdAt:m.createdAt,activity:detail}] : [m]
          })
        }
        return {version, projects}
      }, 'BEGIN')
      return {version, projects: projects.map(project => ({...project, branch: getBranch(project.path)}))}
    },
    close() {
      db.close()
    },
  }
}
