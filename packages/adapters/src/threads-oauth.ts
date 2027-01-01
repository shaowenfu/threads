import {randomBytes, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {isAbsolute, join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

import {
  asObject, authorize, check, digest, discovery, issuer, jwks, OAuthFailure, opaque,
  resource, revocation, tokenEndpoint, verifyIdentity, type LoginStage,
} from './threads-oidc.ts'

const dynamic = 'dynamic_agent_client'
const direct = 'chatgpt.tokens.use.direct'
const requested = 'openid profile email offline_access resource.invoke ' + direct
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/
const expired = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused'])

type Registration = {profileId: string; clientId: string; subjectHash: string}
export type ThreadsCredential = Registration & {
  hostId: string; nonceHash: string; accessToken: string; refreshToken?: string
  expiresAt: number; scopes: string[]; generation: number
}

// The caller must own this store exclusively. No shared refresh tokens across writers.
export interface ThreadsCredentialStore {
  get(profileId: string): Promise<ThreadsCredential | undefined>
  putAtomic(profileId: string, value: ThreadsCredential): Promise<void>
  delete(profileId: string): Promise<void>
}
export type ThreadsOAuthOptions = {
  fetch?: typeof fetch; now?: () => number; timeoutMs?: number; requestTimeoutMs?: number
  store?: ThreadsCredentialStore
}

function issued(value: unknown): value is string {
  return opaque(value) && value !== dynamic && /^[\w.-]{1,256}$/.test(value)
}

// Immutable registration files contain no tokens. Publish new records without
// ever replacing another file, including on concurrent first use of this home.
function registrations(home: string) {
  try {
    check(isAbsolute(home))
    mkdirSync(home, {recursive: true, mode: 0o700})
    check(lstatSync(home).isDirectory())
    const dir = join(home, 'threads-oauth')
    mkdirSync(dir, {recursive: true, mode: 0o700})
    const owned = (file: string, folder = false) => {
      const info = lstatSync(file)
      check(folder ? info.isDirectory() : info.isFile() && info.nlink === 1 && info.size < 4096)
      if (process.getuid) check(info.uid === process.getuid() && !(info.mode & 0o077))
    }
    owned(dir, true)
    function add(name: string, value: unknown) {
      const tmp = join(dir, randomUUID() + '.tmp')
      writeFileSync(tmp, JSON.stringify(value), {flag: 'wx', mode: 0o600})
      try { linkSync(tmp, join(dir, name)) } finally { unlinkSync(tmp) }
    }
    function read(name: string) {
      const path = join(dir, name)
      owned(path)
      return JSON.parse(readFileSync(path, 'utf8')) as unknown
    }
    if (!readdirSync(dir).includes('host.json')) add('host.json', 'urn:uuid:' + randomUUID())
    const hostId = read('host.json')
    check(typeof hostId === 'string' && hostId.startsWith('urn:uuid:') && uuid.test(hostId.slice(9)))
    const records = new Map<string, Registration>()
    for (const file of readdirSync(dir)) {
      if (!/^[\w-]{43}\.json$/.test(file)) continue
      const {profileId, clientId, subjectHash} = asObject(read(file))
      check(typeof profileId === 'string' && uuid.test(profileId) && !records.has(profileId))
      check(issued(clientId) && file === digest(clientId) + '.json')
      check(typeof subjectHash === 'string' && /^[\w-]{43}$/.test(subjectHash))
      records.set(profileId, {profileId, clientId, subjectHash})
    }
    return {hostId, records, register(r: Registration) {
      try { add(digest(r.clientId) + '.json', r) }
      catch { throw new OAuthFailure('credential_store_error') }
      records.set(r.profileId, r)
    }}
  } catch {
    throw new OAuthFailure('credential_store_error')
  }
}

function active(signal: AbortSignal) {
  if (signal.aborted) throw new OAuthFailure(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled')
}

function wait<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => { try { active(signal) } catch (e) { reject(e) } }
    signal.addEventListener('abort', cancel, {once: true})
    if (signal.aborted) cancel()
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

function transport(options: ThreadsOAuthOptions) {
  const request = options.fetch ?? fetch
  const now = options.now ?? Date.now
  // Only use a fresh Date on the pinned HTTPS token response. Local machine
  // clocks can lag the issuer. Never roll the clock back, prolong expiry,
  // derive time from token claims, or retain an adjustment across requests.
  function issuerOffset(headers: Headers) {
    const raw = headers.get('date')
    if (!raw || (headers.get('age') ?? '0') !== '0') return 0
    const time = Date.parse(raw)
    if (!Number.isFinite(time) || new Date(time).toUTCString() !== raw) return 0
    const offset = time - now()
    if (offset > 180000) throw new OAuthFailure('auth_invalid', 'time')
    return Math.max(offset, 0)
  }
  async function send(url: string, form: URLSearchParams | undefined, outer: AbortSignal) {
    active(outer)
    const signal = AbortSignal.any([outer, AbortSignal.timeout(options.requestTimeoutMs ?? 15000)])
    try {
      const res = await wait(request(url, {
        method: form ? 'POST' : 'GET', body: form, redirect: 'error', credentials: 'omit',
        headers: {accept: 'application/json'}, cache:'no-store', signal,
      }), signal)
      check(!res.redirected && (!res.url || res.url === url))
      if (res.status >= 500 || res.status === 429) throw new OAuthFailure('upstream_unavailable')
      check(res.status === 200 || res.status === 400 || res.status === 401, 'auth_rejected')
      const body = await wait(res.text(), signal)
      if (url === revocation) {
        check(res.status === 200 && body === '')
        return {data: {} as Record<string,unknown>, offset:0}
      }
      let data
      try { data = asObject(JSON.parse(body)) } catch { throw new OAuthFailure('auth_invalid') }
      if (res.status !== 200 || data.error !== undefined) {
        const reason = typeof data.error === 'string' ? data.error : (data.error as {code?: string})?.code
        if (form?.get('grant_type') === 'refresh_token' && expired.has(reason ?? '')) {
          throw new OAuthFailure('auth_expired')
        }
        throw new OAuthFailure('auth_rejected')
      }
      return {data, offset:url===tokenEndpoint ? issuerOffset(res.headers) : 0}
    } catch (e) {
      active(signal)
      throw e instanceof OAuthFailure ? e : new OAuthFailure('upstream_unavailable')
    }
  }
  async function revoke(record: ThreadsCredential, signal: AbortSignal) {
    if (!record.refreshToken) return false
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (attempt) await sleep(250, undefined, {signal})
        const {data:metadata} = await send(discovery, undefined, signal)
        check(metadata.issuer === issuer && metadata.revocation_endpoint === revocation)
        await send(revocation, new URLSearchParams({
          token: record.refreshToken, token_type_hint: 'refresh_token', client_id: record.clientId,
        }), signal)
        return true
      } catch (e) {
        if (!(e instanceof OAuthFailure) || e.code !== 'upstream_unavailable') break
      }
    }
    return false
  }
  return {send, revoke}
}

async function listen(signal: AbortSignal) {
  const callback = Promise.withResolvers<URLSearchParams>()
  const path = '/auth/callback'
  let host = '', consumed = false
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'none'")
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Connection', 'close')
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    if (consumed || req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith(path + '?')) {
      res.writeHead(400).end()
      return
    }
    consumed = true
    res.end('请返回 Threads 查看本次登录结果。')
    callback.resolve(new URLSearchParams(req.url.slice(path.length + 1)))
    server.close()
  })
  function close() {
    server.close()
    server.closeAllConnections()
  }
  try {
    server.listen(0, '127.0.0.1')
    // Wait for the bind to finish even on immediate cancellation, so close()
    // cannot race a pending listen and leave a listener behind.
    await once(server, 'listening')
    active(signal)
    const address = server.address()
    check(address && typeof address === 'object')
    host = '127.0.0.1:' + address.port
    server.on('error', () => callback.reject(new OAuthFailure('auth_invalid')))
    return {redirect: 'http://' + host + path, response: wait(callback.promise, signal), close}
  } catch {
    close()
    active(signal)
    throw new OAuthFailure('auth_invalid')
  }
}

