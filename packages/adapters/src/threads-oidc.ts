import {createHash, createPublicKey, verify} from 'node:crypto'

export const issuer = 'https://auth.openai.com'
export const authorize = issuer + '/api/accounts/authorize'
export const tokenEndpoint = issuer + '/api/accounts/oauth/token'
export const discovery = issuer + '/.well-known/openid-configuration'
export const jwks = issuer + '/.well-known/jwks.json'
export const revocation = issuer + '/api/accounts/oauth/revoke'
export const resource = 'https://api.openai.com/v1'

export function digest(value: string) {
  return createHash('sha256').update(value).digest('base64url')
}

export type AuthCode = 'auth_invalid' | 'auth_expired' | 'auth_rejected' | 'auth_denied' |
  'auth_busy' | 'cancelled' | 'timeout' | 'credential_store_error' | 'upstream_unavailable'

export class OAuthFailure extends Error {
  readonly code: AuthCode
  constructor(code: AuthCode) {
    super(code)
    this.code = code
  }
}

export function check(value: unknown, code: AuthCode = 'auth_invalid'): asserts value {
  if (!value) throw new OAuthFailure(code)
}

export function asObject(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

export function opaque(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,32768}$/.test(value)
}

function part(value: string) {
  check(/^[\w-]+$/.test(value))
  const bytes = Buffer.from(value, 'base64url')
  check(bytes.toString('base64url') === value)
  return bytes
}

// This public client supports a single pinned issuer and RS256 from its JWKS.
// Never use a key, URL or algorithm supplied by an unverified token.
export function verifyIdentity(token: unknown, keys: unknown, clientId: string, nonceHash: string,
  now: number, refreshing: boolean) {
  try {
    check(opaque(token))
    const parts = token.split('.')
    check(parts.length === 3)
    const [head, body, sig] = parts
    const decode = (s: string) => asObject(JSON.parse(new TextDecoder('utf8', {fatal: true}).decode(part(s))))
    const header = decode(head)
    check(header.alg === 'RS256' && opaque(header.kid) && header.crit === undefined)
    const candidates = asObject(keys).keys
    check(Array.isArray(candidates))
    const matches = candidates.filter(k => k?.kid === header.kid)
    check(matches.length === 1)
    const key = asObject(matches[0])
    check(key.kty === 'RSA' && opaque(key.n) && opaque(key.e))
    check(key.use === undefined || key.use === 'sig')
    check(key.alg === undefined || key.alg === 'RS256')
    check(key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes('verify')))
    const publicKey = createPublicKey({key: {kty: 'RSA', n: key.n, e: key.e}, format: 'jwk'})
    check((publicKey.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048)
    check(verify('RSA-SHA256', Buffer.from(head + '.' + body), publicKey, part(sig)))

    const claims = decode(body)
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    check(claims.iss === issuer && audience.every(opaque) && audience.includes(clientId))
    if (audience.length !== 1 || claims.azp !== undefined) check(claims.azp === clientId)
    if (!refreshing || claims.nonce !== undefined) check(opaque(claims.nonce) && digest(claims.nonce) === nonceHash)
    check(opaque(claims.sub) && claims.sub.length <= 255)
    const {iat, exp, nbf} = claims
    check(typeof iat === 'number' && Number.isSafeInteger(iat) && iat > 0 && iat <= now / 1000 + 30)
    check(typeof exp === 'number' && Number.isSafeInteger(exp) && exp > now / 1000 && exp > iat)
    check(nbf === undefined || (typeof nbf === 'number' && Number.isSafeInteger(nbf) && nbf <= now / 1000))
    return digest(issuer + '\0' + claims.sub)
  } catch {
    throw new OAuthFailure('auth_invalid')
  }
}
