/**
 * Straight to Apple: the APNs HTTP/2 provider API with token-based auth (an ES256 JWT from a .p8 key).
 *
 * What leaves for Apple is fixed: {aps:{alert:{title:"Principia", body:"Something needs you"}, sound, badge?}}, the
 * device token in the path, and our topic (bundle id). Never a name, id or text.
 *
 * Environments: a development-signed app has sandbox tokens, a TestFlight/App Store build production ones, and the
 * token itself does not say which. Each send tries the token's known environment (else the configured default); on
 * 400 BadDeviceToken it tries the other one and remembers the one that worked (in memory, per token hash). 410
 * Unregistered, or BadDeviceToken in both, is `unregistered`, so the relay drops the token.
 *
 * Env: APNS_KEY_P8 (the .p8 PEM contents), APNS_KEY_ID, APNS_TEAM_ID (default 49N6AJM729), APNS_TOPIC (default
 * ai.vibiz.principia.v2dev), APNS_ENV (sandbox | production, default sandbox). Without a key, sends fail softly.
 * Logs carry at most a short token hash, never the key or a token.
 */
import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto'
import http2 from 'node:http2'
import { PUSH_BODY, PUSH_TITLE, type PushOutcome, type PushSender } from './push.ts'

export type ApnsEnv = 'sandbox' | 'production'

export const APNS_ORIGINS: Record<ApnsEnv, string> = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
}
export const APNS_DEFAULT_TEAM_ID = '49N6AJM729'
export const APNS_DEFAULT_TOPIC = 'ai.vibiz.principia.v2dev'
/** Apple refuses a provider token older than 60 min (and one refreshed more than every 20): we use one for 45. */
export const APNS_JWT_TTL_MS = 45 * 60_000
const TOKEN_ENV_MEMORY = 10_000

export interface ApnsConfig {
  /** the .p8 PEM; unset = not configured */
  keyP8?: string
  keyId?: string
  teamId: string
  topic: string
  env: ApnsEnv
}

export function apnsConfigFromEnv(env: Record<string, string | undefined> = process.env): ApnsConfig {
  const e = env.APNS_ENV?.trim().toLowerCase()
  return {
    ...(env.APNS_KEY_P8?.trim() ? { keyP8: env.APNS_KEY_P8 } : {}),
    ...(env.APNS_KEY_ID?.trim() ? { keyId: env.APNS_KEY_ID.trim() } : {}),
    teamId: env.APNS_TEAM_ID?.trim() || APNS_DEFAULT_TEAM_ID,
    topic: env.APNS_TOPIC?.trim() || APNS_DEFAULT_TOPIC,
    env: e === 'production' || e === 'prod' ? 'production' : 'sandbox',
  }
}

/** The aps payload, exactly what leaves the relay. Exported so tests can pin it. */
export function apnsPayload(badge?: number): { aps: { alert: { title: string; body: string }; sound: 'default'; badge?: number } } {
  return { aps: { alert: { title: PUSH_TITLE, body: PUSH_BODY }, sound: 'default', ...(badge !== undefined ? { badge } : {}) } }
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url')

/** ES256 provider token: header {alg, kid}, claims {iss: team id, iat: seconds}, raw r||s signature. */
export function apnsJwt(key: KeyObject, keyId: string, teamId: string, nowMs: number): string {
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: keyId }))
  const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(nowMs / 1000) }))
  const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' })
  return `${head}.${claims}.${b64url(sig)}`
}

/** A short, non-reversible tag for logs and the environment memory. */
export const tokenTag = (token: string): string => createHash('sha256').update(token).digest('hex').slice(0, 10)

// ---- the HTTP/2 layer (a seam: tests pass a fake) ---------------------------------------------------------------

export interface ApnsResponse {
  status: number
  body: string
}
export interface ApnsTransport {
  post(origin: string, path: string, headers: Record<string, string>, body: string): Promise<ApnsResponse>
  close?(): void
}

/** One HTTP/2 session per origin, reused; a closed or failed session is dropped and redialed on the next send. */
export function http2Transport(opts: { timeoutMs?: number } = {}): ApnsTransport {
  const timeoutMs = opts.timeoutMs ?? 15_000
  const sessions = new Map<string, http2.ClientHttp2Session>()
  const session = (origin: string) => {
    const have = sessions.get(origin)
    if (have && !have.closed && !have.destroyed) return have
    const s = http2.connect(origin)
    const drop = () => sessions.get(origin) === s && sessions.delete(origin)
    s.on('error', drop)
    s.on('close', drop)
    s.on('goaway', drop)
    s.setTimeout(10 * 60_000, () => s.close())
    s.unref()
    sessions.set(origin, s)
    return s
  }
  return {
    post(origin, path, headers, body) {
      return new Promise((resolve, reject) => {
        let req: http2.ClientHttp2Stream
        try {
          req = session(origin).request({ ':method': 'POST', ':path': path, 'content-type': 'application/json', ...headers })
        } catch (e) {
          reject(e)
          return
        }
        let status = 0
        const chunks: Buffer[] = []
        req.setTimeout(timeoutMs, () => req.close(http2.constants.NGHTTP2_CANCEL))
        req.on('response', (h) => (status = Number(h[':status'] ?? 0)))
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => (status ? resolve({ status, body: Buffer.concat(chunks).toString('utf8') }) : reject(new Error('no response'))))
        req.on('close', () => !status && reject(new Error('stream closed')))
        req.on('error', reject)
        req.end(body)
      })
    },
    close() {
      for (const s of sessions.values()) s.close()
      sessions.clear()
    },
  }
}

