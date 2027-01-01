import {test} from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync, sign} from 'node:crypto'
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as sleep} from 'node:timers/promises'
import {createModelAccounts} from '../apps/web/src/model-accounts.ts'

const codex = 'codex-subscription', router = 'openrouter'
const issuer = 'https://auth.openai.com'
const routerKey = 'https://openrouter.ai/api/v1/key'
const models = 'https://openrouter.ai/api/v1/models'
const key = 'sk-or-v1-test-only-A'
const privateData = /private-|oaiapp_|sk-or-|auth\.openai\.com|example\.invalid|Bearer |\/api\/lead\/login/
const {privateKey,publicKey} = generateKeyPairSync('rsa',{modulusLength:2048})
const jwk = {...publicKey.export({format:'jwk'}),kid:'demo',use:'sig'}
const part = data => Buffer.from(JSON.stringify(data)).toString('base64url')
function idToken(params,clientId) {
  const now = Math.floor(Date.now()/1000)
  const header = part({alg:'RS256',kid:jwk.kid})
  const payload = part({iss:issuer,sub:'private-subject',aud:clientId,nonce:params.nonce,iat:now,exp:now+300})
  const body = header + '.' + payload
  return body + '.' + sign('RSA-SHA256',Buffer.from(body),privateKey).toString('base64url')
}

