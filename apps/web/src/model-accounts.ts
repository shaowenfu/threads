import {createHmac,randomUUID} from 'node:crypto'
import {realpathSync} from 'node:fs'
import {createThreadsOAuth, type ThreadsOAuthOptions} from '../../../packages/adapters/src/threads-oauth.ts'
import {OAuthFailure,type LoginStage} from '../../../packages/adapters/src/threads-oidc.ts'
import {CodexSubscriptionProvider, OpenRouterProvider} from '../../../packages/adapters/src/responses-provider.ts'
import {
  assertActive, errorMessages, failure, ProviderError,
  type ModelInfo, type ModelProvider, type ProviderId,
} from '../../../packages/adapters/src/model-provider.ts'
import {WorkbenchError} from './workbench-store.ts'

type Options = Pick<ThreadsOAuthOptions,'fetch'|'now'|'timeoutMs'|'requestTimeoutMs'> & {changed?: () => void}
type Status = 'disconnected'|'loading'|'ready'|'error'

// Re-entering the exact same API key can reconnect its offline queue. Only
// the opaque, workbench-specific UUID is a project setting. A different key
// must never silently inherit the previous model's conversation or work.
function routerProfile(home:string,key:string) {
  const bytes=createHmac('sha256',key).update('Threads/OpenRouter/v1\0'+realpathSync(home)).digest()
  bytes[6]=(bytes[6]&15)|128
  bytes[8]=(bytes[8]&63)|128
  const hex=bytes.subarray(0,16).toString('hex')
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
}
type Account = {
  provider: ProviderId; profileId: string; status: Status; models: ModelInfo[]; error?: string
  key?: string; catalogSecret?: string; stop: AbortController; lease: AbortController; loading?: Promise<void>; client: ModelProvider
  running:Set<{model:string;effort?:string;controller:AbortController}>
}
type Login = {
  profileId?: string; status:'pending'|'error'; error?: string; stop: AbortController
  link?: {path:string; url:string}
}

// Keep diagnostics useful without retaining a URL, provider error text,
// authorization code, identity claim or any token value.
const loginChecks: Record<LoginStage,string>={
  callback:'授权回调',state:'本次登录标识',client:'应用注册编号',exchange:'授权响应',keys:'验证公钥',
  signature:'身份签名',issuer:'签发方',audience:'应用身份',nonce:'本次登录凭据绑定',identity:'账号一致性',
  time:'签发时间或有效期',grant:'授权格式',
}
function message(error: unknown) {
  if (error instanceof OAuthFailure && error.code==='auth_invalid' && error.stage) {
    return '登录未通过核对（'+loginChecks[error.stage]+'）。'+(error.stage==='time'?'请先同步设备时间。':'请重新授权。')
  }
  if (error && typeof error === 'object' && 'code' in error) {
    if (error.code === 'auth_denied') return '本次登录未授权。'
    if (error.code === 'timeout') return '等待授权超时，请重新登录。'
    if (error.code === 'auth_busy') return '本次授权仍在进行中。'
  }
  return errorMessages[failure(error).code]
}

// The model directory alone is not proof of a valid OpenRouter key. Discard
// all account metadata after checking the authenticated endpoint.
async function verifyKey(request: typeof fetch, key:string, signal:AbortSignal) {
  const url = 'https://openrouter.ai/api/v1/key'
  const response = await request(url, {
    method:'GET', headers:{Authorization:'Bearer ' + key, Accept:'application/json'},
    redirect:'error', credentials:'omit', cache:'no-store', signal,
  })
  if (response.redirected || (response.url && response.url !== url) || !response.ok) {
    throw new ProviderError([401,403].includes(response.status) ? 'auth_rejected' : 'upstream_unavailable')
  }
  const body = await response.json()
  if (!body?.data || typeof body.data !== 'object' || Array.isArray(body.data) || body.data.disabled === true) {
    throw new ProviderError('auth_rejected')
  }
}

