import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash, generateKeyPairSync, sign} from 'node:crypto'
import {lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as flush} from 'node:timers/promises'
import {createThreadsOAuth} from '../packages/adapters/src/threads-oauth.ts'

const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const tokenUrl = issuer + '/api/accounts/oauth/token'
const revoke = issuer + '/api/accounts/oauth/revoke'
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
const client = 'oaiapp_fixture'
const {privateKey, publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048})
const jwk = {...publicKey.export({format:'jwk'}), kid:'sample', alg:'RS256', use:'sig'}
const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url')
function jwt(claims, header = {}) {
  const body = encode({kid:'sample', alg:'RS256', ...header}) + '.' + encode(claims)
  return body + '.' + sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')
}
const invalid = {code:'auth_invalid'}
const expired = {code:'auth_expired'}
const cancelled = {code:'cancelled'}
const json = (value, status = 200) => Response.json(value, {status})

// The only real requests are GETs to the transient local callback. Every
// provider response is generated here, including JWKS and signed ID tokens.
async function fixture(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'threads-oauth-test-'))
  t.after(() => rm(home, {recursive:true, force:true}))
  const f = {
    home, now: 1800000000000, calls: [], keyset: [jwk], callback: {}, claims: {}, header: {},
    grant: {}, revoked: revoke, refresh: () => json({token_type:'Bearer', access_token:'next-access',
      refresh_token:'next-refresh', expires_in:3600}),
  }
  const fake = async (url, init) => {
    const params = Object.fromEntries(init.body ?? [])
    f.calls.push({url, init, params})
    if (url === issuer + '/.well-known/jwks.json') return json({keys:f.keyset})
    if (url === issuer + '/.well-known/openid-configuration') return json({issuer, revocation_endpoint:f.revoked})
    if (url === revoke) return f.onRevoke ? f.onRevoke() : new Response(null)
    assert.equal(url, tokenUrl)
    if (params.grant_type === 'refresh_token') return f.refresh(init)
    const time = f.now / 1000
    const claims = {iss:issuer, sub:'synthetic-subject', nonce:f.params.nonce, aud:params.client_id,
      iat:time, exp:time + 3600, ...f.claims}
    let id = jwt(claims, f.header)
    if (f.tamper) id = id.replace(/\.([^.]+)$/, (_, s) => '.' + (s[0] === 'a' ? 'b' : 'a') + s.slice(1))
    const response=json({token_type:'Bearer', access_token:'private-access', refresh_token:'private-refresh',
      expires_in:3600, scope, id_token:id, ...f.grant})
    if(f.date) response.headers.set('Date',f.date)
    if(f.age) response.headers.set('Age',f.age)
    return response
  }
  f.open = () => {
    const auth = createThreadsOAuth(home, {fetch:fake, now:() => f.now, ...options})
    t.after(() => auth.close())
    return auth
  }
  f.auth = f.open()
  f.begin = async (id, signal) => {
    const attempt = await f.auth.begin(id, signal)
    const url = new URL(attempt.url)
    assert.equal(url.origin + url.pathname, issuer + '/api/accounts/authorize')
    const p = f.params = Object.fromEntries(url.searchParams)
    assert.match(p.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
    assert.equal(p.scope, scope)
    assert.equal(p.resource, resource)
    assert.equal(p.response_type, 'code')
    assert.equal(p.code_challenge_method, 'S256')
    const callback = async () => {
      const query = new URLSearchParams({state:p.state, code:'synthetic-code',
        ...id ? {} : {client_id:client}, ...f.callback})
      const res = await fetch(p.redirect_uri + '?' + query, {redirect:'error'})
      assert.equal(res.status, 200)
      assert.doesNotMatch(await res.text(), /private|synthetic|oaiapp/)
    }
    return {...attempt, callback}
  }
  f.login = async id => {
    const attempt = await f.begin(id)
    await attempt.callback()
    return attempt.done
  }
  f.advance = () => { f.now += 3595000 }
  return f
}

