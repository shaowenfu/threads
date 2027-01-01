import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:http'
import test from 'node:test'
import {loginHandler} from '../src/login.mjs'
import {allowRequest, connect, probe, workbenchOrigin} from '../src/workbench.mjs'

const headers = {
  'Content-Type': 'application/json; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
}
const body = '{"app":"threads","protocol":1}'

async function fixture(t, respond) {
  const server = createServer((request, response) => {
    assert.equal(request.method, 'GET')
    assert.equal(request.url, '/api/desktop')
    assert.equal(request.headers.origin, 'http://' + request.headers.host)
    respond(response)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return workbenchOrigin(String(server.address().port))
}

test('desktop accepts a port only, on numeric IPv4 loopback', () => {
  assert.equal(workbenchOrigin(), 'http://127.0.0.1:4317')
  assert.equal(workbenchOrigin('49152'), 'http://127.0.0.1:49152')
  for (const port of ['0', '01', '65536', '-1', '', ' 20', '1e2', '1@remote.host', 'http://localhost:4317']) {
    assert.throws(() => workbenchOrigin(port))
  }
})

test('navigation is limited to the root and requests stay on one origin', () => {
  const origin = workbenchOrigin()
  const check = (url, resourceType = 'xhr') => allowRequest(origin, {url, resourceType})
  assert.equal(check(origin + '/', 'mainFrame'), true)
  assert.equal(check(origin + '/api/state', 'mainFrame'), false)
  assert.equal(check(origin + '/', 'subFrame'), false)
  assert.equal(check(origin + '/api/state'), true)
  assert.equal(check('blob:' + origin + '/local', 'image'), true)
  assert.equal(check('blob:' + origin + '/local', 'script'), false)
  for (const url of ['http://localhost:4317/', 'http://127.0.0.1:43170/', origin + '@example.invalid/',
    'file:///etc/hosts', 'javascript:alert(1)', 'data:text/plain,example', 'https://example.invalid/']) {
    assert.equal(check(url), false)
  }
})

test('existing Linux and Windows workbenches are borrowed without a shutdown handle', async t => {
  const origin = await fixture(t, response => response.writeHead(200, headers).end(body))
  for (const platform of ['linux', 'win32']) {
    assert.equal(await connect(origin, null, platform), null)
    assert.equal(await probe(origin), 'ready')
  }
})

test('a wrong service, malformed protocol or redirect never starts an embedded server', async t => {
  for (const respond of [
    r => r.writeHead(302, {...headers, Location: '/'}).end(body),
    r => r.writeHead(200, {'Content-Type': 'application/json'}).end(body),
    r => r.writeHead(200, {...headers, 'Content-Type':'text/html'}).end(body),
    r => r.writeHead(200, headers).end('not JSON'),
    r => r.writeHead(200, headers).end('{"app":"threads","protocol":2}'),
    r => r.writeHead(200, headers).end('{"app":"other","protocol":1}'),
    r => r.writeHead(200, headers).end('{"app":"threads","protocol":1,"redirect":"/"}'),
    r => r.writeHead(200, headers).end(body + ' '.repeat(1024))
  ]) {
    const origin = await fixture(t, respond)
    await assert.rejects(connect(origin, null, 'linux'), /协议检查/u)
  }
})

test('a stalled response blocks startup', async t => {
  const origin = await fixture(t, r => r.writeHead(200, headers).write('{'))
  assert.equal(await probe(origin, 100), 'incompatible')
})

const profile = '77777777-1111-4111-8111-222222222222'
const path = '/api/lead/login/77777777-9999-4999-8999-999999999999'

async function loginFixture(t) {
  const requests = [], opened = []
  let confirmed = true, confirmations = 0, focused = true, reply = {path}, status = 200
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.origin, origin)
    if (request.url === '/api/desktop') return response.writeHead(200, headers).end(body)
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/api/lead/accounts')
    let input = ''
    for await (const chunk of request) input += chunk
    requests.push(JSON.parse(input))
    response.writeHead(status, status === 302 ? {...headers, Location: '/'} : headers).end(JSON.stringify(reply))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const origin = workbenchOrigin(String(server.address().port))
  const frame = {url: origin + '/'}
  const contents = {mainFrame: frame, isFocused: () => focused, isDestroyed: () => false}
  const event = {sender: contents, senderFrame: frame}
  const login = loginHandler({origin, contents, disconnected: () => false,
    confirm: async () => { confirmations++; return confirmed },
    openBrowser: async target => opened.push(target)
  })
  return {origin, requests, opened, event, login, confirmations: () => confirmations,
    respond(data, code = 200) { reply = data; status = code },
    focus(value) { focused = value }, confirm(value) { confirmed = value }}
}

test('desktop login requires focused top frame and native confirmation, then opens only one local link', async t => {
  const f = await loginFixture(t)
  assert.equal(await f.login({...f.event, sender: {}}), 'blocked')
  assert.equal(await f.login({...f.event, senderFrame: {...f.event.senderFrame}}), 'blocked')
  f.focus(false)
  assert.equal(await f.login(f.event), 'blocked')
  f.focus(true)
  for (const bad of [null, {url: path}, path, 'https://example.invalid', profile + '?']) {
    assert.equal(await f.login(f.event, bad), 'blocked')
  }
  assert.equal(f.confirmations(), 0)
  f.confirm(false)
  assert.equal(await f.login(f.event), 'cancelled')
  assert.equal(f.requests.length, 0)
  f.confirm(true)
  const first = f.login(f.event)
  assert.equal(await f.login(f.event), 'blocked')
  assert.equal(await first, 'opened')
  assert.deepEqual(f.opened, [f.origin + path])
  assert.deepEqual(f.requests, [{type:'begin'}])
  assert.equal(await f.login(f.event, profile), 'opened')
  assert.deepEqual(f.requests[1], {type:'begin', profileId:profile})
})

test('desktop login refuses URL, fragment, query, malformed path, redirect and a changed frame', async t => {
  const f = await loginFixture(t)
  for (const target of ['https://example.invalid' + path, f.origin + path, '//' + path,
    path + '?next=https://example.invalid', path + '#x', path + '/', path + '%2f', path + '\n',
    path.replace('4999', '0999'), path.replace('/api/', '/other/'), path.replace('7777', '../x')]) {
    f.respond({path: target})
    assert.equal(await f.login(f.event), 'failed')
  }
  f.respond({path, target: 'extra'})
  assert.equal(await f.login(f.event), 'failed')
  f.respond({path}, 302)
  assert.equal(await f.login(f.event), 'failed')
  f.respond({path})
  const login = f.login(f.event)
  f.event.sender.mainFrame = {...f.event.senderFrame}
  assert.equal(await login, 'blocked')
  assert.deepEqual(f.opened, [])
})

test('login origin must be the canonical loopback origin', () => {
  for (const origin of ['https://example.invalid', 'http://127.0.0.1:80/', 'http://localhost:8080',
    'http://127.0.0.1:8080?url=bad', 'http://127.0.0.1:8080@example.invalid']) {
    assert.throws(() => loginHandler({origin}), /origin/u)
  }
})