// ---- the sender ---------------------------------------------------------------------------------------------------

export interface ApnsSenderOptions {
  config: ApnsConfig
  transport?: ApnsTransport
  now?: () => number
  log?: (m: string) => void
}

type Attempt = { kind: 'ok' } | { kind: 'bad_token' } | { kind: 'gone' } | { kind: 'auth'; reason: string } | { kind: 'error'; error: string }

const HEX_TOKEN = /^[0-9a-fA-F]{32,256}$/

export function apnsSender(opts: ApnsSenderOptions): PushSender {
  const { config } = opts
  const now = opts.now ?? Date.now
  const log = opts.log ?? (() => {})
  let transport = opts.transport
  const envOf = new Map<string, ApnsEnv>()
  let jwt: { value: string; at: number } | null = null

  let key: KeyObject | null = null
  let notConfigured: string | null = null
  if (!config.keyP8 || !config.keyId) {
    notConfigured = `apns not configured (${!config.keyP8 ? 'APNS_KEY_P8' : 'APNS_KEY_ID'} unset): pushes are not sent`
  } else {
    try {
      key = createPrivateKey({ key: config.keyP8.replace(/\\n/g, '\n'), format: 'pem' })
      if (key.asymmetricKeyType !== 'ec') throw new Error('not an EC key')
    } catch (e) {
      key = null
      notConfigured = `apns not configured (APNS_KEY_P8 is not a readable .p8 EC key: ${(e as Error).message.split('\n')[0]}): pushes are not sent`
    }
  }
  if (notConfigured) log(notConfigured)
  else log(`apns ready (team ${config.teamId}, topic ${config.topic}, default ${config.env})`)

  const providerToken = (): string => {
    const t = now()
    if (!jwt || t - jwt.at >= APNS_JWT_TTL_MS || t < jwt.at) jwt = { value: apnsJwt(key!, config.keyId!, config.teamId, t), at: t }
    return jwt.value
  }

  const attempt = async (env: ApnsEnv, token: string, body: string): Promise<Attempt> => {
    transport ??= http2Transport()
    let res: ApnsResponse
    try {
      res = await transport.post(
        APNS_ORIGINS[env],
        `/3/device/${token}`,
        { authorization: `bearer ${providerToken()}`, 'apns-topic': config.topic, 'apns-push-type': 'alert', 'apns-priority': '10' },
        body,
      )
    } catch (e) {
      return { kind: 'error', error: `apns ${env} unreachable: ${(e as Error).message}` }
    }
    if (res.status === 200) return { kind: 'ok' }
    let reason = ''
    try {
      reason = String((JSON.parse(res.body) as { reason?: unknown }).reason ?? '')
    } catch {}
    if (res.status === 410 || reason === 'Unregistered') return { kind: 'gone' }
    if (res.status === 400 && reason === 'BadDeviceToken') return { kind: 'bad_token' }
    if (res.status === 403 && (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken')) return { kind: 'auth', reason }
    return { kind: 'error', error: `apns ${env} http ${res.status}${reason ? ` ${reason}` : ''}` }
  }

  const remember = (tag: string, env: ApnsEnv) => {
    envOf.delete(tag)
    envOf.set(tag, env)
    if (envOf.size > TOKEN_ENV_MEMORY) envOf.delete(envOf.keys().next().value!)
  }

  return async (msg): Promise<PushOutcome> => {
    if (notConfigured) return { ok: false, unregistered: false, error: notConfigured }
    const tag = tokenTag(msg.token)
    if (!HEX_TOKEN.test(msg.token)) return { ok: false, unregistered: true, error: 'not an APNs device token' }
    const body = JSON.stringify(apnsPayload(msg.badge))
    const first = envOf.get(tag) ?? config.env
    const order: ApnsEnv[] = [first, first === 'sandbox' ? 'production' : 'sandbox']
    for (const env of order) {
      let a = await attempt(env, msg.token, body)
      if (a.kind === 'auth') {
        // a stale or refused provider token: mint a fresh one and try once more
        jwt = null
        a = await attempt(env, msg.token, body)
      }
      switch (a.kind) {
        case 'ok':
          remember(tag, env)
          return { ok: true }
        case 'gone':
          envOf.delete(tag)
          log(`apns: token ${tag} unregistered (${env})`)
          return { ok: false, unregistered: true, error: 'Unregistered' }
        case 'bad_token':
          continue
        case 'auth':
          log(`apns: provider token refused (${a.reason}): check APNS_KEY_ID / APNS_TEAM_ID`)
          return { ok: false, unregistered: false, error: a.reason }
        case 'error':
          log(`apns: send to ${tag} failed: ${a.error}`)
          return { ok: false, unregistered: false, error: a.error }
      }
    }
    envOf.delete(tag)
    log(`apns: token ${tag} is a bad device token in both environments`)
    return { ok: false, unregistered: true, error: 'BadDeviceToken' }
  }
}