export function createModelAccounts(home:string, options:Options = {}) {
  const oauth = createThreadsOAuth(home, {
    fetch:options.fetch, now:options.now, timeoutMs:options.timeoutMs, requestTimeoutMs:options.requestTimeoutMs,
  })
  const accounts = new Map<string,Account>()
  const leaving = new Set<string>()
  let closed = false, login: Login | undefined
  const changed = () => { if (!closed) options.changed?.() }

  function available(a:Account) {
    return !closed && a.status === 'ready' && !a.stop.signal.aborted &&
      (a.provider === 'openrouter' || oauth.profiles().some(p => p.profileId === a.profileId && p.canInfer))
  }

  function state() {
    return {
      accounts: [...accounts.values()].map(a => {
        const canInfer = available(a)
        return {
          provider:a.provider, profileId:a.profileId, canInfer,
          status:a.status === 'ready' && !canInfer ? 'disconnected' as const : a.status,
          models:canInfer ? a.models.map(({id,label,efforts,imageInput}) => ({id,label,...(efforts?.length?{efforts:[...efforts]}:{}),
            ...(imageInput?{imageInput:true as const}:{})})) : [],
          ...(a.error ? {error:a.error} : {}),
        }
      }),
      ...(login ? {login:{status:login.status, ...(login.error ? {error:login.error} : {})}} : {}),
    }
  }

  function dispose(account:Account) {
    account.lease.abort()
    account.stop.abort()
    delete account.key
    delete account.catalogSecret
    account.models = []
    account.status = 'disconnected'
    delete account.error
    accounts.delete(account.profileId)
  }

  function add(provider:ProviderId, profileId:string, key?:string) {
    const previous = accounts.get(profileId)
    if (previous) dispose(previous)
    const stop = new AbortController()
    async function access(id:string, signal?:AbortSignal) {
      assertActive(stop.signal)
      if (id !== profileId) throw new ProviderError('auth_invalid')
      const secret = provider === 'codex-subscription' ? await oauth.token(id,signal) : account.key
      assertActive(stop.signal)
      if (!secret) throw new ProviderError('auth_expired')
      if (account.status === 'loading') account.catalogSecret = secret
      return secret
    }
    const Client = provider === 'openrouter' ? OpenRouterProvider : CodexSubscriptionProvider
    const account:Account = {
      provider, profileId, status:'disconnected', models:[], stop, lease:new AbortController(), key,running:new Set(),
      client:new Client(access, {fetch:options.fetch, timeoutMs:options.requestTimeoutMs}),
    }
    accounts.set(profileId,account)
    return account
  }
  for (const {profileId} of oauth.profiles()) add('codex-subscription',profileId)

  // A new catalog cannot revive requests that outlived their authorization.
  function invalidate(account:Account,reason:string) {
    account.status='error'
    account.models=[]
    account.error=reason
    account.lease.abort()
    account.lease=new AbortController()
  }

  // Give each consumer a view bound to one registration and one login lifetime.
  // A retained instance cannot borrow another profile or survive sign-out.
  function provider(id:ProviderId, profileId:string):ModelProvider|undefined {
    const a = accounts.get(profileId)
    if (!a || a.provider !== id || !available(a)) return
    const account = a
    const lease=account.lease.signal
    const matches = (profile:string) => profile === profileId && !lease.aborted && available(account)
    return {
      id,sessionSignal:lease,
      isPaused:profile=>matches(profile) && !!account.client.isPaused?.(profile),
      resume:profile=>matches(profile) && !!account.client.resume?.(profile),
      async listModels(profile,signal) {
        if (signal) assertActive(signal)
        if (!matches(profile)) throw new ProviderError('auth_expired')
        return structuredClone(account.models)
      },
      async *streamTurn(turn) {
        if (!matches(turn.profileId)) {
          yield {type:'failed', error:failure({},'auth_expired')}
          return
        }
        const call={model:turn.model,effort:turn.effort,controller:new AbortController()}
        account.running.add(call)
        const signal = AbortSignal.any([account.stop.signal,lease,turn.signal,call.controller.signal])
        try {
          for await (const event of account.client.streamTurn({...turn,signal})) {
            if(event.type==='completed' && account.loading) await account.loading.catch(()=>{})
            if (signal.aborted) {
              yield {type:'failed',error:failure({},call.controller.signal.aborted?'model_unavailable':'cancelled')}
              return
            }
            if (event.type === 'failed' &&
              ['auth_invalid','auth_expired','auth_rejected','credential_store_error'].includes(event.error.code)) {
              invalidate(account,errorMessages[event.error.code])
              changed()
            }
            yield event
          }
        } finally {
          account.running.delete(call)
        }
      },
    }
  }

  function refresh(account:Account) {
    if (account.loading) return account.loading
    const {profileId,stop,lease} = account
    account.status = 'loading'
    account.models = []
    delete account.error
    const loading = (async () => {
      try {
        if (account.key) {
          const signal = AbortSignal.any([stop.signal,lease.signal,AbortSignal.timeout(options.requestTimeoutMs ?? 15000)])
          await verifyKey(options.fetch ?? fetch,account.key,signal)
          assertActive(signal)
        }
        const models = await account.client.listModels(profileId,AbortSignal.any([stop.signal,lease.signal]))
        assertActive(stop.signal)
        assertActive(lease.signal)
        if (!models.length) throw new ProviderError('model_unavailable')
        // Even a successful response can echo a credential inside a label.
        const secret = account.catalogSecret
        if (!secret || models.some(({id,label}) => [id,label].some(value =>
          value.includes(secret) || /https?:\/\/|sk-or-|\S+@\S+\.\S+/iu.test(value)))) {
          throw new ProviderError('protocol_error')
        }
        for(const call of account.running) {
          const model=models.find(m=>m.id===call.model)
          if(!model || call.effort && call.effort!=='default' && !model.efforts?.includes(call.effort)) {
            call.controller.abort()
          }
        }
        account.models = models
        account.status = 'ready'
      } catch (e) {
        if (stop.signal.aborted) throw new WorkbenchError(409,'该连接已关闭。')
        if(!lease.signal.aborted) invalidate(account,message(e))
        throw new WorkbenchError(400,account.error??message(e))
      } finally {
        delete account.catalogSecret
        delete account.loading
        if (!stop.signal.aborted) changed()
      }
    })()
    account.loading = loading
    changed()
    return loading
  }

  async function begin(profileId?:string) {
    const prior = profileId ? accounts.get(profileId) : undefined
    if (profileId !== undefined && prior?.provider !== 'codex-subscription') throw new WorkbenchError(400,'请选择已登记的 ChatGPT 账号。')
    if (login?.status === 'pending' || prior?.loading || (profileId && leaving.has(profileId))) {
      throw new WorkbenchError(409,'请等待当前账号操作结束。')
    }
    const attempt:Login = {status:'pending',profileId,stop:new AbortController()}
    login = attempt
    changed()
    function failed(e:unknown) {
      if (attempt !== login) return
      delete attempt.link
      attempt.status = 'error'
      attempt.error = message(e)
      changed()
    }
    try {
      const {url,done} = await oauth.begin(profileId,attempt.stop.signal)
      assertActive(attempt.stop.signal)
      const path = '/api/lead/login/' + randomUUID()
      attempt.link = {path,url}
      void done.then(result => {
        if (attempt !== login || closed) return
        login = undefined
        delete attempt.link
        const account = add('codex-subscription',result.profileId)
        if (result.canInfer) void refresh(account).catch(() => {}) // The account carries the redacted error.
        else {
          account.status = 'error'
          account.error = errorMessages.auth_rejected
          changed()
        }
      },failed)
      return {path}
    } catch (e) {
      failed(e)
      throw new WorkbenchError(400,message(e))
    }
  }

  function takeLoginPath(path:string) {
    if (!login?.link || login.link.path !== path || closed) return
    const {url} = login.link
    delete login.link
    return url
  }

  async function execute(input:unknown):Promise<unknown> {
    if (closed) throw new WorkbenchError(409,'该连接已关闭。')
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new WorkbenchError(400,'账号操作无效。')
    const {type,provider,profileId,key} = input as Record<string,unknown>
    const only = (...fields:string[]) => Object.keys(input).every(k => k === 'type' || fields.includes(k))
    if (type === 'begin' && only('profileId') && (profileId === undefined || typeof profileId === 'string')) {
      return begin(profileId)
    }
    if (type === 'connectOpenRouter' && only('key')) {
      if (typeof key !== 'string' || !/^sk-or-[\w.-]{8,256}$/u.test(key)) {
        throw new WorkbenchError(400,'请输入有效的 OpenRouter 密钥。')
      }
      const existing = [...accounts.values()].find(a => a.key === key)
      const account = existing ?? add('openrouter',routerProfile(home,key),key)
      try {
        if (account.status !== 'ready') await refresh(account)
        return {profileId:account.profileId}
      } catch (e) {
        if (!existing && accounts.get(account.profileId) === account) {
          dispose(account)
          changed()
        }
        throw e
      }
    }
    if ((type !== 'logout' && type !== 'refresh') || !only('profileId','provider') || typeof profileId !== 'string') {
      throw new WorkbenchError(400,'账号操作无效。')
    }
    const account = accounts.get(profileId)
    if (!account || account.provider !== provider) throw new WorkbenchError(400,'账号和服务不匹配。')
    if (leaving.has(profileId)) throw new WorkbenchError(409,'正在退出该账号。')
    if (type === 'refresh') {
      if (login?.status === 'pending' && login.profileId === profileId) throw new WorkbenchError(409,'正在重新授权。')
      await refresh(account)
      return {profileId}
    }
    if (login?.profileId === profileId) {
      login.stop.abort()
      login = undefined
    }
    dispose(account)
    if (account.provider === 'openrouter') {
      changed()
      return {revoked:false}
    }
    leaving.add(profileId)
    add('codex-subscription',profileId)
    changed()
    try { return await oauth.logout(profileId) }
    catch (e) { throw new WorkbenchError(400,message(e)) }
    finally { leaving.delete(profileId); changed() }
  }

  function close() {
    closed = true
    login?.stop.abort()
    login = undefined
    for (const account of accounts.values()) dispose(account)
    oauth.close()
  }
  return {execute,state,takeLoginPath,provider,close}
}
