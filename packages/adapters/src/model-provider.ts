// Only the Coordinator decides when a model or tool may run. A provider is a
// single Responses transport, never an agent, account router or retry loop.
import type {ImageMime} from './image-input.ts'

export type ProviderId='codex-subscription'|'openrouter'
// imageInput is only set when the provider's own catalog confirms image input
// for that model. An absent flag means unknown, never "probably supported".
export type ModelInfo={id:string;label:string;efforts?:string[];imageInput?:true}
export function validModelId(value:unknown):value is string {
  // OpenRouter uses a single leading tilde for floating model aliases.
  return typeof value==='string' && value.length<=200 && /^~?[a-zA-Z0-9_./:@+-]+$/u.test(value)
}
export type ToolSpec={name:string;description:string;inputSchema:Record<string,unknown>}
export type ToolCall={callId:string;name:string;arguments:string}
// One user turn with pasted images. Text and images belong to the same message.
export type ModelImage={mime:ImageMime;data:string}
export type ModelMessage=
  | {type:'text';role:'assistant'|'user';text:string}
  | {type:'image';role:'user';text:string;images:ModelImage[]}
  | {type:'continuation';ref:object}
  | {type:'tool_result';callId:string;output:string}
export type TurnInput={
  requestId:string
  profileId:string
  conversationId:string
  instructions:string
  messages:ModelMessage[]
  model:string
  effort?:string
  tools:ToolSpec[]
  signal:AbortSignal
}
export type Usage={inputTokens?:number;outputTokens?:number;cachedTokens?:number;reasoningTokens?:number;cost?:number}
export type Completed={
  type:'completed';responseId:string;actualModel:string;toolCalls:ToolCall[]
  text:string;continuation:object;opaqueCharacters?:number;usage?:Usage;requestId?:string
}
export type ProviderEvent=
  | {type:'text_delta'|'summary_delta';text:string}
  | Completed
  | {type:'failed';error:ModelFailure}
export interface ModelProvider {
  readonly id:ProviderId
  readonly sessionSignal?:AbortSignal
  isPaused?(profileId:string):boolean
  resume?(profileId:string):boolean
  listModels(profileId:string,signal?:AbortSignal):Promise<ModelInfo[]>
  streamTurn(input:TurnInput):AsyncIterable<ProviderEvent>
}

export const errorMessages={
  auth_invalid:'登录未通过核对，请重新授权。',
  auth_expired:'请重新登录后再试。',
  auth_rejected:'当前账号未获得此项权限。',
  credential_store_error:'无法安全保存授权，已停止使用该账号。',
  model_unavailable:'所选模型不在该账号当前的模型列表中，请重新选择。',
  image_input_unsupported:'所选模型的目录未确认支持图片输入，图片没有发送。请更换模型后重新发送。',
  image_unavailable:'附带的图片无法读取或已损坏，没有发送给模型。请重新粘贴后发送。',
  incomplete_response:'响应缺少结束确认，未执行本次工具请求。',
  protocol_error:'响应格式或工具参数不一致，未执行本次工具请求。',
  request_conflict:'同一请求编号不能用于不同内容。',
  upstream_unavailable:'暂时无法连接模型服务。',
  rate_limited:'模型请求已限流，请稍后手动重试。',
  subscription_sharing_unsupported_capability:'当前套餐不支持所请求的能力。',
  subscription_sharing_usage_limit_exceeded:'本账号套餐用量已达上限，请核对套餐或应用限额。',
  subscription_sharing_usage_unavailable:'暂时无法确认本账号的套餐用量。',
  cancelled:'已停止本轮，不再处理未执行的工具请求。',
  delivery_unknown:'模型请求的结果待核对，未自动重发。',
  budget_exhausted:'本轮已到执行上限，请先查看已完成的派发。',
  invalid_clarification:'未收到完整的复述或 8 至 12 个不同的术语。请补充说明或重新提问，本轮没有派发任务。',
  invalid_tool:'未执行无效或未经授权的工具请求。',
  worker_unavailable:'本次没有可供自动选择的 CLI 成员，请检查派单权限和额度。',
} as const
export type FailureCode=keyof typeof errorMessages
export type ModelFailure={
  code:FailureCode;message:string;httpStatus?:number;requestId?:string;retryAfterMs?:number
}
export class ProviderError extends Error {
  readonly detail:ModelFailure
  constructor(code:FailureCode,meta:Omit<ModelFailure,'code'|'message'>={}) {
    super(errorMessages[code])
    // Rewrapping another failure must not copy arbitrary upstream fields into a UI trace.
    this.detail={code,message:this.message}
    if (meta.httpStatus!==undefined && Number.isInteger(meta.httpStatus) && meta.httpStatus>=100 && meta.httpStatus<=599) {
      this.detail.httpStatus=meta.httpStatus
    }
    if (safeRequestId(meta.requestId)) this.detail.requestId=meta.requestId
    if (meta.retryAfterMs!==undefined && Number.isSafeInteger(meta.retryAfterMs) && meta.retryAfterMs>=0) {
      this.detail.retryAfterMs=meta.retryAfterMs
    }
  }
}
export function failure(error:unknown, fallback:FailureCode='upstream_unavailable'):ModelFailure {
  if (error instanceof ProviderError) return error.detail
  const code=error && typeof error==='object' && 'code' in error && typeof error.code==='string' && Object.hasOwn(errorMessages,error.code)
    ? error.code as FailureCode : fallback
  return {code,message:errorMessages[code]}
}

