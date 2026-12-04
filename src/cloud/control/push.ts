/**
 * CLI-FIRST.md §5 / §13.4: the push relay for approval cards. The Mac cannot reach APNs on its own (the APNs key is
 * the app publisher's), so the founder's cloud holds the key and sends, for the Mac, one notification to one phone:
 * a title with no work content ("Approval needed: a delete") and the ask id. The phone fetches the card from the Mac
 * and answers it there. Nothing is stored; nothing else travels.
 *
 * APNs: HTTP/2 to api.push.apple.com (or the sandbox), a provider JWT (ES256, the .p8 key) cached 40 minutes.
 * Configured by APNS_KEY_P8 (the key's text, or a path to the .p8 file), APNS_KEY_ID, APNS_TEAM_ID and APNS_TOPIC (the
 * app's bundle id). Without them the route answers `sent: false, reason: 'push_not_configured'`.
 */
import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import http2 from 'node:http2'
import { z } from 'zod'
import { ApiError } from './http'
import { APNS_TOKEN_RE, PUSH_APPROVAL_CATEGORY, PUSH_ASK_ID_RE, PUSH_REVIEW_CATEGORY, PUSH_TITLE_MAX, type PushSendRequest, type PushSendResponse } from '../../shared/cloud'

export interface ApnsConfig {
  keyP8: string
  keyId: string
  teamId: string
  /** the iPhone app's bundle id */
  topic: string
}

/** APNs config from the environment, or null when push is not set up on this cloud. */
export function apnsConfigFrom(env: NodeJS.ProcessEnv): ApnsConfig | null {
  const raw = env.APNS_KEY_P8?.trim()
  const keyId = env.APNS_KEY_ID?.trim()
  const teamId = env.APNS_TEAM_ID?.trim()
  const topic = env.APNS_TOPIC?.trim() || 'ai.principia.phone'
  if (!raw || !keyId || !teamId) return null
  const keyP8 = raw.includes('BEGIN PRIVATE KEY') ? raw.replace(/\\n/g, '\n') : existsSync(raw) ? readFileSync(raw, 'utf8') : ''
  return keyP8 ? { keyP8, keyId, teamId, topic } : null
}

/**
 * The notification APNs gets: the title, the ask id, the category (Approve / Deny on the phone; Deny only for a card
 * approved on its full content). Nothing else.
 */
export function apnsPayload(p: Pick<PushSendRequest, 'title' | 'askId' | 'kind'>): Record<string, unknown> {
  const asks = p.kind === 'approval' || p.kind === 'review'
  return {
    aps: {
      alert: { title: p.title },
      sound: asks ? 'default' : undefined,
      ...(p.kind === 'approval' ? { category: PUSH_APPROVAL_CATEGORY } : p.kind === 'review' ? { category: PUSH_REVIEW_CATEGORY } : {}),
      'thread-id': 'principia-approvals'
    },
    askId: p.askId
  }
}

const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url')

/** The provider token: ES256 over {alg, kid} . {iss, iat}. */
export function apnsJwt(cfg: Pick<ApnsConfig, 'keyId' | 'teamId'>, key: KeyObject, nowS: number): string {
  const head = b64u(JSON.stringify({ alg: 'ES256', kid: cfg.keyId }))
  const claims = b64u(JSON.stringify({ iss: cfg.teamId, iat: nowS }))
  const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' })
  return `${head}.${claims}.${b64u(sig)}`
}

export interface PushSender {
  send(p: PushSendRequest): Promise<PushSendResponse>
}

/** The real sender (one HTTP/2 connection per environment, reconnected when it drops). */
export class ApnsSender implements PushSender {
  private key: KeyObject
  private jwt: { token: string; at: number } | null = null
  private sessions = new Map<string, http2.ClientHttp2Session>()
  constructor(
    private readonly cfg: ApnsConfig,
    private readonly now: () => number = Date.now
  ) {
    this.key = createPrivateKey(cfg.keyP8)
  }

  private bearer(): string {
    const t = this.now()
    if (!this.jwt || t - this.jwt.at > 40 * 60_000) this.jwt = { token: apnsJwt(this.cfg, this.key, Math.floor(t / 1000)), at: t }
    return this.jwt.token
  }

  private session(env: PushSendRequest['environment']): http2.ClientHttp2Session {
    const host = env === 'production' ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com'
    const cur = this.sessions.get(host)
    if (cur && !cur.closed && !cur.destroyed) return cur
    const s = http2.connect(host)
    s.on('error', () => this.sessions.delete(host))
    s.on('close', () => this.sessions.delete(host))
    s.unref()
    this.sessions.set(host, s)
    return s
  }

  send(p: PushSendRequest): Promise<PushSendResponse> {
    return new Promise((resolve) => {
      let req: http2.ClientHttp2Stream
      try {
        req = this.session(p.environment).request({
          ':method': 'POST',
          ':path': `/3/device/${p.token}`,
          authorization: `bearer ${this.bearer()}`,
          'apns-topic': this.cfg.topic,
          'apns-push-type': 'alert',
          'apns-priority': p.kind === 'outcome' ? '5' : '10',
          'apns-collapse-id': p.collapseId.slice(0, 64),
          // an approval card past its time means nothing: APNs drops it after an hour
          'apns-expiration': String(Math.floor(this.now() / 1000) + 3600),
          'content-type': 'application/json'
        })
      } catch (e) {
        resolve({ sent: false, reason: e instanceof Error ? e.message : String(e) })
        return
      }
      let status = 0
      let body = ''
      const timer = setTimeout(() => {
        req.close()
        resolve({ sent: false, reason: 'timeout' })
      }, 10_000)
      req.setEncoding('utf8')
      req.on('response', (h) => {
        status = Number(h[':status'] ?? 0)
      })
      req.on('data', (c: string) => {
        if (body.length < 4096) body += c
      })
      req.on('end', () => {
        clearTimeout(timer)
        if (status === 200) return resolve({ sent: true })
        let reason = `apns ${status}`
        try {
          reason = (JSON.parse(body) as { reason?: string }).reason ?? reason
        } catch {
          /* no body */
        }
        resolve({ sent: false, reason, unregistered: status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered' })
      })
      req.on('error', (e) => {
        clearTimeout(timer)
        resolve({ sent: false, reason: e.message })
      })
      req.end(JSON.stringify(apnsPayload(p)))
    })
  }

  close(): void {
    for (const s of this.sessions.values()) s.close()
    this.sessions.clear()
  }
}

/** Exactly the fields a push may carry; anything else is refused (no work content can ride along). */
export const PushSendSchema = z
  .object({
    token: z.string().regex(APNS_TOKEN_RE),
    environment: z.enum(['sandbox', 'production']),
    title: z.string().trim().min(1).max(PUSH_TITLE_MAX),
    askId: z.string().regex(PUSH_ASK_ID_RE),
    collapseId: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
    kind: z.enum(['approval', 'review', 'outcome'])
  })
  .strict()

/** POST /v1/push (a Mac device only): validate, then send through APNs (or say why not). */
export async function relayPush(sender: PushSender | null, raw: unknown): Promise<PushSendResponse> {
  const r = PushSendSchema.safeParse(raw)
  if (!r.success) throw new ApiError('bad_request', `Bad push: ${r.error.issues[0]?.path.join('.') ?? ''} ${r.error.issues[0]?.message ?? ''}`.trim())
  if (!sender) return { sent: false, reason: 'push_not_configured' }
  return sender.send(r.data)
}
