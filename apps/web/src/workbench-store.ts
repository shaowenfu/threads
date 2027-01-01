import {installDiscussions,discussions,readDiscussion,type DiscussionAction} from './discussion-store.ts'
import {installSessionDirectory,sessionDirectory} from './session-directory.ts'
import type {ExternalSession} from '../../../packages/protocol/src/antigravity.ts'
import {installExecution,execution} from './execution.ts'
import {installLead} from './lead-schema.ts'
import type {ResourceProbe} from './agent-resources.ts'
import {leadStore,type Lead} from './lead-store.ts'
import {exchangeIndex,type Exchange} from './exchange-index.ts'
import {installLifecycle} from './member-lifecycle.ts'
import {cliTasks,settings,type CliProvider} from './cli-tasks.ts'
import {formatShared,type ContextRef} from './shared-context.ts'
import {installBrief,projectBrief,type Retry} from './project-brief.ts'
import {execFileSync} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {closeSync, lstatSync, mkdirSync, openSync, readFileSync, statSync} from 'node:fs'
import {release} from 'node:os'
import {isAbsolute, join, resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import type {Attachment, Binding, History} from './desktop-history.ts'
import {pictureInputs, withPictures} from './child-images.ts'
import type {Activity} from './desktop-activity.ts'
import type {ChildTurn, ChildStep} from '../../../packages/adapters/src/child-activity.ts'

export type ChildProvider = 'antigravity'|'claude'|'codex-desktop'
export const coordinatorUnbindHint = '请在冲突项目的 Coordinator 会话选择器中选「本地记录」解除绑定，或为该项目选择其他会话。'
type ThreadStatus = 'open' | 'done'
type MessageKind = 'message' | 'created' | 'done' | 'reopened' | 'prompt' | 'reply' | 'activity' | 'report'
type Coordinator = {id:string; name:string;managed?:boolean}
type CoordinatorOwner = {projectId:string; id:string; name:string; nativeId:string|null}
type Check = {antigravity?:ExternalSession;path:string; session:Coordinator; coordinatorId?:string; steerTurn?:string; stopMember?:()=>void}
export type Delivery = {
  messageId:string; projectId:string; threadId:string|null; sessionId:string; createdAt:number
  provider?:ChildProvider|CliProvider; delivery:'withdrawn'|'scheduled'|'steering'|'steered'|'native'|'held'|'sent'|'waiting'|'sending'|'queued'|'running'|'answered'|'cancelled'|'failed'|'unknown'
  queueId:string|null; turnId:string|null
}
export type DeliveryUpdate = {
  delivery:Delivery['delivery']; discussionReason?:'unknown'|'mixed'|'limit'; queueId?:string; turnId?:string; reply?:string; error?:string
}

type Thread = {id: string; title: string; status: ThreadStatus; createdAt: number;
  provider?:ChildProvider|CliProvider; sessionId?:string; sessionName?:string; sessionStatus?:string}
export type Message = {
  body?:import('./member-output.ts').BodyRef
  questionOpen?:boolean
  originRunId?:string
  exchange?:Exchange; cancelling?:boolean; delivery?:string
  id:string; threadId:string|null; kind:MessageKind; text:string; createdAt:number
  taskId?:string; taskVersion?:number; assignmentMessageId?:string|null; stale?:boolean
  source?:'desktop'|'member-chat'|'team-exchange'; provider?:ChildProvider|CliProvider; reportStatus?:string; sessionName?:string; images?:Attachment[]; pictures?:string[]; activity?:Activity
}
type Project = {id: string; name: string; path: string; environment: string}
type ProjectDetails = Omit<Project, 'id'>
type Reporter = {threadId:string; sessionId:string; provider?:ChildProvider}
type Action = DiscussionAction | {type:'cliSettings';projectId:string;threadId:string;model:string;effort:string;userSettings?:boolean}
  | {type:'sendMemberChat';projectId:string;threadId:string;sessionId:string;text:string;questionId?:string}
  | {type:'withdrawMemberChat';projectId:string;messageId:string}
  | {type:'resolveMemberChat';projectId:string;threadId:string;sessionId:string;messageId:string;confirmed:true}
  | {type:'cancelMember';projectId:string;messageId:string}
  | {type: 'createProject'; project: ProjectDetails; repository?:string}
  | {type: 'deleteProject'; projectId: string; name: string}
  | {type:'setMode';projectId:string;mode:'create'|'work'}
  | {type:'createCoordinator';projectId:string}
  | {type: 'bindCoordinator'; projectId:string; sessionId:string|null; expectedSessionId?:string|null}
  | {type: 'sendCoordinator'; projectId:string; sessionId:string; text:string; mode?:'queue'|'steer'|'auto'; roleVersion?:number; reporter?:Reporter}
  | {type: 'cancelCoordinator'; projectId:string; messageId:string}
  | {type:'inviteMember'; projectId:string; sessionId:string; provider:ChildProvider; nativeProjectId?:string}
  | {type:'mapSessionDirectory'; projectId:string; sessionId:string; expectedPath:string; nativeProjectId:string}
  | {type:'bindThread'; expectedSessionId?:string|null; expectedProvider?:ChildProvider; provider?:ChildProvider; projectId:string; threadId:string; sessionId:string|null}
  | {type:'sendThread'; provider?:ChildProvider; projectId:string; threadId:string; sessionId:string; text:string; mode?:'queue'; roleVersion?:number; pictures?:string[];retry?:Retry;context?:ContextRef}
  | {type: 'editProject'; projectId: string; project: ProjectDetails}
  | {type: 'createThread'; projectId: string; title: string; text: string}
  | {type: 'split'; projectId: string; titles: string[]}
  | {type: 'setStatus'; projectId: string; threadId: string; status: ThreadStatus; expectedSessionId?:string|null; expectedProvider?:ChildProvider}
  | {type: 'message'; projectId: string; threadId: string | null; text: string; pictures?:string[]}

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

export function readText(value: unknown, label: string, limit: number, optional = false) {
  if (value === undefined && optional) return ''
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0') || value.length > limit) {
    throw new WorkbenchError(400, `${label}格式无效，最多允许 ${limit} 个字符。`)
  }
  const text = value.trim()
  if (!text && !optional) throw new WorkbenchError(400, `请输入${label}。`)
  return text
}

