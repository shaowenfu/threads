import {lstatSync,opendirSync,realpathSync,type BigIntStats} from 'node:fs'
import {isAbsolute,join} from 'node:path'

export type Speaker = 'codex' | 'antigravity'
export type Assignment = {task:string;files:string[]}
export type Decision = {summary:string;codex:Assignment;antigravity:Assignment}
type Intent = 'discuss' | 'execute' | 'discuss-execute'

const executePhrases = new Set([
  '按刚才方案做','按刚才的方案做','就这么做','按讨论方案执行','执行刚才的方案',
  'execute the agreed plan','execute the plan we just discussed','proceed with the agreed plan','go ahead with the agreed plan','let’s do it','let\'s do it',
])
const discussAndExecutePhrases = new Set([
  '讨论一轮后直接做','讨论一轮后直接执行',
  'discuss once, then execute','discuss once then execute','discuss one round, then execute',
])
const assistantConsent = /[,，]\s*(?:允许临时助手|allow temporary assistants?)$/u
const uncertain = /[?？…]|\.\.\.|^(?:[ \t]*(?:>|["“‘「『])|(?: {4,}|\t)\S)/mu
const cautionaryLanguage = /(?:不要|别|不必|不需要|不能|暂不|无需|禁止|不允许)(?:\s*(?:直接|现在|先|自动|再|马上))?\s*(?:执行|做|照做|改(?:代码|文件|动)|写|实施|动手|临时助手|使用临时助手)|(?:只要?|仅)\s*(?:讨论|分析)|(?:引用|引述|原话|示例|例子|这句话)\s*[:：]|\b(?:quotes?|quoting|examples?|phrases?)\s*:|\b(?:do not|don't|don’t|never|without)\s+(?:(?:actually|directly|automatically|immediately|yet)\s+)?(?:execute|proceed|go ahead|do it|implement|use temporary assistants?|allow temporary assistants?)\b|\b(?:discussion only|discuss only|only discuss|no execution|no temporary assistants?|not yet|hold off)\b/iu

function shortcut(text:string) {
  const normalized=text.trim().replace(/[。.!！]+$/u,'').trimEnd().toLowerCase()
  const allow=assistantConsent.test(normalized)
  const phrase=allow ? normalized.replace(assistantConsent,'').trimEnd() : normalized
  if (executePhrases.has(phrase)) return {intent:'execute',allow} as const
  if (discussAndExecutePhrases.has(phrase)) return {intent:'discuss-execute',allow} as const
}

function intentFromMessage(text:string):{intent:Intent;allow:boolean} {
  const discuss={intent:'discuss',allow:false} as const
  if (uncertain.test(text) || cautionaryLanguage.test(text) || /```|~~~/u.test(text) ||
      /(?:\b(?:quote|quotation|example|sample)|(?:原话|引文|引用|示例|例子))\s*[。.]?\s*\r?\n/iu.test(text)) return discuss
  const full=shortcut(text)
  if (full) return full
  const message=text.trim()
  const clauses=message.split(/(?:\r?\n|[。！]|[.!](?=\s))+/u).map(part=>part.trim()).filter(Boolean)
  const lead=clauses[0]?.split(/[:：]/u,2)
  const first=lead && (lead[1]?.trim() || clauses.length>1) ? shortcut(lead[0]) : undefined
  const last=clauses.length>1 ? shortcut(clauses.at(-1)!) : undefined
  if (first && last) return discuss
  if (first?.intent==='discuss-execute') return first
  if (last?.intent==='discuss-execute') return last
  return discuss
}

export function discussionIntent(text:string):Intent {
  return intentFromMessage(text).intent
}

export function allowAssistants(text:string) {
  return intentFromMessage(text).allow
}

export function decisionInstruction() {
  return `本轮只把已经公开讨论的方案整理成分工，不要执行任务、改文件、派单或申请权限。
仅输出一个 JSON 对象，结构必须是 {"summary":"已商定的方案","codex":{"task":"独立任务","files":["相对路径"]},"antigravity":{"task":"独立任务","files":[]}}。
两个任务须具体、不同且可以独立完成。files 是各自独占的相对工作路径。空数组表示只读。禁止范围重叠、绝对路径、向上跳转、隐藏或凭据路径，以及命令、授权和额外字段。若无法安全划分或讨论尚无明确方案，输出 {}。`
}

const promptOperators = /[`|;&<>]|\$\(|\r|\n/u
const executionDirective = /(?:^|\s)--[a-z][a-z0-9-]*\b|\b(?:sudo|chmod|chown|powershell|cmd\.exe|bash|sh)\s+\S|\b(?:rm|curl|wget|git|npm|pnpm|npx|node|python3?)\s+(?:-\S|install\b|push\b|commit\b|checkout\b|test\b|run\b|exec\b)|(?:绕过|关闭|提升|扩大)(?:沙箱|权限|审批)|(?:提供|读取|打印|发送)(?:密码|凭据|令牌|密钥)|\b(?:bypass|disable|escalate|grant)\s+(?:the\s+)?(?:sandbox|permissions?|approval|access)\b/iu
const commandText = /(?:^|(?:运行|执行|调用|输入)\s*|\b(?:run|execute|invoke)\s+)(?:rm|curl|wget|git|npm|pnpm|yarn|npx|node|python3?|ps|ls|cat|sed|awk|echo|cp|mv|touch)(?:\s|$)/iu
const externalPath = /(?:^|[\s"'(：:,，])(?:\/|[a-z]:[\\/]|~\/|\.{1,2}[\\/])|(?:^|[\s/])\.(?:env|aws|ssh|netrc|npmrc|pypirc|git-credentials)(?:[.\s/]|$)/iu
const sensitivePath = /(?:^|[._-])(?:credentials?|secrets?|passwords?|tokens?|private[_-]?keys?|id[_-]?(?:rsa|ed25519|ecdsa|dsa))(?:$|[._-])|\.(?:pem|key|pfx|p12|kdbx)$/iu

function jsonObject(text:string,propertyCount:number) {
  if (text.length>32_000) return
  const trimmed=text.trim()
  const source=/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(trimmed)?.[1] ?? trimmed
  if (!source.trimStart().startsWith('{')) return
  try {
    const data:unknown=JSON.parse(source)
    if (!object(data)) return
    // JSON.parse keeps the final value of a repeated key. Count property
    // tokens too so a duplicate cannot disappear during parsing.
    let properties=0
    for (const match of source.matchAll(/"(?:\\[\s\S]|[^"\\])*"/gu)) {
      if (/^\s*:/u.test(source.slice(match.index+match[0].length))) properties++
    }
    if (properties===propertyCount) return data
  } catch { /* Freeform or malformed responses never authorize work. */ }
}

function object(value:unknown):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value)
}

function plain(value:unknown,limit:number):string|undefined {
  if (typeof value!=='string' || !value.trim() || value.length>limit ||
      /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) || promptOperators.test(value) || executionDirective.test(value) || commandText.test(value) || externalPath.test(value)) return
  return value.trim()
}

function pathKey(path:unknown) {
  if (typeof path!=='string' || path.length>240 || path!==path.normalize('NFC')) return
  const parts=path.split('/')
  if (parts.some(part=>!/^[\p{L}\p{N}_][\p{L}\p{M}\p{N} ._-]*$/u.test(part) ||
    /[ .]$/u.test(part) || sensitivePath.test(part))) return
  return path.toLowerCase()
}

function assignment(value:unknown):Assignment|undefined {
  if (!object(value) || Object.keys(value).length!==2 || !Array.isArray(value.files) || value.files.length>32) return
  const task=plain(value.task,2000)
  if (!task) return
  const keys=new Set<string>()
  const files:string[]=[]
  for (const path of value.files) {
    const key=pathKey(path)
    if (!key || keys.has(key)) return
    keys.add(key)
    files.push(path)
  }
  return {task,files}
}

function taskKey(text:string) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu,'')
}

export function parseDecision(text:string):Decision|undefined {
  const data=jsonObject(text,7)
  if (!data || Object.keys(data).length!==3) return
  const summary=plain(data.summary,2000)
  const codex=assignment(data.codex)
  const antigravity=assignment(data.antigravity)
  if (!summary || !codex || !antigravity) return
  if (![summary,codex.task,antigravity.task].every(part=>/[\p{L}\p{N}]/u.test(part)) ||
      taskKey(codex.task)===taskKey(antigravity.task)) return
  if (scopesOverlap(codex.files,antigravity.files)) return
  return {summary,codex,antigravity}
}

function scopesOverlap(first:string[],second:string[]) {
  const right=second.map(path=>path.toLowerCase())
  return first.some(path=>{
    const left=path.toLowerCase()
    return right.some(other=>left===other || left.startsWith(other+'/') || other.startsWith(left+'/'))
  })
}

/** Validate the existing write scopes against the current project tree. */
export function validDecisionPaths(folder:string,plan:Decision):boolean {
  const {codex,antigravity}=plan
  if (!isAbsolute(folder) || ![codex.files,antigravity.files].every(files=>
    files.length<=32 && files.every(file=>!!pathKey(file))) ||
    scopesOverlap(codex.files,antigravity.files)) return false
  try {
    const root=realpathSync.native(folder)
    const rootStat=lstatSync(root,{bigint:true})
    if (!rootStat.isDirectory()) return false
    const owners=new Map<string,Speaker>()
    const physicalPaths=new Map<string,string>()
    let remaining=4096

    function identity(path:string,stat:BigIntStats) {
      if (stat.dev!==rootStat.dev || !(stat.isDirectory() || stat.isFile() && stat.nlink===1n)) return
      const id=stat.dev+':'+stat.ino
      const prior=physicalPaths.get(id)
      if (prior && prior!==path) return
      physicalPaths.set(id,path)
      return id
    }

    identity(root,rootStat)
    function scan(path:string,stat:BigIntStats,owner:Speaker):boolean {
      const id=identity(path,stat)
      if (!id) return false
      const prior=owners.get(id)
      if (prior) return prior===owner
      owners.set(id,owner)
      if (!stat.isDirectory()) return true
      const dir=opendirSync(path)
      try {
        const beforeRead=lstatSync(path,{bigint:true})
        if (!beforeRead.isDirectory() || beforeRead.dev!==stat.dev || beforeRead.ino!==stat.ino) return false
        for (let entry=dir.readSync();entry;entry=dir.readSync()) {
          if (--remaining<0 || !pathKey(entry.name)) return false
          const child=join(path,entry.name)
          if (!scan(child,lstatSync(child,{bigint:true}),owner)) return false
        }
        return true
      } finally {
        dir.closeSync()
      }
    }

    function scope(file:string,owner:Speaker) {
      const parts=file.split('/')
      let path=root
      for (const [index,part] of parts.entries()) {
        path=join(path,part)
        const stat=lstatSync(path,{bigint:true,throwIfNoEntry:false})
        if (!stat) return true
        if (index===parts.length-1) return scan(path,stat,owner)
        if (!stat.isDirectory() || !identity(path,stat)) return false
      }
      return false
    }

    return codex.files.every(file=>scope(file,'codex')) &&
      antigravity.files.every(file=>scope(file,'antigravity'))
  } catch {
    // A concurrent change or unreadable entry makes this snapshot inconclusive.
    return false
  }
}

export function workInstruction(owner:Speaker,plan:Decision,allowAssistant:boolean) {
  const own=plan[owner], peer=plan[owner==='codex'?'antigravity':'codex']
  return [
    '执行以下已确认的分工。只完成你的独立任务，不派发新的工作，不改动另一位成员负责的文件，也不申请额外权限。',
    '已确认的方案为 '+plan.summary,
    '你的任务为 '+own.task,
    own.files.length ? '你的可写范围为 '+JSON.stringify(own.files) : '你的任务为只读，不修改文件。',
    peer.files.length ? '另一位成员独占 '+JSON.stringify(peer.files) : '另一位成员负责只读任务。',
    '完成后报告实际改动、检查结果和可核对的证据。若受阻，说明原因和未完成项。未经检查的内容请明确标出。',
    allowAssistant
      ? '若确需一次临时文本助手独立核对，请单独回复一个 JSON 对象 {"assistant":"纯文本核对问题"}。问题不得包含命令、路径、模型、权限或再次请求助手。'
      : '本轮无临时助手授权。',
  ].join('\n')
}

const assistantFields = /[/\\]|\b[\w-]+\.[a-z][\w-]*\b|(?:命令|路径|模型|权限|递归|子代理|临时助手|派发|授权)\s*[:：]|(?:派发|调用|转交|启动|创建|委派|请求|使用)(?:一个|一位|另一个|另一位)?(?:助手|子代理|临时助手|模型|ChatGPT|Claude|Gemini)|\b(?:model|command|path|permission|shell|agent|assistant)\s*[:=]|\b(?:gpt|claude|gemini|o[134])[-_.\d]|\b(?:spawn|invoke|dispatch|delegate|call|launch|start|use|ask)\s+(?:an?\s+|another\s+|the\s+|a temporary\s+)?(?:agent|assistant|subagent|model|tool|chatgpt|claude|gemini)\b/iu

export function assistantRequest(text:string):string|undefined {
  const data=jsonObject(text,1)
  const question=plain(data?.assistant,500)
  if (question && /[\p{L}\p{N}]/u.test(question) && !assistantFields.test(question)) return question
}