test('fresh PKCE, exact loopback, private stable registration and explicit reauthorization', async t => {
  const f = await fixture(t)
  assert.deepEqual(f.auth.profiles(), [])
  assert.deepEqual(f.calls, [])
  const profile = await f.login()
  const first = f.params
  assert.equal(first.client_id, 'dynamic_agent_client')
  assert.equal(first.agent_name_hint, 'Threads')
  assert.match(first.ext_agent_host_id, /^urn:uuid:[\da-f-]{36}$/)
  assert.match(profile.profileId, /^[\da-f-]{36}$/)
  assert.deepEqual(f.auth.profiles(), [{...profile, connected:true}])
  const call = f.calls[0]
  assert.equal(call.url, tokenUrl)
  assert.equal(call.init.method, 'POST')
  assert.equal(first.code_challenge, createHash('sha256').update(call.params.code_verifier).digest('base64url'))
  assert.deepEqual(call.params, {grant_type:'authorization_code', client_id:client, code:'synthetic-code',
    code_verifier:call.params.code_verifier, redirect_uri:first.redirect_uri, resource})
  assert.equal(await f.auth.token(profile.profileId), 'private-access')
  assert.ok(f.calls.every(c => c.init.redirect === 'error' && c.init.credentials === 'omit'))
  assert.equal(f.calls.length, 2)
  f.auth.close()
  f.auth = f.open()
  assert.deepEqual(f.auth.profiles(), [{profileId:profile.profileId, connected:false, canInfer:false}])
  await assert.rejects(f.auth.token(profile.profileId), expired)
  const dir = join(f.home, 'threads-oauth')
  for (const file of await readdir(dir)) {
    const path = join(dir, file)
    const text = await readFile(path, 'utf8')
    assert.doesNotMatch(text, /synthetic-subject|private-|synthetic-code|nonce|access_token|refresh_token|id_token/)
    if (process.getuid) assert.equal((await lstat(path)).mode & 0o077, 0)
  }
  assert.deepEqual(await f.login(profile.profileId), profile)
  assert.equal(f.params.ext_agent_host_id, first.ext_agent_host_id)
  assert.equal(f.params.client_id, client)
  assert.equal(f.params.agent_name_hint, undefined)
  for (const item of ['nonce','state','code_challenge']) assert.notEqual(f.params[item], first[item])
})

test('foreign callbacks, denial and invalid state do not exchange a code', async t => {
  const f = await fixture(t)
  const attempt = await f.begin()
  await assert.rejects(f.begin(), {code:'auth_busy'})
  const invalidPath = new URL('/callback', f.params.redirect_uri)
  assert.equal((await fetch(invalidPath)).status, 400)
  f.callback = {state:'wrong'}
  await attempt.callback()
  await assert.rejects(attempt.done, invalid)
  f.callback = {error:'access_denied', error_description:'private-detail'}
  await assert.rejects(f.login(), {code:'auth_denied',message:'auth_denied'})
  f.callback = {client_id:'dynamic_agent_client'}
  await assert.rejects(f.login(), invalid)
  f.callback = {client_id:''}
  await assert.rejects(f.login(), invalid)
  assert.equal(f.calls.length, 0)
  assert.deepEqual(f.auth.profiles(), [])
})

test('only the current HTTPS grant can account for a small local clock lag at sign-in and refresh',async t=>{
  const f=await fixture(t)
  const now=f.now/1000
  f.claims={iat:now+139,nbf:now+139}
  await assert.rejects(f.login(),{...invalid,stage:'time'})
  f.date=new Date(f.now+139000).toUTCString()
  f.age='10'
  await assert.rejects(f.login(),{...invalid,stage:'time'})
  f.age='0'
  f.tamper=true
  await assert.rejects(f.login(),{...invalid,stage:'signature'})
  f.tamper=false
  const {profileId}=await f.login()
  assert.equal(await f.auth.token(profileId),'private-access')
  const nonce=f.params.nonce
  f.advance()
  const at=f.now/1000+139
  f.refresh=()=>Response.json({token_type:'Bearer',access_token:'renewed',expires_in:3600,
    id_token:jwt({iss:issuer,sub:'synthetic-subject',nonce,aud:client,iat:at,nbf:at,exp:at+200})},
    {headers:{Date:new Date(f.now+139000).toUTCString()}})
  assert.equal(await f.auth.token(profileId),'renewed')
  f.date=undefined
  f.claims={iat:at,nbf:at}
  await assert.rejects(f.login(profileId),{...invalid,stage:'time'})
})