export function assertActive(signal:AbortSignal) {
  if (signal.aborted) throw new ProviderError('cancelled')
}
export function credentialForEchoCheck(secret?:string) {
  // An accepted OpenRouter key is at least 14 characters. Short synthetic
  // credentials are too ambiguous to search for in ordinary model output.
  return secret && secret.length>=14 ? secret : undefined
}
export function hasCredentialEcho(value:unknown,secret?:string) {
  const credential=credentialForEchoCheck(secret)
  if (!credential) return false
  if (typeof value==='string') return value.includes(credential)
  const remaining=[value]
  const seen=new WeakSet<object>()
  while (remaining.length) {
    const entry=remaining.pop()
    if (typeof entry==='string' && entry.includes(credential)) return true
    if (!entry || typeof entry!=='object' || seen.has(entry)) continue
    seen.add(entry)
    for (const [key,nested] of Object.entries(entry)) {
      if (key.includes(credential)) return true
      remaining.push(nested)
    }
  }
  return false
}
export function safeRequestId(value:unknown,secret?:string) {
  return typeof value==='string' && /^[a-zA-Z0-9_.:-]{1,150}$/u.test(value) && !hasCredentialEcho(value,secret)?value:undefined
}
export function serviceFailure(error:unknown,status?:number,headers?:Headers,secret?:string) {
  const record=error && typeof error==='object'?error as Record<string,unknown>:{}
  const raw=record.code
  const retry=headers?.get('retry-after')
  const delay=retry ? (/^\d+$/u.test(retry)?Number(retry)*1000:Date.parse(retry)-Date.now()) : NaN
  const code:FailureCode=raw==='subscription_sharing_usage_limit_exceeded' || raw==='subscription_sharing_usage_unavailable' ||
    raw==='subscription_sharing_unsupported_capability' ? raw :
    status===401 || status===403 || raw==='invalid_api_key' || raw==='subscription_sharing_invalid_user'?'auth_rejected':
    status===429 || raw==='rate_limit_exceeded'?'rate_limited':raw==='model_not_found'?'model_unavailable':
    status && status>=500?'delivery_unknown':'upstream_unavailable'
  return new ProviderError(code,{httpStatus:status,requestId:safeRequestId(headers?.get('x-request-id'),secret),
    ...(Number.isSafeInteger(delay)?{retryAfterMs:Math.max(0,delay)}:{})})
}