export function createThreadsOAuth(home: string, options: ThreadsOAuthOptions = {}) {
  const {hostId, records, register} = registrations(home)
  const {send, revoke} = transport(options)
  const now = options.now ?? Date.now
  const lifetime = new AbortController()
  const sessions = new Map<string, ThreadsCredential>()
  const uncertain = new Set<string>()
  const signingOut = new Set<string>()
  const flights = new Map<string, {promise: Promise<string>; stop: AbortController; users: number}>()
  type Login = {profileId?: string; stop: AbortController; done?: Promise<unknown>}
  let login: Login | undefined

  function profiles() {
    return [...records.keys()].map(profileId => {
      const record = sessions.get(profileId)
      const connected = !!record && !signingOut.has(profileId) &&
        (record.expiresAt > now() || !!record.refreshToken)
      return {profileId, connected, canInfer: connected && !!record?.scopes.includes(direct)}
    })
  }

  async function stored(profileId: string) {
    const registration = records.get(profileId)
    check(registration, 'auth_expired')
    try {
      const r = sessions.get(profileId) ?? await options.store?.get(profileId)
      if (!r) return
      check(r.profileId === profileId && r.hostId === hostId && r.clientId === registration.clientId &&
        r.subjectHash === registration.subjectHash && opaque(r.nonceHash) && opaque(r.accessToken))
      check(r.refreshToken === undefined || opaque(r.refreshToken))
      check(Array.isArray(r.scopes) && r.scopes.every(opaque) && Number.isSafeInteger(r.expiresAt))
      check(Number.isSafeInteger(r.generation) && r.generation > 0)
      return r
    } catch { throw new OAuthFailure('credential_store_error') }
  }

  async function clear(id: string) {
    sessions.delete(id)
    try { await options.store?.delete(id) }
    catch {
      uncertain.add(id)
      throw new OAuthFailure('credential_store_error')
    }
  }

  async function commit(value: ThreadsCredential, signal: AbortSignal) {
    active(signal)
    const id = value.profileId
    try { await options.store?.putAtomic(id, structuredClone(value)) }
    catch {
      sessions.delete(id)
      uncertain.add(id)
      throw new OAuthFailure('credential_store_error')
    }
    if (signal.aborted) {
      await clear(id)
      active(signal)
    }
    uncertain.delete(id)
    sessions.set(id, value)
  }

  // A refresh may omit scope and refresh_token. Never borrow either field
  // from another grant (including a fresh sign-in for the same registration).
  function credentials(data: Record<string, unknown>, r: Registration, nonceHash: string, previous?: ThreadsCredential) {
    const {access_token, refresh_token, expires_in, scope, token_type} = data
    check(opaque(access_token) && typeof token_type === 'string' && token_type.toLowerCase() === 'bearer')
    check(refresh_token === undefined || opaque(refresh_token))
    check(typeof expires_in === 'number' && Number.isSafeInteger(expires_in) && expires_in > 0)
    const expiresAt = now() + expires_in * 1000
    check(Number.isSafeInteger(expiresAt))
    check(scope === undefined || typeof scope === 'string')
    const scopes = scope === undefined ? previous?.scopes ?? [] : scope.split(' ').filter(Boolean)
    check(scopes.every(opaque))
    return {
      ...r, hostId, nonceHash, scopes, accessToken: access_token, expiresAt,
      refreshToken: refresh_token ?? previous?.refreshToken, generation: (previous?.generation ?? 0) + 1,
    }
  }

  async function begin(profileId?: string, signal?: AbortSignal) {
    const prior = profileId === undefined ? undefined : records.get(profileId)
    check(profileId === undefined || prior)
    check(!login && !(profileId && (flights.has(profileId) || signingOut.has(profileId))), 'auth_busy')
    const current: Login = {profileId, stop: new AbortController()}
    const combined = AbortSignal.any([lifetime.signal, current.stop.signal,
      AbortSignal.timeout(options.timeoutMs ?? 300000), ...(signal ? [signal] : [])])
    active(combined)
    login = current
    let listener
    try { listener = await listen(combined) }
    catch (e) { login = undefined; throw e }
    const {redirect, response, close} = listener
    const random = () => randomBytes(32).toString('base64url')
    const state = random(), nonce = random(), verifier = random()
    const params = new URLSearchParams({
      client_id: prior?.clientId ?? dynamic, ext_agent_host_id: hostId, response_type: 'code',
      redirect_uri: redirect, scope: requested, resource, state, nonce,
      code_challenge_method: 'S256', code_challenge: digest(verifier),
    })
    if (!prior) params.set('agent_name_hint', 'Threads')
    const done = (async () => {
      let stage: LoginStage = 'callback'
      try {
        const result = await response
        active(combined)
        for (const key of ['state', 'code', 'client_id', 'error', 'iss']) check(result.getAll(key).length <= 1)
        stage = 'state'
        check(result.get('state') === state)
        stage = 'issuer'
        check(!result.has('iss') || result.get('iss') === issuer)
        stage = 'callback'
        if (result.has('error')) throw new OAuthFailure(result.get('error') === 'access_denied' ? 'auth_denied' : 'auth_invalid')
        const code = result.get('code')
        check(opaque(code))
        stage = 'client'
        const clientId = result.get('client_id') ?? prior?.clientId
        check(issued(clientId))
        check(prior ? prior.clientId === clientId : ![...records.values()].some(r => r.clientId === clientId))
        stage = 'exchange'
        const {data,offset} = await send(tokenEndpoint, new URLSearchParams({
          grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect, resource,
        }), combined)
        check(opaque(data.id_token))
        stage = 'keys'
        const {data:keys} = await send(jwks, undefined, combined)
        const nonceHash = digest(nonce)
        const subjectHash = verifyIdentity(data.id_token, keys, clientId, nonceHash, now()+offset, false)
        stage = 'identity'
        check(!prior || prior.subjectHash === subjectHash)
        const r = prior ?? {profileId: randomUUID(), clientId, subjectHash}
        stage = 'grant'
        const record = credentials(data, r, nonceHash)
        active(combined)
        if (!prior) register(r)
        await commit(record, combined)
        active(combined)
        return {profileId: r.profileId, canInfer: record.scopes.includes(direct)}
      } catch (e) {
        active(combined)
        throw e instanceof OAuthFailure && (e.code!=='auth_invalid' || e.stage) ? e : new OAuthFailure('auth_invalid',stage)
      } finally {
        login = undefined
        close()
      }
    })()
    current.done = done
    // The UI can disconnect before observing completion.
    void done.catch(() => {})
    return {url: authorize + '?' + params, done}
  }

  async function obtain(profileId: string, signal: AbortSignal) {
    check(!uncertain.has(profileId), 'credential_store_error')
    const record = await stored(profileId)
    active(signal)
    check(record, 'auth_expired')
    sessions.set(profileId, record)
    check(record.scopes.includes(direct), 'auth_rejected')
    if (record.expiresAt > now() + 60000) return record.accessToken
    if (!record.refreshToken) {
      check(record.expiresAt > now(), 'auth_expired')
      return record.accessToken
    }
    let response
    try {
      response = await send(tokenEndpoint, new URLSearchParams({
        grant_type: 'refresh_token', client_id: record.clientId, refresh_token: record.refreshToken, resource,
      }), signal)
    } catch (e) {
      if (e instanceof OAuthFailure && e.code === 'auth_expired' && !signal.aborted) await clear(profileId)
      throw e
    }
    const {data,offset} = response
    if (data.id_token !== undefined) {
      const {data:keys} = await send(jwks, undefined, signal)
      check(verifyIdentity(data.id_token, keys, record.clientId, record.nonceHash, now()+offset, true) === record.subjectHash)
    }
    active(signal)
    check(sessions.get(profileId)?.generation === record.generation, 'auth_expired')
    const next = credentials(data, records.get(profileId)!, record.nonceHash, record)
    await commit(next, signal)
    check(next.scopes.includes(direct), 'auth_rejected')
    return next.accessToken
  }

  async function token(profileId: string, signal?: AbortSignal) {
    active(lifetime.signal)
    if (signal) active(signal)
    check(records.has(profileId) && !signingOut.has(profileId), 'auth_expired')
    check(login?.profileId !== profileId, 'auth_busy')
    let flight = flights.get(profileId)
    if (!flight) {
      const stop = new AbortController()
      const combined = AbortSignal.any([stop.signal, lifetime.signal])
      const promise = obtain(profileId, combined).finally(() => flights.delete(profileId))
      flight = {promise, stop, users: 0}
      flights.set(profileId, flight)
    }
    flight.users++
    try {
      const value = await (signal ? wait(flight.promise, signal) : flight.promise)
      active(flight.stop.signal)
      active(lifetime.signal)
      if (signal) active(signal)
      check(!signingOut.has(profileId) && sessions.get(profileId)?.accessToken === value, 'auth_expired')
      return value
    } finally {
      if (--flight.users === 0 && flights.get(profileId) === flight) flight.stop.abort()
    }
  }

  async function logout(profileId: string) {
    active(lifetime.signal)
    check(records.has(profileId), 'auth_expired')
    check(!signingOut.has(profileId), 'auth_busy')
    signingOut.add(profileId)
    const flight = flights.get(profileId)
    const pending = login?.profileId === profileId ? login : undefined
    flight?.stop.abort()
    pending?.stop.abort()
    try {
      await Promise.allSettled([flight?.promise, pending?.done])
      const record = await stored(profileId)
      return {revoked: !!record && await revoke(record, lifetime.signal)}
    } finally {
      try { await clear(profileId) } finally { signingOut.delete(profileId) }
    }
  }

  function close() {
    lifetime.abort()
    sessions.clear()
  }
  return {begin, profiles, token, logout, close}
}