test('grant time never extends expired identity or accepts arbitrary clock discrepancies',async t=>{
  const f=await fixture(t)
  const now=f.now/1000
  for(const [skew,claims] of [
    [-90000,{iat:now-150,exp:now-20}],
    [139000,{iat:now,exp:now+100}],
    [139000,{iat:now+139,nbf:now+180}],
    [181000,{iat:now+181}],
  ]) {
    f.date=new Date(f.now+skew).toUTCString()
    f.claims=claims
    await assert.rejects(f.login(),{...invalid,stage:'time'})
  }
  assert.deepEqual(f.auth.profiles(),[])
})

test('OIDC checks signature, key, signing algorithm, issuer, audiences, subject, nonce and dates', async t => {
  const f = await fixture(t)
  for (const claims of [{iss:issuer + '/'}, {sub:''}, {aud:'other'}, {aud:[client,'other']},
    {azp:'other'}, {nonce:'wrong'}, {exp:1}, {iat:9999999999}, {nbf:9999999999}]) {
    f.claims = claims
    await assert.rejects(f.login(), invalid)
  }
  f.claims = {}
  f.header = {alg:'none'}
  await assert.rejects(f.login(), invalid)
  f.header = {}
  f.keyset = [jwk, jwk]
  await assert.rejects(f.login(), invalid)
  f.keyset = [jwk]
  f.tamper = true
  await assert.rejects(f.login(), invalid)
  assert.deepEqual(f.auth.profiles(), [])
  assert.equal(f.calls.length, 24)
})

test('binding mismatch cannot replace a session, each client has an independent local profile', async t => {
  const f = await fixture(t)
  const {profileId} = await f.login()
  f.callback = {client_id:'other'}
  await assert.rejects(f.login(profileId), invalid)
  assert.equal(f.calls.length, 2)
  f.callback = {}
  f.grant = {access_token:'different'}
  f.claims = {sub:'another'}
  await assert.rejects(f.login(profileId), invalid)
  assert.equal(await f.auth.token(profileId), 'private-access')
  f.callback = {client_id:'oaiapp_other', scope}
  f.grant = {scope:'openid email profile'}
  const second = await f.login()
  assert.notEqual(second.profileId, profileId)
  assert.equal(second.canInfer, false)
  await assert.rejects(f.auth.token(second.profileId), {code:'auth_rejected'})
  assert.equal(f.auth.profiles().length, 2)
})

test('one refresh per session, atomic rotation before visibility, isolated caller cancellation', async t => {
  const gate = Promise.withResolvers()
  const writing = Promise.withResolvers()
  const records = new Map()
  const store = {
    get:async id => records.get(id), delete:async id => records.delete(id),
    async putAtomic(id, value) {
      if (value.generation === 2) { writing.resolve(); await gate.promise }
      records.set(id, value)
    },
  }
  const f = await fixture(t, {store})
  const {profileId} = await f.login()
  f.advance()
  const cancel = new AbortController()
  const first = f.auth.token(profileId, cancel.signal)
  const others = Array.from({length:8}, () => f.auth.token(profileId))
  await writing.promise
  cancel.abort(Error('private-details'))
  await assert.rejects(first, cancelled)
  assert.equal(records.get(profileId).refreshToken, 'private-refresh')
  assert.equal(f.calls.length, 3)
  assert.deepEqual(f.calls.at(-1).params, {grant_type:'refresh_token', client_id:client, refresh_token:'private-refresh', resource})
  gate.resolve()
  assert.deepEqual(await Promise.all(others), Array(8).fill('next-access'))
  assert.equal(records.get(profileId).refreshToken, 'next-refresh')
  f.advance()
  f.refresh = () => json({token_type:'Bearer', access_token:'third', scope:'openid', expires_in:3600})
  await assert.rejects(f.auth.token(profileId), {code:'auth_rejected'})
  assert.equal(f.auth.profiles()[0].canInfer, false)
  assert.equal(f.calls.at(-1).params.refresh_token, 'next-refresh')
})

test('refresh keeps the old record on transient failure, clears only a confirmed invalid grant', async t => {
  const f = await fixture(t)
  const {profileId} = await f.login()
  f.advance()
  f.refresh = () => { throw Error('private-token-leak') }
  await assert.rejects(f.auth.token(profileId), {code:'upstream_unavailable', message:'upstream_unavailable'})
  assert.equal(f.auth.profiles()[0].connected, true)
  f.refresh = () => json({error:'invalid_grant',error_description:'private'}, 400)
  await assert.rejects(f.auth.token(profileId), expired)
  assert.equal(f.auth.profiles()[0].connected, false)
  await assert.rejects(f.auth.token(profileId), expired)
  assert.equal(f.calls.length, 4)
})