export function readId(value: unknown, label: string) {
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

function desktopProvider(value:unknown):ChildProvider {
  return value==='codex-desktop' ? value : childProvider(value)
}

function readAction(input: Record<string, unknown>): Action {
  const type = input.type
  if (type==='discussion') return readDiscussion(input)
  const pictures = input.pictures === undefined ? undefined : pictureInputs(input.pictures)
  if (input.pictures !== undefined && (!(type === 'message' && input.threadId || type === 'sendThread') || !pictures)) {
    throw new WorkbenchError(400,'子会话每次最多粘贴 4 张有效的 PNG、JPEG、GIF 或 WebP 图片，合计不超过 5 MiB。每张最长边 8192 像素，总像素不超过 16777216。')
  }
  const mode = input.mode
  if (type==='setMode') {
    if (mode!=='work' && mode!=='create') throw new WorkbenchError(400,'请选择创造模式或工作模式。')
    return {type,projectId:readId(input.projectId,'项目编号'),mode}
  }
  if (mode !== undefined && mode !== 'queue' && !((mode === 'steer'||mode==='auto') && type === 'sendCoordinator')) {
    throw new WorkbenchError(400,'此会话不支持这种发送方式。')
  }
  if (type==='sendMemberChat') {
    const threadId=readId(input.threadId,'子会话编号')
    const sessionId=input.sessionId==='pending:'+threadId ? String(input.sessionId) : readId(input.sessionId,'会话编号')
    return {type,projectId:readId(input.projectId,'项目编号'),threadId,sessionId,text:readText(input.text,'消息',32_000),
      ...(input.questionId===undefined?{}:{questionId:readId(input.questionId,'问题编号')})}
  }
  if (type==='withdrawMemberChat' || type==='cancelMember') return {type,projectId:readId(input.projectId,'项目编号'),
    messageId:readId(input.messageId,'消息编号')}
  if (type==='resolveMemberChat') {
    if (input.confirmed!==true) throw new WorkbenchError(400,'请先确认已核对原会话中的执行结果。')
    return {type,projectId:readId(input.projectId,'项目编号'),threadId:readId(input.threadId,'子会话编号'),
      sessionId:readId(input.sessionId,'会话编号'),messageId:readId(input.messageId,'消息编号'),confirmed:true}
  }
  if (type === 'cliSettings') {
    if(input.userSettings!==undefined && typeof input.userSettings!=='boolean') {
      throw new WorkbenchError(400,'请明确选择是否使用 Claude Code 用户设置。')
    }
    return {type,projectId:readId(input.projectId,'项目编号'),threadId:readId(input.threadId,'会话编号'),
      model:readText(input.model,'模型',128),effort:readText(input.effort,'推理等级',16),
      ...(input.userSettings===undefined?{}:{userSettings:input.userSettings})}
  }
  if (type==='deleteProject') {
    readText(input.name,'项目名称',200)
    return {type,projectId:readId(input.projectId,'项目编号'),name:input.name as string}
  }
  if (type==='createCoordinator') return {type,projectId:readId(input.projectId,'项目编号')}
  if (type === 'bindCoordinator') return {type, projectId:readId(input.projectId,'项目编号'),
    sessionId:input.sessionId === null ? null : readId(input.sessionId,'Codex 会话编号'),
    expectedSessionId:input.expectedSessionId == null ? input.expectedSessionId : readId(input.expectedSessionId,'原 Codex 会话编号')}
  const roleVersion=Number.isSafeInteger(input.roleVersion)?Number(input.roleVersion):undefined
  if (type === 'sendCoordinator') return {type,roleVersion, projectId:readId(input.projectId,'项目编号'),
    sessionId:readId(input.sessionId,'Codex 会话编号'), text:readText(input.text,'消息',32_000), mode}
  if (type === 'cancelCoordinator') return {type, projectId:readId(input.projectId,'项目编号'),
    messageId:readId(input.messageId,'消息编号')}
  if (type==='mapSessionDirectory' || type==='inviteMember') {
    const identity={projectId:readId(input.projectId,'项目编号'),sessionId:readId(input.sessionId,'会话编号')}
    const native=()=>readText(input.nativeProjectId,'Antigravity 项目编号',256)
    if (type==='mapSessionDirectory') return {type,...identity,nativeProjectId:native(),expectedPath:readText(input.expectedPath,'目录',4096)}
    const provider=desktopProvider(input.provider)
    return {type,provider,...identity,...(provider==='antigravity' && input.nativeProjectId!==undefined?{nativeProjectId:native()}:{})}
  }
  if (type === 'bindThread' || type === 'sendThread') {
    const projectId = readId(input.projectId,'项目编号')
    const threadId = readId(input.threadId,'子会话编号')
    // Missing preconditions keep legacy RPCs and their receipts compatible.
    // An explicit null means the picker was opened on an unbound thread.
    const previous=type==='bindThread'?{
      expectedSessionId:input.expectedSessionId===undefined || input.expectedSessionId===null
        ? input.expectedSessionId : readId(input.expectedSessionId,'原会话编号'),
      expectedProvider:input.expectedProvider===undefined ? undefined : desktopProvider(input.expectedProvider)
    }:{}
    if (type === 'bindThread' && input.sessionId === null) return {type,projectId,threadId,sessionId:null,...previous}
    const sessionId = readId(input.sessionId,'会话编号')
    // Keep the original receipt fingerprint for existing Antigravity requests.
    const provider = desktopProvider(type === 'sendThread' && input.provider === undefined ? 'antigravity' : input.provider)
    const target = {projectId,threadId,sessionId,provider:provider === 'antigravity' ? undefined : provider}
    if (type === 'sendThread') return {type,roleVersion,...target,text:readText(input.text,'消息',32_000,!!pictures),pictures,mode:mode === 'queue' ? mode : undefined}
    return {type,...target,...previous}
  }
  if (type === 'createProject' || type === 'editProject') {
    const name = readText(input.name, '项目名称', 200)
    const path = readText(input.path, '项目目录', 4096, true)
    if (path && !isAbsolute(path)) throw new WorkbenchError(400, '请输入绝对的项目目录。')
    const project = {name, path: path ? resolve(path) : '', environment: readText(input.environment, '环境标签', 100, true) || localEnvironment}
    return type === 'createProject'
      ? {type, project, ...(input.repository===undefined?{}:{repository:readText(input.repository,'GitHub 仓库',360)})}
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
    return {type, projectId: readId(input.projectId, '项目编号'), threadId: readId(input.threadId, '会话编号'), status,
      ...(input.expectedSessionId===undefined?{}:{
        expectedSessionId:input.expectedSessionId===null?null:readId(input.expectedSessionId,'原会话编号'),
        expectedProvider:input.expectedProvider===undefined?undefined:desktopProvider(input.expectedProvider)
      })}
  }
  if (type === 'message') {
    return {type, projectId: readId(input.projectId, '项目编号'),
      threadId: input.threadId == null ? null : readId(input.threadId, '会话编号'), text: readText(input.text, '消息', 32_000,!!pictures),pictures}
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

export function prepareWorkbenchHome(home: string) {
  if (!isAbsolute(home)) throw new Error('THREADS_HOME 必须是绝对路径。')
  mkdirSync(home, {recursive: true, mode: 0o700})
  const owner = process.getuid?.()
  const directory = lstatSync(home)
  if (!directory.isDirectory() || (owner !== undefined && (directory.uid !== owner || (directory.mode & 0o022) !== 0))) {
    throw new Error('工作台需要当前用户独占写权限的目录。')
  }
}

function openDatabase(home: string, name = 'workbench.sqlite', timeout = 5000) {
  prepareWorkbenchHome(home)
  const owner = process.getuid?.()
  const path = join(home, name)
  try {
    closeSync(openSync(path, 'wx', 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const file = lstatSync(path)
  if (!file.isFile() || file.nlink !== 1 || (owner !== undefined && (file.uid !== owner || (file.mode & 0o077) !== 0))) {
    throw new Error('工作台需要当前用户独占访问权限的数据库文件。')
  }
  return new DatabaseSync(path, {timeout})
}

// Hold SQLite's sole writer reservation on a separate, empty file. An
// exclusive upgrade could fail while a competing startup briefly has a read
// lock, allowing both starters to give up before either owns the workbench.
// Never unlink this file: a replacement inode would have independent locks.
export function lockWorkbenchServer(home: string) {
  const lock = openDatabase(home, '.workbench-lock.sqlite', 0)
  try {
    lock.exec('BEGIN IMMEDIATE')
    return () => lock.close()
  } catch (error) {
    lock.close()
    if ((error as {errcode?: number}).errcode === 5) { // SQLITE_BUSY
      throw new WorkbenchError(409, '此工作台目录已有服务运行。请连接原端口或使用独立的 THREADS_HOME。')
    }
    throw error
  }
}

export function openWorkbench(home: string, initialProjectPath = repoPath, probe?:ResourceProbe) {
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
        CREATE TABLE IF NOT EXISTS pasted_images (
          message_id TEXT NOT NULL REFERENCES messages(id),
          name TEXT PRIMARY KEY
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
        CREATE INDEX IF NOT EXISTS coordinator_by_session ON coordinators(session_id);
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
        CREATE TABLE IF NOT EXISTS child_activity (
          message_id TEXT PRIMARY KEY REFERENCES deliveries(message_id),
          status TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          completed_at INTEGER,
          steps TEXT NOT NULL DEFAULT '[]'
        ) STRICT;
        CREATE INDEX IF NOT EXISTS active_children ON child_activity(status) WHERE status='running';
        CREATE TABLE IF NOT EXISTS child_bindings (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id),
          session_id TEXT NOT NULL UNIQUE,
          session_name TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS cli_members (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id),
          coordinator_id TEXT NOT NULL,
          model TEXT NOT NULL, effort TEXT NOT NULL,
          confirmed INTEGER NOT NULL DEFAULT 0,
          user_settings INTEGER NOT NULL DEFAULT 0 CHECK(user_settings IN (0,1))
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
      if (!db.prepare("SELECT 1 FROM pragma_table_info('deliveries') WHERE name='dispatched_at'").get()) {
        db.exec('ALTER TABLE deliveries ADD COLUMN dispatched_at INTEGER')
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('cli_members') WHERE name='user_settings'").get()) {
        db.exec('ALTER TABLE cli_members ADD COLUMN user_settings INTEGER NOT NULL DEFAULT 0 CHECK(user_settings IN (0,1))')
      }
      installSessionDirectory(db)
      installDiscussions(db)
      installBrief(db)
      installExecution(db)
      installLifecycle(db)
      installLead(db)
      const initialized = db.prepare('INSERT OR IGNORE INTO state (id, version) VALUES (1, 0)').run()
      if (initialized.changes) {
        db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run(randomUUID(), 'Threads', initialProjectPath, localEnvironment)
      }
    })
  } catch (error) {
    db.close()
    throw error
  }

  const directory=sessionDirectory(db,localEnvironment)
  const discussion=discussions(db,transaction)
  const runs=execution(db,home)
  const brief = projectBrief(db,transaction,home)
  const findProject = db.prepare('SELECT path,name FROM projects WHERE id = ?')
  const findCoordinator = db.prepare('SELECT session_id AS id, name FROM coordinators WHERE project_id=?')
  const coordinatorOwners = db.prepare(`
    SELECT c.project_id AS projectId,c.session_id AS id,p.name,l.native_id AS nativeId
    FROM coordinators c JOIN projects p ON p.id=c.project_id
    LEFT JOIN managed_leads l ON l.project_id=c.project_id AND l.session_id=c.session_id
    WHERE c.session_id=? OR l.native_id=?`)
  const childOwner = db.prepare('SELECT provider FROM child_bindings WHERE session_id=?')
  const managed = db.prepare('SELECT native_id FROM managed_leads WHERE project_id=? AND session_id=?')
  function leadId(project:string,id:string) {
    return managed.get(project,id)?.native_id as string|undefined
  }
  function coordinatorFor(id:string) {
    const row=findCoordinator.get(id) as Coordinator|undefined
    return row && managed.get(id,row.id)?{...row,managed:true}:row
  }
  const bindings = db.prepare(`
    SELECT c.project_id AS projectId, c.session_id AS sessionId, p.path, s.last_turn AS lastTurn
    FROM coordinators c JOIN projects p ON p.id=c.project_id LEFT JOIN desktop_sync s ON s.project_id=p.id
      WHERE NOT EXISTS (SELECT 1 FROM managed_leads l WHERE l.project_id=c.project_id)`)
  const webTurn = db.prepare(`SELECT d.message_id AS id FROM deliveries d JOIN messages m ON m.id=d.message_id
    WHERE m.thread_id IS NULL AND d.source IS NULL AND m.project_id=? AND d.session_id=? AND (d.turn_id=? OR d.message_id IN (SELECT value FROM json_each(?)))`)
  // Even if a native turn becomes visible after a role switch, a known
  // resident delivery and all of its tool activity stay in the right pane.
  const memberTurn = db.prepare(`SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id
    WHERE (m.thread_id IS NOT NULL AND d.provider='codex-desktop' OR d.source='discussion') AND m.project_id=? AND d.session_id=?
      AND (d.turn_id=? OR d.message_id IN (SELECT value FROM json_each(?)))`)
  const matchSteer = db.prepare(`SELECT d.message_id AS id FROM deliveries d JOIN messages m ON m.id=d.message_id
    WHERE d.source='steer' AND d.message_id=? AND d.turn_id=? AND d.session_id=? AND m.project_id=?`)
  const finishSteer = db.prepare(`UPDATE deliveries SET delivery=?,error=? WHERE message_id=? AND source='steer'
    AND delivery IN ('steering','unknown')`)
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
      d.provider, coalesce(d.dispatched_at,a.submitted_at,m.created_at) AS createdAt, d.delivery, d.queue_id AS queueId, d.turn_id AS turnId
    FROM deliveries d JOIN messages m ON m.id=d.message_id LEFT JOIN child_reports a ON a.message_id=d.message_id`
  // Preserve FIFO within each queue. An unsubmitted report always yields to user input.
  const pending = db.prepare(deliveryQuery + `
    WHERE d.delivery IN ('scheduled','waiting','sending','sent','held','queued','running')
    ORDER BY d.delivery='waiting', d.rowid`)
  const unconfirmedDesktop = db.prepare(deliveryQuery + `
    JOIN discussion_steps s ON s.message_id=d.message_id
    WHERE d.delivery='unknown' AND d.source='discussion' AND m.thread_id IS NULL AND s.detached=0`)
  const projectBusy = db.prepare(`
    SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id
    LEFT JOIN child_activity a ON a.message_id=d.message_id
    WHERE m.project_id=$project AND (d.delivery IN ('scheduled','waiting','steering','sending','sent','held','queued','running')
      OR (d.delivery='native' AND a.status='running'))
    UNION ALL
    SELECT 1 FROM desktop_activity WHERE project_id=$project AND json_extract(data,'$.status')='running'
    UNION ALL
    SELECT 1 FROM discussion_checks WHERE project_id=$project AND state IN ('pending','running')
    LIMIT 1`)
  // Consider only the latest send. A newer completed turn must never expose
  // an earlier unconfirmed delivery to an unrelated Stop event.
  const latestChildDelivery = db.prepare(deliveryQuery + `
    JOIN child_bindings b ON b.thread_id=m.thread_id AND b.session_id=d.session_id
    WHERE b.provider='antigravity' AND d.provider=b.provider
      AND d.rowid=(SELECT max(rowid) FROM deliveries WHERE session_id=? AND provider='antigravity' AND delivery NOT IN ('scheduled','withdrawn'))
      AND d.delivery IN ('sending','running','unknown')`)
  const boundChildren = `FROM child_bindings b JOIN threads t ON t.id=b.thread_id
    JOIN coordinators c ON c.project_id=t.project_id WHERE c.session_id=?
    AND (b.provider NOT IN ('claude-cli','agy-cli','codex-cli') OR EXISTS (SELECT 1 FROM cli_members x
      WHERE x.thread_id=t.id AND x.coordinator_id=c.session_id))`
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
  const cancelScheduled = db.prepare(`UPDATE deliveries SET delivery='withdrawn' WHERE delivery='scheduled'
    AND NOT EXISTS (SELECT 1 FROM messages m
      LEFT JOIN coordinators c ON c.project_id=m.project_id
      LEFT JOIN threads t ON t.id=m.thread_id
      LEFT JOIN child_bindings b ON b.thread_id=t.id
      WHERE m.id=deliveries.message_id AND ((m.thread_id IS NULL AND c.session_id=deliveries.session_id)
        OR (t.status='open' AND b.session_id=deliveries.session_id AND b.provider=deliveries.provider)))`)
  const detachManaged = db.prepare(`
    UPDATE deliveries SET delivery='unknown',error='托管 Coordinator 已解绑，原会话结果待核对。'
    WHERE delivery IN ('sending','queued','running','steering') AND session_id=(
      SELECT session_id FROM managed_leads WHERE project_id=?)
    AND message_id IN (SELECT id FROM messages WHERE project_id=? AND thread_id IS NULL)`)
  const pictureNames = db.prepare('SELECT name FROM pasted_images WHERE message_id=? ORDER BY rowid')
  const findThread = db.prepare('SELECT id, title, status FROM threads WHERE project_id = ? AND id = ?')
  const findChild = db.prepare('SELECT session_id AS sessionId,provider FROM child_bindings WHERE thread_id=?')
  const claudeBindings = db.prepare(`SELECT b.thread_id AS threadId,b.session_id AS sessionId,b.session_name AS name,
    t.project_id AS projectId,p.path FROM child_bindings b JOIN threads t ON t.id=b.thread_id
    JOIN projects p ON p.id=t.project_id WHERE b.provider='claude'`)
  const startActivity = db.prepare(`INSERT OR IGNORE INTO child_activity(message_id,status,started_at) VALUES (?,'running',?)`)
  const stopActivity = db.prepare('UPDATE child_activity SET status=?,completed_at=? WHERE message_id=?')
  const boundActivity = `FROM child_activity a JOIN deliveries d ON d.message_id=a.message_id
    JOIN messages m ON m.id=a.message_id JOIN child_bindings b ON b.thread_id=m.thread_id
      AND b.session_id=d.session_id AND b.provider=d.provider`
  const activeChildren = db.prepare(`SELECT d.provider,d.session_id AS sessionId,d.message_id AS messageId,d.turn_id AS turnId,
    p.path,a.started_at AS startedAt,d.delivery ${boundActivity}
    JOIN projects p ON p.id=m.project_id WHERE a.status='running' AND d.provider NOT IN ('claude-cli','agy-cli','codex-cli','codex-desktop')`)
  const saveSteps = db.prepare(`UPDATE child_activity SET steps=? WHERE message_id=? AND status='running' AND steps<>?
    AND EXISTS (SELECT 1 ${boundActivity} WHERE a.message_id=? AND d.session_id=? AND d.turn_id IS ?)`)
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

  function checkCoordinatorBinding(projectId:string, sessionId:string) {
    const owners = ownersOf(sessionId)
    if (owners.some(owner=>owner.projectId===projectId)) return true
    const [owner] = owners
    if (owner) {
      throw new WorkbenchError(409,`该 Codex 会话已绑定项目「${owner.name}」。请选择其他会话，或先到「${owner.name}」的 Coordinator 会话选择器中选「本地记录」解除绑定。`)
    }
    if (['codex-cli','codex-desktop'].includes(String(childOwner.get(sessionId)?.provider))) {
      throw new WorkbenchError(409,'该 Codex 会话已由子会话使用，请选择其他会话。')
    }
    return false
  }

  function ownersOf(id:string) {
    return coordinatorOwners.all(id,id) as CoordinatorOwner[]
  }

  function conflictingOwners(owners:CoordinatorOwner[]) {
    const [owner] = owners
    return owners.length>1 || Boolean(owner?.nativeId && ownersOf(owner.nativeId).length>1)
  }

  function hasCoordinatorConflict(projectId:string, sessionId:string) {
    const owners = ownersOf(sessionId)
    return owners.some(owner=>owner.projectId===projectId && owner.id===sessionId) && conflictingOwners(owners)
  }

  function requireUniqueCoordinator(id:string) {
    if (conflictingOwners(ownersOf(id))) {
      throw new WorkbenchError(409,'此 Codex 会话绑定了多个项目。'+coordinatorUnbindHint)
    }
  }

  const activeReviews = new Map<string,number>()
  async function whileReviewing<T>(id:string,operation:()=>Promise<T>) {
    const owner = ownersOf(id)[0]
    if (!owner) return operation()
    const {projectId} = owner
    activeReviews.set(projectId,(activeReviews.get(projectId) ?? 0)+1)
    try {
      return await operation()
    } finally {
      const remaining = (activeReviews.get(projectId) ?? 1)-1
      if (remaining) activeReviews.set(projectId,remaining)
      else activeReviews.delete(projectId)
    }
  }

  const verifyDelivery = brief.delivery.verify
  brief.delivery.verify = params=>whileReviewing(readId(params.coordinatorId,'Coordinator'),()=>verifyDelivery(params))
  const develop = brief.delivery.develop
  brief.delivery.develop = (params,send)=>whileReviewing(readId(params.coordinatorId,'Coordinator'),()=>develop(params,send))
  const cli = cliTasks(db,transaction,createThread,record,brief,home)
  const lead=leadStore(db,transaction,home,createThread,projectId=>activeReviews.has(projectId) ||
    !!projectBusy.get({$project:projectId}),brief.acceptInTransaction,probe)
  function requireBridgeOwner(id:string) {
    requireUniqueCoordinator(id)
    const owner=ownersOf(id)[0]
    if(owner && lead.get(owner.projectId)?.active) throw new WorkbenchError(403,'此会话没有主会话权限。')
  }
  const exchanges=exchangeIndex(db)
  const projectMessages = 'SELECT id FROM messages WHERE project_id=$project'
  const projectThreads = 'SELECT id FROM threads WHERE project_id=$project'
  const projectTasks = 'SELECT id FROM project_tasks WHERE project_id=$project'
  const projectBatches = 'SELECT id FROM delivery_batches WHERE project_id=$project'
  // Older tables use restrictive foreign keys. Remove each dependent row
  // before its parent. Keep opaque receipts so late retries remain idempotent.
  const projectDeletes = [
    `DELETE FROM replay_receipts WHERE request_id IN (SELECT request_id FROM receipts WHERE result_id IN (${projectBatches}))`,
    `DELETE FROM context_inputs WHERE message_id IN (${projectMessages})`,
    `DELETE FROM delivery_grants WHERE batch_id IN (${projectBatches})`,
    'DELETE FROM team_exchanges WHERE project_id=$project',
    `DELETE FROM task_attempts WHERE task_id IN (${projectTasks})`,
    `DELETE FROM task_requirements WHERE task_id IN (${projectTasks})`,
    'DELETE FROM project_tasks WHERE project_id=$project',
    'DELETE FROM project_events WHERE project_id=$project',
    'DELETE FROM delivery_batches WHERE project_id=$project',
    'DELETE FROM shared_context WHERE project_id=$project',
    'DELETE FROM work_plans WHERE project_id=$project',
    'DELETE FROM project_modes WHERE project_id=$project',
    `DELETE FROM member_work WHERE thread_id IN (${projectThreads})`,
    `DELETE FROM cli_members WHERE thread_id IN (${projectThreads})`,
    `DELETE FROM child_bindings WHERE thread_id IN (${projectThreads})`,
    `DELETE FROM child_activity WHERE message_id IN (${projectMessages})`,
    `DELETE FROM child_reports WHERE message_id IN (${projectMessages})`,
    `DELETE FROM run_evidence WHERE message_id IN (${projectMessages})`,
    `DELETE FROM coordinator_requests WHERE message_id IN (${projectMessages})`,
    `DELETE FROM deliveries WHERE message_id IN (${projectMessages})`,
    `DELETE FROM pasted_images WHERE message_id IN (${projectMessages})`,
    'DELETE FROM lead_turn_images WHERE turn_id IN (SELECT id FROM lead_turns WHERE project_id=$project)',
    'DELETE FROM messages WHERE project_id=$project',
    'DELETE FROM threads WHERE project_id=$project',
    'DELETE FROM coordinators WHERE project_id=$project',
    'DELETE FROM projects WHERE id=$project',
  ].map(sql=>db.prepare(sql))
  const projectContexts = db.prepare('SELECT coordinator_id,name,version,text FROM shared_context WHERE project_id=?')
  const deleteContextReceipt = db.prepare('DELETE FROM receipts WHERE fingerprint=?')

  function deleteProject(projectId:string,name:string) {
    const project = findProject.get(projectId)
    if (!project) throw new WorkbenchError(404,'找不到此项目。')
    if (project.name!==name) throw new WorkbenchError(409,'项目名称必须完全一致，请重新确认。')
    const scope = {$project:projectId}
    if (activeReviews.has(projectId) || projectBusy.get(scope) || lead.busy(projectId)) {
      throw new WorkbenchError(409,'项目仍有正在运行或排队的任务或消息。请等待处理完成或先撤回。')
    }
    for (const context of projectContexts.all(projectId)) {
      // A historical publish receipt stores its document name as the result.
      const fingerprint = createHash('sha256').update(JSON.stringify(['publish',projectId,
        context.coordinator_id,context.name,Number(context.version)-1,context.text])).digest('hex')
      deleteContextReceipt.run(fingerprint)
    }
    for (const statement of projectDeletes) statement.run(scope)
    return {id:projectId,changed:true}
  }

  function applyAction(action: Action, requestId:string, checked?:Check) {
    if (action.type === 'createProject') {
      const {name, path, environment} = action.project
      checkProjectDirectory(path)
      const id = randomUUID()
      db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run(id, name, path, environment)
      return {id, changed: true}
    }
    const projectId = action.projectId
    if (action.type==='deleteProject') return deleteProject(projectId,action.name)
    if (action.type==='discussion') return discussion.apply(action,requestId)
    const pathNow = location(projectId)
    if (action.type==='createCoordinator') {
      if (!checked || (pathNow && pathNow!==checked.path) || findCoordinator.get(projectId)) throw new WorkbenchError(409,'项目已绑定或目录已变化，请刷新。')
      const id=readId(checked.session.id,'Codex')
      if(ownersOf(id).length || childOwner.get(id)) {
        throw new WorkbenchError(409,'Codex 返回的会话已被占用。')
      }
      checkProjectDirectory(checked.path)
      if(!pathNow) db.prepare('UPDATE projects SET path=? WHERE id=?').run(checked.path,projectId)
      db.prepare('INSERT INTO coordinators VALUES (?,?,?)').run(projectId,id,checked.session.name)
      db.prepare('INSERT INTO managed_leads(project_id,session_id) VALUES (?,?)').run(projectId,id)
      return {id:projectId,changed:true}
    }
    const selection=lead.get(projectId)
    const handoff=selection?.handoff
    if (handoff && 'threadId' in action && action.threadId && action.threadId===handoff.threadId &&
      (handoff.role!=='member' || action.type!=='sendThread' || !checked?.coordinatorId && action.roleVersion!==selection?.version)) {
      throw new WorkbenchError(409,'原 Codex 的身份受主会话交接保护，请刷新后核对角色。')
    }
    if(action.type==='sendCoordinator' && handoff && !action.reporter && action.roleVersion!==selection?.version) {
      throw new WorkbenchError(409,'原 Codex 的接收角色已变化，请刷新后确认。')
    }
    if (action.type==='setMode') {
      return {id:projectId,changed:brief.plans.set(projectId,action.mode,requestId)}
    }
    if (selection && (action.type==='bindCoordinator' && action.sessionId!==selection.owner ||
        action.type==='editProject' && action.project.path!==pathNow)) {
      if(lead.busy(projectId) || lead.orders.unreviewed(selection) || selection.active || handoff) {
        throw new WorkbenchError(409,'项目保留自建主会话和原绑定。切换工作方式不会解除绑定。')
      }
      db.prepare('DELETE FROM lead_settings WHERE project_id=?').run(projectId)
    }
    if (action.type==='sendMemberChat') return cli.direct.send(action,requestId)
    if (action.type==='withdrawMemberChat') return cli.direct.withdraw(projectId,action.messageId)
    if (action.type==='resolveMemberChat') {
      const owner=coordinatorFor(projectId)
      if (!owner) throw new WorkbenchError(403,'当前项目没有已绑定的 Coordinator。')
      requireUniqueCoordinator(owner.id)
      return cli.resolveMemberChat(owner.id,action)
    }
    if (action.type==='cancelMember') {
      const owner=coordinatorFor(projectId)
      if (!owner || !checked?.stopMember || checked.session.id!==owner.id)
        throw new WorkbenchError(409,'请通过执行中的工作台停止。')
      requireUniqueCoordinator(owner.id)
      if (!db.prepare(`SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id
        JOIN cli_members x ON x.thread_id=m.thread_id WHERE m.project_id=? AND m.id=? AND x.coordinator_id=?`)
        .get(projectId,action.messageId,owner.id)) throw new WorkbenchError(403,'这次执行不属于当前项目。')
      checked.stopMember()
      return {id:action.messageId,changed:true}
    }
    if ((action.type==='bindCoordinator' && action.sessionId!==coordinatorFor(projectId)?.id ||
         action.type==='editProject' && action.project.path!==pathNow) &&
        db.prepare(`SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE m.project_id=?
          AND d.source='member-chat' AND d.delivery IN ('scheduled','running')`).get(projectId)) {
      throw new WorkbenchError(409,'成员仍有对话运行或排队。请先停止或撤回。')
    }
    if ('threadId' in action && action.threadId && db.prepare('SELECT 1 FROM cli_members WHERE thread_id=?').get(action.threadId)) {
      const thread = requireThread(projectId,action.threadId)
      if (action.type!=='cliSettings' || thread.status!=='open') throw new WorkbenchError(403,'CLI 子会话由 Coordinator 管理。')
      const binding=findChild.get(action.threadId)
      settings(action.model,action.effort,binding?.provider)
      if(action.userSettings!==undefined) {
        if(binding?.provider!=='claude-cli') throw new WorkbenchError(400,'仅 Claude Code CLI 支持此设置。')
        const enabled=db.prepare('SELECT user_settings FROM cli_members WHERE thread_id=?').get(action.threadId)?.user_settings===1
        if(action.userSettings!==enabled && db.prepare(`SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id
          WHERE m.project_id=? AND m.thread_id=? AND d.session_id=? AND d.provider='claude-cli'
          AND d.delivery IN ('scheduled','queued','running')`).get(projectId,action.threadId,binding.sessionId)) {
          throw new WorkbenchError(409,'请先处理此成员正在运行和待发的消息，再切换 Claude Code 设置。')
        }
      }
      db.prepare('UPDATE cli_members SET model=?,effort=?,user_settings=coalesce(?,user_settings) WHERE thread_id=?')
        .run(action.model,action.effort,action.userSettings===undefined?null:Number(action.userSettings),action.threadId)
      return {id:action.threadId,changed:true}
    }
    if (action.type==='cliSettings') throw new WorkbenchError(400,'不是托管的 CLI 会话。')
    if (action.type === 'bindCoordinator' || action.type === 'sendCoordinator') {
      const {sessionId} = action
      if (action.type === 'bindCoordinator' && action.expectedSessionId !== undefined &&
          action.expectedSessionId !== (findCoordinator.get(projectId)?.id ?? null)) {
        throw new WorkbenchError(409,'项目的 Coordinator 绑定已变化，请关闭选择器后重新选择。')
      }
      if (sessionId === null) {
        detachManaged.run(projectId,projectId)
        const {changes} = db.prepare('DELETE FROM coordinators WHERE project_id=?').run(projectId)
        return {id:projectId, changed:Boolean(changes)}
      }
      // The write transaction serializes the ownership check and insert.
      // A non-unique index lets existing duplicate bindings open for repair.
      if (action.type === 'bindCoordinator' && checkCoordinatorBinding(projectId,sessionId)) {
        return {id:projectId,changed:false}
      }
      if (!checked || checked.path !== pathNow || sessionId !== checked.session.id) {
        throw new WorkbenchError(409,'项目目录或 Codex 会话已变化，请重新选择')
      }
      if (action.type === 'bindCoordinator') {
        detachManaged.run(projectId,projectId)
        db.prepare('INSERT OR REPLACE INTO coordinators VALUES (?, ?, ?)').run(projectId,sessionId,checked.session.name)
        return {id:projectId, changed:true}
      }
      if (findCoordinator.get(projectId)?.id !== sessionId) {
        throw new WorkbenchError(409,'Coordinator 已切换，请确认接收会话')
      }
      requireUniqueCoordinator(sessionId)
      const {reporter} = action
      if(selection?.active && !reporter) throw new WorkbenchError(409,'项目已启用自建 Coordinator，请刷新后发送。')
      if (reporter && reportTarget.get(reporter.sessionId,reporter.provider ?? 'antigravity')?.threadId !== reporter.threadId) {
        throw new WorkbenchError(409,'子会话的绑定已改变。')
      }
      const existing = reporter ? [] : pending.all().filter(row => row.sessionId === sessionId && row.delivery !== 'waiting')
      if (existing.length && !checked.steerTurn && action.mode !== 'queue' && action.mode!=='auto') {
        throw new WorkbenchError(409,'已有消息在等待 Coordinator 处理。')
      }
      const delivery = reporter ? (selection?.active?'received':'waiting') : checked.steerTurn ? 'steering' : existing.length ? 'scheduled' : 'sending'
      if (delivery === 'scheduled' && existing.filter(d=>d.delivery === 'scheduled').length >= 12) throw new WorkbenchError(409,'请先撤回部分排队消息。')
      const id = record(projectId,null,'message',action.text)
      db.prepare('INSERT INTO deliveries(message_id,session_id,session_name,delivery,turn_id,source) VALUES (?,?,?,?,?,?)')
        .run(id,sessionId,checked.session.name,delivery,checked.steerTurn ?? null,checked.steerTurn ? 'steer' : null)
      if (reporter) db.prepare('INSERT INTO child_reports(message_id,thread_id,session_id,provider) VALUES (?,?,?,?)')
        .run(id,reporter.threadId,reporter.sessionId,reporter.provider ?? 'antigravity')
      if (reporter && selection?.active) lead.receive(selection,id)
      return {id,changed:true}
    }
    if (action.type === 'cancelCoordinator') {
      const {changes} = db.prepare(`UPDATE deliveries SET delivery=CASE WHEN delivery='scheduled' THEN 'withdrawn' ELSE 'cancelled' END
        WHERE message_id=? AND delivery IN ('scheduled','waiting','queued') AND source IS NOT 'discussion'
        AND message_id IN (SELECT id FROM messages WHERE project_id=?)`).run(action.messageId,projectId)
      if (!changes) throw new WorkbenchError(409,'此消息已离开队列')
      return {id:action.messageId,changed:true}
    }
    if (action.type==='mapSessionDirectory') {
      if (!checked?.antigravity || checked.antigravity.id!==action.sessionId || action.expectedPath!==pathNow) {
        throw new WorkbenchError(409,'项目或会话已变化，请重新选择。')
      }
      return {id:projectId,changed:directory.confirm(projectId,pathNow,action.nativeProjectId,checked.antigravity)}
    }
    if (action.type==='inviteMember') {
      const {provider,sessionId}=action
      if (!checked || checked.path!==pathNow || checked.session.id!==sessionId) throw new WorkbenchError(409,'项目或会话已变化，请重新选择。')
      if (childOwner.get(sessionId) || ownersOf(sessionId).length) throw new WorkbenchError(409,'该会话已担任 Coordinator 或已加入项目。')
      const id=createThread(projectId,checked.session.name)
      db.prepare('INSERT INTO child_bindings(thread_id,session_id,session_name,provider) VALUES (?,?,?,?)')
        .run(id,sessionId,checked.session.name,provider)
      if (checked.antigravity) directory.pin(projectId,id,checked.antigravity)
      return {id,changed:true}
    }
    if (action.type === 'bindThread' || action.type === 'sendThread') {
      const {threadId,sessionId} = action
      const thread = requireThread(projectId,threadId)
      if (action.type==='sendThread' && checked?.coordinatorId && action.mode!=='queue') requireBridgeOwner(checked.coordinatorId)
      const bound = findChild.get(threadId)
      const provider = action.provider ?? 'antigravity'
      if (action.type==='bindThread' &&
          ((action.expectedSessionId!==undefined && action.expectedSessionId!==(bound?.sessionId??null)) ||
           (action.expectedProvider!==undefined && action.expectedProvider!==bound?.provider))) {
        throw new WorkbenchError(409,'成员已变化，请重新打开会话选择器或项目设置。')
      }
      const same = bound?.sessionId === sessionId && bound.provider === provider
      const existing = pending.all().filter(d=>d.threadId === threadId)
      if (action.type === 'sendThread' && action.mode === 'queue') {
        if (!same || !sessionId || thread.status !== 'open') throw new WorkbenchError(409,'子会话已关闭或绑定已改变。')
        const owner=checked?.coordinatorId
        if (owner && (!selection?.active || selection.owner!==owner || !selection.residents?.some(g=>
            g.threadId===threadId && g.sessionId===sessionId && g.provider===provider))) {
          throw new WorkbenchError(409,'桌面会话授权已更改，请重新核对。')
        }
        if (existing.filter(d=>d.delivery === 'scheduled').length >= 12) throw new WorkbenchError(409,'请先撤回部分排队消息。')
        const id = record(projectId,threadId,'message',action.text)
        db.prepare(`INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider)
          SELECT ?,session_id,session_name,'scheduled',provider FROM child_bindings WHERE thread_id=?`).run(id,threadId)
        if (owner) {
          db.prepare('INSERT INTO coordinator_requests VALUES (?,?)').run(id,owner)
          brief.attach(projectId,owner,threadId,id,action.text,action.retry)
        }
        return {id,changed:true}
      }
      if (existing.some(d=>action.type === 'sendThread' || d.delivery !== 'scheduled')) throw new WorkbenchError(409,'子会话仍在等待回复。')
      if (sessionId === null) {
        db.prepare('DELETE FROM child_bindings WHERE thread_id=?').run(threadId)
        return {id:threadId,changed:Boolean(bound)}
      }
      if (!checked || checked.path !== pathNow || checked.session.id !== sessionId) {
        throw new WorkbenchError(409,'项目或目标会话已变化，请重新选择。')
      }
      if (action.type === 'bindThread') {
        if (same) return {id:threadId,changed:false}
        if (childOwner.get(sessionId) || ownersOf(sessionId).length) {
          throw new WorkbenchError(409,'该会话已经绑定到其他子会话。')
        }
        db.prepare(`INSERT INTO child_bindings(thread_id,session_id,session_name,provider) VALUES (?,?,?,?) ON CONFLICT(thread_id)
          DO UPDATE SET session_id=excluded.session_id,session_name=excluded.session_name,provider=excluded.provider`)
          .run(threadId,sessionId,checked.session.name,provider)
        if (checked.antigravity) directory.pin(projectId,threadId,checked.antigravity)
        return {id:threadId,changed:true}
      }
      if (!same || thread.status !== 'open') throw new WorkbenchError(409,'子会话已关闭或绑定已改变。')
      if (checked.coordinatorId && findCoordinator.get(projectId)?.id !== checked.coordinatorId) {
        throw new WorkbenchError(409,'Coordinator 已更换。')
      }
      const id = record(projectId,threadId,'message',action.text)
      db.prepare("INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider) VALUES (?,?,?,'sending',?)")
        .run(id,sessionId,checked.session.name,provider)
      if (checked.coordinatorId) {
        db.prepare('INSERT INTO coordinator_requests VALUES (?,?)').run(id,checked.coordinatorId)
        brief.attach(projectId,checked.coordinatorId,threadId,id,action.text,action.retry,undefined,action.context)
      }
      return {id,changed:true}
    }
    if (action.type === 'editProject') {
      const {name, path, environment} = action.project
      checkProjectDirectory(path)
      if (path !== pathNow) {
        if (db.prepare('SELECT 1 FROM shared_context WHERE project_id=?').get(projectId)) {
          throw new WorkbenchError(409,'此项目已有共享资料，更换工作目录请另建项目。')
        }
        if (db.prepare('SELECT 1 FROM cli_members x JOIN threads t ON t.id=x.thread_id WHERE t.project_id=?').get(projectId)) {
          throw new WorkbenchError(409,'此项目有固定工作目录的 CLI 会话，请另建项目。')
        }
        if (pending.all().some(d=>d.projectId===projectId && d.threadId && d.delivery !== 'scheduled')) throw new WorkbenchError(409,'子会话仍在等待回复。')
        directory.reset(projectId)
        db.prepare('DELETE FROM child_bindings WHERE thread_id IN (SELECT id FROM threads WHERE project_id=?)').run(projectId)
        detachManaged.run(projectId,projectId)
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
      // The list confirms a particular binding. Recheck under the write lock
      // before closing can detach a resident and withdraw queued messages.
      if (action.expectedSessionId!==undefined) {
        const bound=findChild.get(threadId)
        if ((bound?.sessionId??null)!==action.expectedSessionId || bound?.provider!==action.expectedProvider)
          throw new WorkbenchError(409,'会话绑定已变化，请重新核对。')
        if (status==='done' && (pending.all().some(d=>d.threadId===threadId) ||
            db.prepare(`SELECT 1 FROM project_tasks t LEFT JOIN task_attempts a
              ON a.task_id=t.id AND a.attempt=t.attempt AND a.version=t.version
              WHERE t.thread_id=? AND a.verdict IS NOT 'accepted' LIMIT 1`).get(threadId)))
          throw new WorkbenchError(409,'会话仍有待处理消息或未验收任务。')
      }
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

  function receipt({requestId,action}:ReturnType<typeof readRequest>,coordinatorId?:string) {
    const fingerprint = createHash('sha256').update(JSON.stringify(action)).digest('hex')
    const found = findReceipt.get(requestId)
    if (found && found.fingerprint !== fingerprint) throw new WorkbenchError(409, '该请求编号已用于其他操作。')
    if (found && action.type==='sendThread') {
      const owner=db.prepare('SELECT coordinator_id FROM coordinator_requests WHERE message_id=?').get(found.id)
      if (owner?.coordinator_id!==coordinatorId) throw new WorkbenchError(409,'原请求发送者已变更。')
    }
    return {fingerprint,id:found?.id as string|undefined}
  }

  return {
    brief,lead,directory,discussion,
    coordinatorFor,leadId,
    identifyLead(project:string,id:string,native:string) {
      return transaction(()=>{
        const row=managed.get(project,id)
        if (!row || row.native_id && row.native_id!==native) throw new WorkbenchError(409,'主会话已更换。')
        requireUniqueCoordinator(id)
        if (ownersOf(native).some(owner=>owner.projectId!==project) || childOwner.get(native)) {
          throw new WorkbenchError(409,'Codex 返回的原生会话已被占用。')
        }
        if (!row.native_id) {
          db.prepare('UPDATE managed_leads SET native_id=? WHERE project_id=? AND session_id=?').run(native,project,id)
        }
      })
    },
    cli,
    location,
    receipt,
    checkCoordinatorBinding,hasCoordinatorConflict,requireUniqueCoordinator,requireBridgeOwner,
    bindings: () => (bindings.all() as Binding[]).flatMap(b=>{
      const route=lead.control.route(b.projectId)
      if(hasCoordinatorConflict(b.projectId,b.sessionId) || route?.role==='member') return []
      return route?.kind==='desktop'?[{...b,roleVersion:route.version!,resumeAfter:route.resumeAfter}]:[b]
    }),
    recoverSteers() {
      transaction(()=>{
        const {changes}=db.prepare(`UPDATE deliveries SET delivery='unknown',error='工作台重启前未收到插话回执，请在原会话核实。'
          WHERE source='steer' AND delivery='steering'`).run()
        if (changes) db.exec('UPDATE state SET version=version+1')
      })
    },
    queueRejectedSteer(projectId:string,sessionId:string,id:string) {
      return transaction(()=>{
        // Retain the same message, FIFO position and request receipt. A late
        // response cannot move a confirmed steer or follow a changed binding.
        if (coordinatorFor(projectId)?.id!==sessionId || hasCoordinatorConflict(projectId,sessionId)) return false
        const scheduled=pending.all().filter(row=>row.sessionId===sessionId && row.delivery==='scheduled')
        if (scheduled.length>=12) return false
        const {changes}=db.prepare(`UPDATE deliveries SET delivery='scheduled',source=NULL,turn_id=NULL,error=NULL
          WHERE message_id=? AND session_id=? AND source='steer' AND delivery='steering'
            AND EXISTS (SELECT 1 FROM messages WHERE id=deliveries.message_id AND project_id=? AND thread_id IS NULL)`)
          .run(id,sessionId,projectId)
        if (changes) db.exec('UPDATE state SET version=version+1')
        return !!changes
      })
    },
    finishSteer(id:string, delivery:'steered'|'unknown'|'failed', error?:string) {
      transaction(() => {
        if (finishSteer.run(delivery,error ?? null,id).changes) db.exec('UPDATE state SET version=version+1')
      })
    },
    activity(binding:Binding,turnId:string):Activity|undefined {
      const row = findActivity.get(binding.projectId,binding.sessionId,turnId)
      return row && JSON.parse(row.data as string)
    },
    sync(binding:Binding, snapshot:History) {
      return transaction(() => {
        const {projectId,sessionId} = binding
        if (findCoordinator.get(projectId)?.id !== sessionId || location(projectId) !== binding.path) return false
        const route=lead.control.route(projectId)
        if (hasCoordinatorConflict(projectId,sessionId) || route?.role==='member') return false
        if (route?.kind==='desktop' || binding.roleVersion!==undefined) {
          if(route?.kind!=='desktop' || route.version!==binding.roleVersion || route.resumeAfter!==binding.resumeAfter ||
            (db.prepare('SELECT last_turn FROM desktop_sync WHERE project_id=?').get(projectId)?.last_turn??null)!==binding.lastTurn) return false
        }
        let changed = false
        for (const turn of snapshot.turns) {
          // Web submissions already have their own delivery record and reply.
          // Do not compare text: intentionally repeated prompts are distinct.
          const clients=JSON.stringify(turn.clients)
          if(memberTurn.get(projectId,sessionId,turn.id,clients)) continue
          const web = webTurn.get(projectId,sessionId,turn.id,clients)
          // Steering adds a prompt to an existing turn. Only its client ID can
          // suppress that prompt. It never takes ownership of the final answer.
          const steers = new Set(turn.clients.filter(id=>matchSteer.get(id,turn.id,sessionId,projectId)))
          const original = web && (turn.entries.find(e=>e.clientId===web.id) ?? turn.entries.find(e=>e.kind==='prompt'))
          // Anchor on the displayed prompt, including when the workbench owns
          // the message and receipt. Desktop and browser timestamps can differ.
          const prompt = turn.entries.findLast(e=>e.kind==='prompt')
          if (prompt && turn.activity) {
            const id = prompt.clientId && steers.has(prompt.clientId) ? prompt.clientId
              : web && original === prompt ? web.id : prompt.id
            if (saveActivity.run(projectId,turn.id,id,JSON.stringify(turn.activity)).changes) changed = true
          }
          for (const entry of turn.entries) {
            // Additional prompts typed in Desktop can share a web-initiated turn.
            if (entry.clientId && steers.has(entry.clientId)) {
              if (finishSteer.run('steered',null,entry.clientId).changes) changed = true
              continue
            }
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
    unconfirmedDiscussions: () => (unconfirmedDesktop.all() as Delivery[]).filter(discussion.awaitingReply),
    claim(d:Delivery,online?:(lead:Lead)=>boolean) {
      return transaction(() => {
        // Re-check the head and binding under the write lock, after asynchronous availability checks.
        if (!d.threadId && hasCoordinatorConflict(d.projectId,d.sessionId)) return
        if (discussion.step(d.messageId) && !discussion.active(d)) {
          if (discussion.changedBinding(d.projectId)) db.exec('UPDATE state SET version=version+1')
          return
        }
        const tasks = (pending.all() as Delivery[]).filter(row=>row.sessionId===d.sessionId)
        if (tasks[0]?.messageId !== d.messageId || tasks[0].delivery !== 'scheduled' ||
            tasks.some(row=>row.delivery !== 'scheduled' && row.delivery !== 'waiting')) return
        if (!discussion.scopeStillValid(d)) return
        const assigned=!!d.threadId && !!db.prepare('SELECT 1 FROM coordinator_requests WHERE message_id=?').get(d.messageId)
        if (assigned && !lead.orders.canDeliver(lead.get(d.projectId),d.messageId,online)) return
        const createdAt = Date.now()
        db.prepare("UPDATE deliveries SET delivery='sending',dispatched_at=? WHERE message_id=?").run(createdAt,d.messageId)
        db.exec('UPDATE state SET version=version+1')
        return {...d,delivery:'sending' as const,createdAt,assigned}
      })
    },
    outgoing(messageId:string) {
      const row=db.prepare(`SELECT m.text,s.name,s.version,s.text AS body FROM messages m
        LEFT JOIN context_inputs i ON i.message_id=m.id LEFT JOIN shared_context s ON s.id=i.context_id
        WHERE m.id=?`).get(messageId)!
      const text=row.name ? formatShared(String(row.name),Number(row.version),String(row.body),String(row.text)) : String(row.text)
      const paths = pictureNames.all(messageId).map(row=>join(home,String(row.name)))
      return paths.length ? [text,'用户粘贴的本机图片，请按需读取：',...paths].filter(Boolean).join('\n') : text
    },
    activeChildren: () => activeChildren.all() as (ChildTurn & {startedAt:number; delivery:string})[],
    childSteps(turn:ChildTurn, steps:ChildStep[]) {
      return transaction(() => {
        const json = JSON.stringify(steps)
        const {changes} = saveSteps.run(json,turn.messageId,json,turn.messageId,turn.sessionId,turn.turnId)
        if (changes) db.exec('UPDATE state SET version=version+1')
        return !!changes
      })
    },
    pauseActivity(messageId:string) {
      return transaction(() => {
        const {changes} = db.prepare(`UPDATE child_activity SET status='unconfirmed',completed_at=?
          WHERE message_id=? AND status='running'`).run(Date.now(),messageId)
        if (changes) db.exec('UPDATE state SET version=version+1')
        return !!changes
      })
    },
    desktopMembers: () => db.prepare(`SELECT DISTINCT p.id AS projectId,p.path,b.session_id AS id,b.provider FROM child_bindings b
      JOIN threads t ON t.id=b.thread_id JOIN projects p ON p.id=t.project_id
      WHERE b.provider IN ('codex-desktop','antigravity') AND t.status='open'`).all() as
        {projectId:string;path:string;id:string;provider:'codex-desktop'|'antigravity'}[],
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
          messageId = record(projectId,threadId,'message',text)
          db.prepare(`INSERT INTO deliveries(message_id,session_id,session_name,delivery,provider,source,turn_id)
            VALUES (?,?,?,'native','claude','desktop',?)`).run(messageId,sessionId,name,promptId)
        }
        startActivity.run(messageId,Date.now())
        db.exec('UPDATE state SET version=version+1')
        return true
      })
    },
    childDelivery: (sessionId:string) => latestChildDelivery.get(sessionId) as Delivery|undefined,
    children(coordinatorId:string,details=false) {
      requireUniqueCoordinator(coordinatorId)
      const members=listChildren.all(coordinatorId)
      if(!details) return members
      return members.map(row=>{
        const id=String(row.threadId)
        const provider=findChild.get(id)?.provider
        return {...row,provider,...cli.lifecycle.read(id),
          ...(String(provider).endsWith('-cli')?{execution:runs.kind(id)}:{})}
      })
    },
    target(coordinatorId:string, threadId:string) {
      requireUniqueCoordinator(coordinatorId)
      return findTarget.get(coordinatorId,threadId) as {projectId:string;sessionId:string;provider:ChildProvider|CliProvider}|undefined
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
      requireUniqueCoordinator(coordinatorId)
      const row=db.prepare(`SELECT d.delivery,d.error,r.text AS reply,
        (a.attempt<>t.attempt OR a.version<>t.version OR ctx.version IS NOT ctx.latest OR b.session_id IS NOT d.session_id OR b.provider IS NOT d.provider) AS stale
        FROM coordinator_requests cr
        JOIN deliveries d ON d.message_id=cr.message_id JOIN messages m ON m.id=d.message_id
        JOIN coordinators c ON c.project_id=m.project_id AND c.session_id=cr.coordinator_id
        LEFT JOIN task_context ctx ON ctx.message_id=cr.message_id
        LEFT JOIN task_attempts a ON a.message_id=cr.message_id LEFT JOIN project_tasks t ON t.id=a.task_id
        LEFT JOIN child_bindings b ON b.thread_id=m.thread_id
        LEFT JOIN messages r ON d.reply_id=r.id WHERE cr.coordinator_id=? AND cr.message_id=?`)
        .get(coordinatorId,messageId)
      if (!row) return
      const {stale,...delivery}=row
      return stale ? {...delivery,stale:true} : delivery
    },
    update(d:Delivery, change:DeliveryUpdate) {
      return transaction(() => {
        const current = db.prepare('SELECT delivery FROM deliveries WHERE message_id=?').get(d.messageId)
        if (current?.delivery !== d.delivery || change.delivery === d.delivery) return false
        if (!d.threadId && hasCoordinatorConflict(d.projectId,d.sessionId)) return false
        if (d.delivery === 'waiting' && change.delivery === 'sending') {
          // User input may have arrived while Desktop was reporting its idle state.
          const head = pending.all().find(row => row.sessionId === d.sessionId)
          if (head?.messageId !== d.messageId || !waitingReport.get(d.messageId)) return false
          db.prepare('UPDATE child_reports SET submitted_at=? WHERE message_id=?').run(Date.now(),d.messageId)
        }
        if (d.threadId && !discussion.step(d.messageId)) {
          if (change.delivery === 'running') startActivity.run(d.messageId,Date.now())
          const status = change.delivery === 'answered' ? 'completed' : change.delivery === 'failed' ? 'failed'
            : change.delivery === 'cancelled' ? 'interrupted' : change.delivery === 'unknown' ? 'unconfirmed' : null
          if (status) stopActivity.run(status,Date.now(),d.messageId)
        }
        const reply = change.reply ? record(d.projectId,d.threadId,'message',change.reply) : null
        db.prepare(`UPDATE deliveries SET delivery=?,queue_id=coalesce(?,queue_id),
          turn_id=coalesce(?,turn_id),error=?,reply_id=? WHERE message_id=?`).run(
          change.delivery,change.queueId ?? null,change.turnId ?? null,change.error ?? null,reply,d.messageId)
        discussion.observe(d,change)
        db.exec('UPDATE state SET version=version+1')
        return true
      })
    },
    action(request:ReturnType<typeof readRequest>, checked?:Check) {
      const {requestId,action} = request
      return withPictures(home,write => transaction(() => {
        const {fingerprint,id} = receipt(request,checked?.coordinatorId)
        if (id) return {id, changed:false}
        const result = applyAction(action,requestId,checked)
        if ('pictures' in action && action.pictures) {
          for (const name of write(action.pictures)) db.prepare('INSERT INTO pasted_images VALUES (?,?)').run(result.id,name)
        }
        if (result.changed && ['bindThread','bindCoordinator','editProject','setStatus'].includes(action.type)) {
          if (action.type==='bindThread') brief.bindingChanged(action.threadId)
          if (action.type==='bindThread' || action.type==='setStatus' && action.status==='done') {
            const current=lead.get(action.projectId)
            if(current) lead.detachResident(current,action.threadId)
          }
          if ('projectId' in action) discussion.changedBinding(action.projectId)
          cancelDetached.run()
          cancelScheduled.run()
          db.prepare(`DELETE FROM child_activity WHERE message_id NOT IN (SELECT a.message_id ${boundActivity})`).run()
        }
        db.prepare('INSERT INTO receipts VALUES (?, ?, ?)').run(requestId, fingerprint, result.id)
        if (result.changed) db.exec('UPDATE state SET version = version + 1 WHERE id = 1')
        return result
      }))
    },
    state() {
      const {version, projects} = transaction(() => {
        const {version} = db.prepare('SELECT version FROM state').get() as {version: number}
        const projects = (db.prepare('SELECT id, name, path, environment FROM projects ORDER BY rowid').all() as Project[])
          .map(project => {
            const coordinator=coordinatorFor(project.id) ?? null
            return {...project,mode:brief.plans.mode(project.id),coordinator,brief:coordinator?brief.snapshot(project.id,coordinator.id):undefined,
              threads: [] as Thread[],messages: [] as Message[]}
          })
        const byId = new Map(projects.map(project => [project.id, project]))
        const threads = db.prepare(`
          SELECT t.id, t.project_id AS projectId, t.title, t.status, t.created_at AS createdAt,
            b.provider,b.session_id AS sessionId, b.session_name AS sessionName,
            x.model,x.effort,x.confirmed,x.user_settings AS userSettings,
            CASE WHEN x.thread_id IS NOT NULL THEN (SELECT delivery FROM deliveries WHERE session_id=b.session_id
              AND delivery NOT IN ('scheduled','withdrawn') ORDER BY rowid DESC LIMIT 1) END AS lastDelivery
          FROM threads t LEFT JOIN child_bindings b ON b.thread_id=t.id LEFT JOIN cli_members x ON x.thread_id=t.id ORDER BY t.rowid
        `).all() as (Thread & {projectId: string;model:string;effort:string;confirmed:number;lastDelivery:string;userSettings:number|null})[]
        const messages = db.prepare(`
          SELECT m.id, m.project_id AS projectId, m.thread_id AS threadId, m.text, m.created_at AS createdAt,
            CASE WHEN d.message_id IS NOT NULL THEN 'prompt' WHEN r.reply_id IS NOT NULL THEN 'reply' ELSE m.kind END AS kind,
            coalesce(d.provider,r.provider) AS provider,nullif(coalesce(d.source,r.source),'steer') AS source,
            CASE WHEN cr.message_id IS NOT NULL THEN 'coordinator' ELSE a.provider END AS sender,
            t.title AS senderTitle,x.task_id AS taskId,x.version AS taskVersion,
            (SELECT g.message_id FROM delivery_grants g WHERE g.message_id=x.message_id) AS assignmentMessageId,
            CASE WHEN x.task_id IS NOT NULL THEN x.version<>p.version OR x.attempt<>p.attempt OR ctx.version IS NOT ctx.latest
              OR b.session_id IS NOT r.session_id OR b.provider IS NOT r.provider END AS stale,
            CASE WHEN d.source IS NOT 'desktop' THEN d.delivery END AS delivery, d.error, coalesce(d.session_name,r.session_name) AS sessionName
          FROM messages m LEFT JOIN deliveries d ON d.message_id=m.id LEFT JOIN deliveries r ON r.reply_id=m.id
            LEFT JOIN coordinator_requests cr ON cr.message_id=m.id LEFT JOIN child_reports a ON a.message_id=m.id
            LEFT JOIN threads t ON t.id=a.thread_id
            LEFT JOIN task_context ctx ON ctx.message_id=r.message_id
            LEFT JOIN task_attempts x ON x.message_id=r.message_id LEFT JOIN project_tasks p ON p.id=x.task_id
            LEFT JOIN child_bindings b ON b.thread_id=p.thread_id
          WHERE coalesce(d.source,r.source) IS NOT 'discussion' AND (coalesce(d.source,r.source) IS NOT 'desktop' OR EXISTS (
            SELECT 1 FROM child_bindings b WHERE b.thread_id=m.thread_id AND b.provider='claude'
              AND b.session_id=coalesce(d.session_id,r.session_id)))
          ORDER BY m.rowid
        `).all() as (Omit<Message,'body'|'images'|'activity'|'pictures'|'stale'|'exchange'|'cancelling'|'questionOpen'|'originRunId'> & {projectId:string;stale:number|null})[]
        for (const {projectId,provider,sessionId,sessionName,model,effort,confirmed,lastDelivery,userSettings,...thread} of threads) {
          byId.get(projectId)?.threads.push(sessionId ? {...thread,...cli.lifecycle.read(thread.id),provider,sessionId:(provider==='agy-cli'||provider==='codex-cli') && !confirmed?undefined:sessionId,sessionName,...(model?{model,effort,confirmed:!!confirmed,lastDelivery,...(provider==='claude-cli'?{userSettings:userSettings===1}:{}),...runs.summary(thread.id)}:{})} : thread)
        }
        const pictures = new Map<string,string[]>()
        for (const row of db.prepare('SELECT message_id,name FROM pasted_images ORDER BY rowid').all()) {
          const id = row.message_id as string
          pictures.set(id,[...pictures.get(id) ?? [],String(row.name)])
        }
        for (const {projectId,taskId,taskVersion,assignmentMessageId,stale,...message} of messages) {
          byId.get(projectId)?.messages.push({...message,pictures:pictures.get(message.id),
            ...(taskId?{taskId,taskVersion,stale:!!stale}:{}),...(assignmentMessageId?{assignmentMessageId}:{})})
        }
        // Mirror one durable answer to the originating coordinator. This never
        // queues a model turn, and a different coordinator cannot inherit it.
        for (const row of db.prepare(`SELECT m.id,m.project_id,CASE WHEN ltrim(r.text,char(9,10,13,32)) LIKE '【待回复】%' THEN '成员需要用户回复，请在子会话查看。'
              WHEN length(r.text)>360 THEN substr(r.text,1,360)||'…（交付节选）'
              ELSE coalesce(r.text,d.error) END AS text,
            coalesce(r.created_at,a.completed_at,m.created_at) AS created_at,t.title,d.delivery,d.provider,
            x.task_id,x.version,(x.version<>p.version OR x.attempt<>p.attempt OR ctx.version IS NOT ctx.latest) AS stale FROM coordinator_requests cr
            JOIN deliveries d ON d.message_id=cr.message_id JOIN messages m ON m.id=d.message_id
            LEFT JOIN task_context ctx ON ctx.message_id=m.id
            LEFT JOIN task_attempts x ON x.message_id=m.id LEFT JOIN project_tasks p ON p.id=x.task_id
            LEFT JOIN messages r ON r.id=d.reply_id LEFT JOIN child_activity a ON a.message_id=m.id
            JOIN threads t ON t.id=m.thread_id JOIN coordinators c ON c.project_id=t.project_id
            WHERE d.provider IN ('claude-cli','agy-cli','codex-cli') AND c.session_id=cr.coordinator_id AND (r.id IS NOT NULL OR d.error IS NOT NULL)`).all()) {
          byId.get(String(row.project_id))?.messages.push({id:'report-'+row.id,threadId:null,kind:'report',provider:row.provider as CliProvider,
            text:String(row.text),createdAt:Number(row.created_at),sessionName:String(row.title),reportStatus:String(row.delivery),
            ...(row.task_id?{taskId:String(row.task_id),taskVersion:Number(row.version),stale:!!row.stale}:{})})
        }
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
        for (const row of db.prepare(`SELECT a.message_id,a.status,a.started_at,a.completed_at,a.steps ${boundActivity}
            WHERE a.status='running' OR a.steps<>'[]'`).all()) {
          activity.set(row.message_id as string,{status:row.status as Activity['status'],startedAt:row.started_at as number,
            completedAt:row.completed_at as number|null,steps:JSON.parse(row.steps as string)})
        }
        const bodies=new Map(db.prepare(`SELECT first.message_id,first.version,substr(first.body,1,240) AS preview,
          (SELECT count(*) FROM member_pages p WHERE p.message_id=first.message_id AND p.part=-1) AS pages
          FROM member_pages first WHERE first.part=-1 AND first.page=0`).all().map(r=>[String(r.message_id),
            {preview:String(r.preview),ref:{part:-1,version:String(r.version),pages:Number(r.pages)}}]))
        const internal=exchanges()
        const questions=new Map(cli.questions.rows().map(q=>[q.id,q]))
        const questionReports=new Map([...questions.values()].filter(q=>q.reportId).map(q=>[q.reportId,q.answerReplyId]))
        const questionResults=new Map([...questions.values()].filter(q=>q.reportId && q.answerReplyId).map(q=>[q.answerReplyId,q.runId]))
        for (const project of projects) {
          project.messages.sort((a,b) => a.createdAt-b.createdAt)
          project.messages = project.messages.flatMap((m):Message[] => {
            if(questionReports.has(m.id)) return []
            const q=questions.get(m.id)
            if(q) {
              m.kind='reply'
              m.provider=q.provider as CliProvider
              m.questionOpen=!!q.active
            }
            const originRunId=questionResults.get(m.id)
            if(originRunId) m.originRunId=originRunId
            const body=bodies.get(m.id)
            if(body && !m.assignmentMessageId && m.source!=='team-exchange') {
              m.body=body.ref
              m.text=body.preview
            }
            const exchange=internal.get(m.id)
            if (exchange && !q) {
              const answerId=questionReports.get(exchange.messageId)
              m.exchange=answerId?{...exchange,messageId:answerId}:exchange
            }
            if (m.delivery==='running' && cli.isCancelling(m.id)) m.cancelling=true
            const detail = activity.get(m.id)
            return detail ? [m,{id:'activity-'+m.id,threadId:m.threadId,kind:'activity',text:'执行过程',
              source:'desktop',createdAt:m.createdAt,activity:detail,exchange}] : [m]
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