async function setup(t,options = {}) {
  const home = await mkdtemp(join(tmpdir(),'threads-model-accounts-'))
  t.after(() => rm(home,{recursive:true,force:true}))
  const f = {home, calls:[], states:[], scope:'openid resource.invoke chatgpt.tokens.use.direct'}
  const fake = async (url,init) => {
    const call = {url,...init}
    f.calls.push(call)
    if (url === routerKey) return f.verify ? f.verify(call) : Response.json({data:{label:'private-label'}})
    if (url === models) return f.catalog ? f.catalog(call) : Response.json({data:[{id:'r/x',name:'Example'}]})
    if (url === issuer + '/api/accounts/oauth/token') {
      return Response.json({access_token:'private-access', token_type:'Bearer', refresh_token:'private-refresh',
        expires_in:3600, scope:f.scope, id_token:idToken(f.params,init.body.get('client_id'))})
    }
    if (url === issuer + '/.well-known/jwks.json') return Response.json({keys:[jwk]})
    if (url === issuer + '/.well-known/openid-configuration') {
      return Response.json({issuer, revocation_endpoint:issuer + '/api/accounts/oauth/revoke'})
    }
    if (url === issuer + '/api/accounts/oauth/revoke') return new Response(null)
    if (url === 'https://api.openai.com/v1/models') {
      return Response.json({models:[
        {slug:'hidden',visibility:'hide',display_name:'private-hidden'},
        {slug:'test-codex',visibility:'list',display_name:'Example Codex'},
      ]})
    }
    throw Error('unexpected provider request')
  }
  f.open = () => {
    const account = createModelAccounts(home,{fetch:fake,changed(){ f.states.push(account.state()) },...options})
    t.after(() => account.close())
    return account
  }
  f.manager = f.open()
  f.execute = input => f.manager.execute(input)
  f.connect = (secret = key) => f.execute({type:'connectOpenRouter',key:secret})
  f.action = (type,profileId,provider = router) => f.execute({type,profileId,provider})
  f.begin = async profileId => {
    const response = await f.execute({type:'begin',profileId})
    assert.deepEqual(Object.keys(response),['path'])
    assert.match(response.path,/^\/api\/lead\/login\/[\da-f-]{36}$/)
    assert.equal(f.manager.takeLoginPath(response.path+'x'),undefined)
    const url = new URL(f.manager.takeLoginPath(response.path))
    assert.equal(f.manager.takeLoginPath(response.path),undefined)
    assert.equal(url.origin,issuer)
    f.params = Object.fromEntries(url.searchParams)
    const {state,redirect_uri} = f.params
    assert.match(redirect_uri,/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
    // Only this temporary 127.0.0.1 callback uses an actual socket.
    return async (extra = {}) => {
      const query = new URLSearchParams({state,code:'private-code',client_id:'oaiapp_sample',...extra})
      const result = await fetch(redirect_uri+'?'+query,{redirect:'error'})
      assert.equal(result.status,200)
      await result.text()
      for (let i=0;i<200;i++) {
        const {accounts,login} = f.manager.state()
        if (login?.status !== 'pending' && accounts.every(a => a.status !== 'loading')) return
        await sleep(5)
      }
      assert.fail('account state did not settle')
    }
  }
  return f
}

test('startup is offline, one-time local sign-in discovers models only, logout invalidates a retained provider',async t=>{
  const f = await setup(t)
  assert.deepEqual(f.manager.state(),{accounts:[]})
  assert.equal(f.calls.length,0)
  const finish = await f.begin()
  await assert.rejects(f.begin(),{status:409})
  assert.equal(f.manager.state().login.status,'pending')
  assert.equal(f.calls.length,0)
  await finish()
  const {accounts:[account],login} = f.manager.state()
  assert.equal(login,undefined)
  assert.equal(account.status,'ready')
  assert.equal(account.canInfer,true)
  assert.deepEqual(account.models,[{id:'test-codex',label:'Example Codex'}])
  assert.deepEqual(f.calls.map(c=>c.url),[issuer+'/api/accounts/oauth/token',issuer+'/.well-known/jwks.json',
    'https://api.openai.com/v1/models'])
  const id = account.profileId
  const provider = f.manager.provider(codex,id)
  assert.ok(provider)
  await assert.rejects(provider.listModels('different'))
  assert.equal(f.manager.provider(router,id),undefined)
  assert.deepEqual(await f.action('logout',id,codex),{revoked:true})
  assert.equal(f.manager.provider(codex,id),undefined)
  await assert.rejects(provider.listModels(id))
  assert.equal(f.manager.state().accounts[0].status,'disconnected')
  assert.doesNotMatch(JSON.stringify(f.states),privateData)
  f.manager.close()
  const reopened = f.open()
  assert.deepEqual(reopened.state().accounts,[{provider:codex,profileId:id,status:'disconnected',canInfer:false,models:[]}])
  assert.equal(f.calls.length,5)
})

test('denial, timeout and missing inference scope leave no callable provider',async t=>{
  const f = await setup(t)
  const denied = await f.begin()
  await denied({error:'access_denied',error_description:'private-detail'})
  assert.equal(f.manager.state().login.status,'error')
  assert.equal(f.calls.length,0)
  const login = await f.begin()
  f.scope = 'openid'
  await login()
  const [account] = f.manager.state().accounts
  assert.equal(account.canInfer,false)
  assert.equal(f.manager.provider(codex,account.profileId),undefined)
  assert.equal(f.calls.length,2)
  assert.doesNotMatch(JSON.stringify(f.states),privateData)
  const timed = await setup(t,{timeoutMs:100})
  const {path} = await timed.execute({type:'begin'})
  await sleep(150)
  assert.equal(timed.manager.takeLoginPath(path),undefined)
  assert.equal(timed.manager.state().login.status,'error')
  assert.equal(timed.calls.length,0)
})

test('the failed sign-in names the validation step without echoing callback data',async t=>{
  const f=await setup(t)
  const callback=await f.begin()
  await callback({state:'private-unrelated-attempt',error_description:'private-description'})
  assert.match(f.manager.state().login.error,/本次登录标识/)
  assert.equal(f.calls.length,0)
  assert.doesNotMatch(JSON.stringify(f.states),privateData)
})

test('OpenRouter validates keys before discovery, rejects arbitrary providers and never echoes credentials',async t=>{
  const f = await setup(t)
  for (const bad of [null,'sk-proj-unsupported',key+'\n',key+'\r\nAuthorization: private-value','',123]) {
    await assert.rejects(f.connect(bad),{status:400})
  }
  await assert.rejects(f.execute({type:'connectOpenRouter',key,url:'https://example.invalid'}))
  assert.equal(f.calls.length,0)
  f.verify = () => Response.json({error:{message:key}},{status:401})
  await assert.rejects(f.connect(),error=>error.status === 400 && !privateData.test(error.message))
  assert.deepEqual(f.calls.map(c=>c.url),[routerKey])
  assert.deepEqual(f.manager.state().accounts,[])
  delete f.verify
  const [{profileId},other] = await Promise.all([f.connect(),f.connect()])
  assert.equal(profileId,other.profileId)
  assert.deepEqual(f.calls.map(c=>c.url),[routerKey,routerKey,models])
  assert.ok(f.calls.every(c=>c.headers.Authorization === 'Bearer '+key && c.redirect === 'error' && c.method === 'GET'))
  const {accounts:[account]} = f.manager.state()
  assert.deepEqual(account.models,[{id:'r/x',label:'Example'}])
  account.models[0].label = 'tampered'
  assert.equal(f.manager.state().accounts[0].models[0].label,'Example')
  const files = await readdir(f.home,{recursive:true,withFileTypes:true})
  for (const file of files.filter(f=>f.isFile())) {
    assert.doesNotMatch(await readFile(join(file.parentPath,file.name),'utf8'),privateData)
  }
  assert.doesNotMatch(JSON.stringify(f.states),privateData)
  f.manager.close()
  assert.deepEqual(f.open().state().accounts,[])
})

test('a failed catalog clears selection, refreshes coalesce and stale completion cannot restore signed-out keys',async t=>{
  const f = await setup(t)
  const {profileId} = await f.connect()
  const stale = f.manager.provider(router,profileId)
  f.catalog = () => { throw Error('private-error ' + key) }
  await assert.rejects(f.action('refresh',profileId),e=>!privateData.test(e.message))
  assert.equal(f.manager.provider(router,profileId),undefined)
  assert.equal(f.manager.state().accounts[0].status,'error')
  assert.deepEqual(f.manager.state().accounts[0].models,[])
  await assert.rejects(stale.listModels(profileId))
  const gate = Promise.withResolvers(),started = Promise.withResolvers()
  f.catalog = ({signal}) => { started.resolve(signal); return gate.promise }
  const tasks = [f.action('refresh',profileId),f.action('refresh',profileId)]
  const signal = await started.promise
  assert.equal(f.manager.state().accounts[0].status,'loading')
  assert.equal(f.calls.length,6)
  await f.action('logout',profileId)
  assert.equal(signal.aborted,true)
  gate.resolve(Response.json({data:[{id:'old'}]}))
  for (const task of tasks) await assert.rejects(task,{status:409})
  assert.deepEqual(f.manager.state(),{accounts:[]})
  assert.doesNotMatch(JSON.stringify(f.states),privateData)
})

test('provider handles are strictly bound to one profile and expire on shutdown',async t=>{
  const f = await setup(t)
  const a = await f.connect()
  const b = await f.connect(key+'B')
  const first = f.manager.provider(router,a.profileId)
  assert.notEqual(a.profileId,b.profileId)
  await assert.rejects(f.action('logout',b.profileId,codex))
  await assert.rejects(f.begin(a.profileId))
  await assert.rejects(first.listModels(b.profileId))
  const events = await Array.fromAsync(first.streamTurn({profileId:b.profileId}))
  assert.equal(events[0].type,'failed')
  assert.equal(f.calls.length,4)
  await f.action('logout',a.profileId)
  assert.ok(f.manager.provider(router,b.profileId))
  f.manager.close()
  assert.equal(f.manager.provider(router,b.profileId),undefined)
  await assert.rejects(f.connect(),{status:409})
  assert.deepEqual(f.manager.state(),{accounts:[]})
})

test('model fields cannot publish a reflected credential or a login URL in any state update',async t=>{
  const f = await setup(t)
  for (const label of ['bad '+key,issuer+'/api/accounts/authorize?state=private-value','fake@example.invalid']) {
    f.catalog = () => Response.json({data:[{id:'example',name:label}]})
    await assert.rejects(f.connect(),e=>e.status===400 && !privateData.test(e.message))
    assert.deepEqual(f.manager.state(),{accounts:[]})
  }
  assert.doesNotMatch(JSON.stringify(f.states),privateData)
})

test('closing an unused login invalidates even an unconsumed browser path',async t=>{
  const f = await setup(t)
  const {path} = await f.execute({type:'begin'})
  f.manager.close()
  assert.equal(f.manager.takeLoginPath(path),undefined)
  assert.deepEqual(f.manager.state(),{accounts:[]})
  assert.equal(f.calls.length,0)
})

test('an explicitly reentered router key reconnects only its original workbench identity',async t=>{
  const f=await setup(t)
  const saved=await f.connect()
  f.manager.close()
  const reopened=f.open()
  assert.deepEqual(reopened.state(),{accounts:[]})
  const fresh=await reopened.execute({type:'connectOpenRouter',key:key+'2'})
  assert.notEqual(fresh.profileId,saved.profileId)
  assert.equal(reopened.provider(router,saved.profileId),undefined)
  const same=await reopened.execute({type:'connectOpenRouter',key})
  assert.equal(same.profileId,saved.profileId)
  const other=await setup(t)
  assert.notEqual((await other.connect()).profileId,saved.profileId)
})