test('failed atomic rotation quarantines the session without overwriting the old value', async t => {
  let saved
  const store = {get:async () => saved, delete:async () => {},
    putAtomic:async (_, value) => {
      if (saved) throw Error('private-token-leak')
      saved = value
    }}
  const f = await fixture(t, {store})
  const {profileId} = await f.login()
  f.advance()
  for (let i=0;i<2;i++) await assert.rejects(f.auth.token(profileId), {code:'credential_store_error'})
  assert.equal(saved.refreshToken, 'private-refresh')
  assert.equal(f.calls.length, 3)
  assert.equal(f.auth.profiles()[0].connected, false)
})

test('logout revokes only at the pinned discovered endpoint and discards late refresh', async t => {
  const f = await fixture(t)
  const {profileId} = await f.login()
  f.advance()
  const late = Promise.withResolvers(), started = Promise.withResolvers()
  f.refresh = init => { started.resolve(init); return late.promise }
  const pending = f.auth.token(profileId)
  const init = await started.promise
  const leaving = f.auth.logout(profileId)
  await assert.rejects(pending, cancelled)
  assert.equal(init.signal.aborted, true)
  assert.deepEqual(await leaving, {revoked:true})
  assert.equal(f.calls.at(-1).url, revoke)
  assert.deepEqual(f.calls.at(-1).params, {token:'private-refresh', token_type_hint:'refresh_token', client_id:client})
  late.resolve(json({access_token:'late', token_type:'Bearer', expires_in:3600}))
  await flush()
  await assert.rejects(f.auth.token(profileId), expired)
  await f.login(profileId)
  f.revoked = 'https://example.invalid/steal'
  assert.deepEqual(await f.auth.logout(profileId), {revoked:false})
  assert.ok(f.calls.every(c => c.url.startsWith(issuer + '/')))
  await assert.rejects(f.auth.token(profileId), expired)
})

test('cancellation, timeout and shutdown release the temporary listener without contacting a provider', async t => {
  const f = await fixture(t, {timeoutMs:100})
  const early = new AbortController()
  const opening = f.auth.begin(undefined, early.signal)
  early.abort()
  await assert.rejects(opening, cancelled)
  const cancel = new AbortController()
  const first = await f.begin(undefined, cancel.signal)
  cancel.abort()
  await assert.rejects(first.done, cancelled)
  await assert.rejects(fetch(f.params.redirect_uri))
  const second = await f.begin()
  await assert.rejects(second.done, {code:'timeout'})
  const last = await f.begin()
  f.auth.close()
  await assert.rejects(last.done, cancelled)
  assert.equal(f.calls.length, 0)
})

test('a pre-existing metadata directory symlink is never followed or replaced', {skip:process.platform==='win32'}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'threads-oauth-private-'))
  t.after(() => rm(home, {recursive:true, force:true}))
  const path = join(home, 'sample')
  await writeFile(path, 'untouched')
  await symlink(path, join(home, 'threads-oauth'))
  assert.throws(() => createThreadsOAuth(home), {code:'credential_store_error'})
  assert.equal(await readFile(path,'utf8'), 'untouched')
})

test('a refresh ID token must still identify the original subject and nonce', async t => {
  const f = await fixture(t)
  const {profileId} = await f.login()
  f.advance()
  const iat = f.now / 1000
  const claims = {iss:issuer, aud:client, sub:'synthetic-subject', iat, exp:iat+3600}
  const refresh = overrides => json({
    token_type:'Bearer', access_token:'new', expires_in:3600, id_token:jwt({...claims,...overrides}),
  })
  f.refresh = () => refresh({sub:'changed'})
  await assert.rejects(f.auth.token(profileId), invalid)
  f.refresh = () => refresh({nonce:'changed'})
  await assert.rejects(f.auth.token(profileId), invalid)
  f.refresh = () => refresh({})
  assert.equal(await f.auth.token(profileId), 'new')
})

test('failed remote revocation is reported after bounded retry but the local session is cleared', async t => {
  const f = await fixture(t)
  const {profileId} = await f.login()
  f.onRevoke = () => new Response('private response', {status:503})
  assert.deepEqual(await f.auth.logout(profileId), {revoked:false})
  assert.equal(f.calls.filter(c => c.url === revoke).length, 2)
  await assert.rejects(f.auth.token(profileId), expired)
})
