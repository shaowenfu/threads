import {request} from 'node:http'
import {probe, workbenchOrigin} from './workbench.mjs'

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u
const prefix = '/api/lead/login/'

function begin(origin, profileId) {
  return new Promise((resolve, reject) => {
    const req = request(origin + '/api/lead/accounts', {
      method: 'POST', agent: false, signal: AbortSignal.timeout(15000),
      headers: {Origin: origin, 'Content-Type': 'application/json'}
    }, response => {
      if (response.statusCode !== 200 || response.headers.location ||
          !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(response.headers['content-type'] ?? '')) {
        response.destroy()
        return resolve()
      }
      let body = ''
      response.on('error', reject)
      response.on('data', chunk => {
        body += chunk
        if (body.length > 512) {
          response.destroy()
          resolve()
        }
      })
      response.on('end', () => {
        try {
          const data = JSON.parse(body)
          if (Object.keys(data).length === 1 && typeof data.path === 'string' &&
              data.path.startsWith(prefix) && uuid.test(data.path.slice(prefix.length))) {
            return resolve(origin + data.path)
          }
        } catch { /* Never forward a malformed response or log the login link. */ }
        resolve()
      })
    })
    req.on('error', reject)
    req.end(JSON.stringify({type: 'begin', profileId}))
  })
}

export function loginHandler({origin, contents, disconnected, confirm, openBrowser}) {
  if (origin !== workbenchOrigin(new URL(origin).port || '80')) throw Error('Invalid desktop origin')
  let busy = false
  return async (event, profileId) => {
    if (busy || (profileId !== undefined && (typeof profileId !== 'string' || !uuid.test(profileId)))) return 'blocked'
    busy = true
    try {
      const frame = event.senderFrame
      const active = () => !disconnected() && !contents.isDestroyed() && event.sender === contents &&
        frame && frame === contents.mainFrame && frame.url === origin + '/'
      // A native dialog can temporarily own focus even as it returns.
      if (!active() || !contents.isFocused()) return 'blocked'
      if (!await confirm()) return 'cancelled'
      if (!active() || await probe(origin) !== 'ready' || !active()) return 'blocked'
      const target = await begin(origin, profileId)
      if (!target || !active()) return 'failed'
      await openBrowser(target)
      return 'opened'
    } catch {
      return 'failed'
    } finally {
      busy = false
    }
  }
}
