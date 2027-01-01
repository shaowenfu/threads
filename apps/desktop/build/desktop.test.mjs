import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:http'
import test from 'node:test'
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
