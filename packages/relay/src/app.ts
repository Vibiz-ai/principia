/**
 * The relay's HTTP side (Hono): push register/unregister/send and the peer mailboxes. Stateless apart from the store,
 * so it runs as request functions (thelastapi hosting) as well as inside the long-running Node server (main.ts).
 *
 * Auth: every request carries X-Principia-Key/At/Sig, an Ed25519 signature over
 * relayAuthString(method, <pathname + ?query>, at, sha256hex(raw body)), with `at` within 60 s of our clock.
 */
import { Hono, type Context } from 'hono'
import {
  PushUnregister,
  relayAuthTarget,
  ERROR_CODES,
  MAILBOX_MAX_ENVELOPE_BYTES,
  MAILBOX_RATE_PER_HOUR,
  MAILBOX_RETENTION_DAYS,
  MailboxAck,
  PeerEnvelope,
  PrincipiaError,
  PushRegister,
  PushSend,
  RELAY_AUTH_HEADERS,
  RELAY_PATHS,
  RELAY_PROTOCOL,
  VmResize,
  OAUTH_CALLBACK_PATH,
  OAUTH_PAGE_HEADERS,
  oauthAnswerOf,
  OAuthClaim,
  oauthDonePage,
  DeviceId,
  relayAuthString,
  type ErrorCode,
} from '@principia/protocol'
import { z } from 'zod'
import { serverIdOfKey, sha256Hex, verifyDetached, verifyEnvelope } from './crypto.ts'
import { OAuthAnswers } from './oauth.ts'
import { SUPPORTED_PROVIDERS, type PushSender } from './push.ts'
import type { RelayStore } from './store.ts'
import type { Vms } from './vms.ts'
import { serveWeb } from './web.ts'

export const AUTH_SKEW_MS = 60_000
export const PUSH_COLLAPSE_WINDOW_MS = 60_000
export const MAILBOX_PAGE_MAX = 100
const HOUR_MS = 3_600_000
const APNS_TOKEN = /^[0-9a-fA-F]{32,256}$/

export interface RelayAppOptions {
  store: RelayStore
  push: PushSender
  now?: () => number
  /** bearer secret for GET /v1/cron/purge (thelastapi sets CRON_SECRET); no secret = the route is off */
  cronSecret?: string
  /** this deployment's revision (Cloud Run K_REVISION), in /v1/health */
  revision?: string
  /** the built web client (packages/web/dist) to serve at `/`; unset = no web client (routes outside /v1 are 404) */
  webDir?: string
  /** the VMs whose size this relay may change; unset = none */
  vms?: Vms
}

/** Contract gap filler: the unregister body (relay.ts names the path but no schema). */
export { PushUnregister }

function fail(code: ErrorCode, message: string, details?: unknown): never {
  throw new PrincipiaError(code, message, details === undefined ? {} : { details })
}

type Env = { Variables: { key: string; raw: string } }

export function createRelayApp(opts: RelayAppOptions): Hono<Env> {
  const now = opts.now ?? Date.now
  const { store } = opts
  const app = new Hono<Env>()

  app.onError((err, c) => {
    const e = PrincipiaError.from(err)
    if (e.code === 'internal') console.error('[relay] internal error:', err instanceof Error ? err.message : err)
    if (e.code === 'rate_limited') c.header('retry-after', '60')
    return c.json({ error: e.toJSON() }, ERROR_CODES[e.code].http as 400)
  })
  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'no such route' } }, 404))

  app.get('/v1/health', (c) => c.json({ ok: true, v: RELAY_PROTOCOL, ...(opts.revision ? { rev: opts.revision } : {}) }))

  /** Verify the signed headers over the raw body; stash key + raw body for the handler. */
  const signed = async (c: Context<Env>, next: () => Promise<void>) => {
    const key = c.req.header(RELAY_AUTH_HEADERS.key)
    const at = c.req.header(RELAY_AUTH_HEADERS.at)
    const sig = c.req.header(RELAY_AUTH_HEADERS.sig)
    if (!key || !at || !sig) fail('unauthorized', 'missing X-Principia-Key/At/Sig')
    const atMs = Date.parse(at)
    if (!Number.isFinite(atMs) || Math.abs(now() - atMs) > AUTH_SKEW_MS) fail('unauthorized', 'request time is more than 60s off the relay clock')
    const len = Number(c.req.header('content-length') ?? 0)
    if (len > MAILBOX_MAX_ENVELOPE_BYTES + 4096) fail('too_large', 'body over the size cap')
    const raw = c.req.method === 'GET' ? '' : await c.req.text()
    if (Buffer.byteLength(raw) > MAILBOX_MAX_ENVELOPE_BYTES + 4096) fail('too_large', 'body over the size cap')
    // the signed target is pathname + query (protocol relayAuthTarget), so query parameters are covered too
    const path = relayAuthTarget(new URL(c.req.url))
    if (!verifyDetached(relayAuthString(c.req.method, path, at, sha256Hex(raw)), sig, key)) fail('bad_signature', 'request signature does not verify')
    c.set('key', key)
    c.set('raw', raw)
    await next()
  }

  const parse = <T extends z.ZodType>(schema: T, raw: string): z.infer<T> => {
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      fail('bad_request', 'body is not JSON')
    }
    const r = schema.safeParse(json)
    if (!r.success) fail('invalid_args', 'body does not match the schema', r.error.issues)
    return r.data
  }

  /** A serverId IS the hash of its sign key: the request must be signed by that key (no registry, no first use). */
  const requireServer = async (serverId: string, key: string) => {
    if (serverIdOfKey(key) !== serverId) fail('forbidden', 'this serverId does not belong to this key')
  }

  // ---- push ----

  app.post(RELAY_PATHS.pushRegister, signed, async (c) => {
    const body = parse(PushRegister, c.get('raw'))
    if (!SUPPORTED_PROVIDERS.includes(body.provider)) fail('invalid_args', `provider ${body.provider} is not supported by this relay (apns only)`)
    if (body.provider === 'apns' && !APNS_TOKEN.test(body.token)) fail('invalid_args', 'an apns token is the hex device token')
    await requireServer(body.serverId, c.get('key'))
    await store.putPushToken(body, now())
    return c.json({ ok: true })
  })

  app.post(RELAY_PATHS.pushUnregister, signed, async (c) => {
    const body = parse(PushUnregister, c.get('raw'))
    await requireServer(body.serverId, c.get('key'))
    const removed = await store.deletePushToken(body.serverId, body.deviceId)
    return c.json({ ok: true, removed })
  })

  app.post(RELAY_PATHS.pushSend, signed, async (c) => {
    const body = parse(PushSend, c.get('raw'))
    await requireServer(body.serverId, c.get('key'))
    const target = await store.getPushTarget(body.serverId, body.deviceId)
    if (!target) fail('not_found', 'no push token for this device')
    const t = now()
    const collapse = body.collapse ?? null
    if (collapse && target.lastCollapse === collapse && target.lastSentAt !== null && t - target.lastSentAt < PUSH_COLLAPSE_WINDOW_MS) {
      return c.json({ ok: true, sent: false, reason: 'collapsed' })
    }
    const out = await opts.push({ provider: target.provider, token: target.token, ...(body.badge !== undefined ? { badge: body.badge } : {}) })
    if (out.ok) {
      await store.markPushed(body.serverId, body.deviceId, collapse, t)
      return c.json({ ok: true, sent: true })
    }
    if (out.unregistered) {
      await store.deletePushToken(body.serverId, body.deviceId)
      return c.json({ ok: true, sent: false, reason: 'unregistered' })
    }
    fail('unavailable', `push provider refused: ${out.error}`)
  })

  // ---- mailbox ----

  app.put(RELAY_PATHS.mailbox, signed, async (c) => {
    const raw = c.get('raw')
    if (Buffer.byteLength(raw) > MAILBOX_MAX_ENVELOPE_BYTES) fail('too_large', `an envelope is at most ${MAILBOX_MAX_ENVELOPE_BYTES} bytes`)
    const env = parse(PeerEnvelope, raw)
    if (env.to !== c.req.param('recipient')) fail('bad_request', 'envelope.to does not match the mailbox')
    if (env.from !== c.get('key')) fail('forbidden', 'only the sender may put its envelopes')
    if (!verifyEnvelope(env)) fail('bad_signature', 'envelope signature does not verify')
    const t = now()
    const recent = await store.countRecent(env.from, env.to, t - HOUR_MS)
    if (recent >= MAILBOX_RATE_PER_HOUR) fail('rate_limited', `at most ${MAILBOX_RATE_PER_HOUR} envelopes per hour from one sender to one recipient`)
    const res = await store.putEnvelope(env, t, t + MAILBOX_RETENTION_DAYS * 24 * HOUR_MS)
    return c.json({ ok: true as const, storedUntil: new Date(res.expiresAt).toISOString() })
  })

  app.get(RELAY_PATHS.mailbox, signed, async (c) => {
    const recipient = c.req.param('recipient')
    if (c.get('key') !== recipient) fail('forbidden', 'only the recipient may read its mailbox')
    const after = Number(c.req.query('after') ?? 0)
    const limit = Math.min(Number(c.req.query('limit') ?? MAILBOX_PAGE_MAX), MAILBOX_PAGE_MAX)
    if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1) fail('bad_request', 'after/limit must be non-negative integers')
    const envelopes = await store.pending(recipient, after, limit, now())
    const next = envelopes.length === limit ? envelopes[envelopes.length - 1]!.seq : null
    return c.json({ envelopes, next })
  })

  app.post(RELAY_PATHS.mailboxAck, signed, async (c) => {
    const recipient = c.req.param('recipient')
    if (c.get('key') !== recipient) fail('forbidden', 'only the recipient may ack its mailbox')
    const body = parse(MailboxAck, c.get('raw'))
    const acked = await store.ack(recipient, body.seqs, now())
    return c.json({ ok: true, acked })
  })

  // ---- the server's own VM ----

  const vms = () => opts.vms ?? fail('not_found', 'this relay does not manage VMs')
  app.get(RELAY_PATHS.vm, signed, async (c) => c.json(await vms().status(serverIdOfKey(c.get('key')))))
  app.post(RELAY_PATHS.vmResize, signed, async (c) => c.json(await vms().resize(serverIdOfKey(c.get('key')), parse(VmResize, c.get('raw')).type)))

  // ---- app sign-ins ----

  const answers = new OAuthAnswers(now)
  app.get(OAUTH_CALLBACK_PATH, (c) => {
    const got = oauthAnswerOf(new URL(c.req.url).searchParams)
    if (got) answers.put(got.state, got.answer)
    return c.body(oauthDonePage(!!got), got ? 200 : 400, OAUTH_PAGE_HEADERS)
  })
  app.post(RELAY_PATHS.oauthClaim, signed, (c) => {
    const answer = answers.take(parse(OAuthClaim, c.get('raw')).state, serverIdOfKey(c.get('key')))
    if (answer === 'forbidden') fail('forbidden', 'another server started this sign-in')
    return c.json({ answer })
  })

  // ---- retention ----

  app.get('/v1/cron/purge', async (c) => {
    if (!opts.cronSecret || c.req.header('authorization') !== `Bearer ${opts.cronSecret}`) fail('unauthorized', 'cron only')
    return c.json({ ok: true, purged: await store.purge(now()) })
  })

  // ---- the web client (last: every /v1 route above wins) ----

  if (opts.webDir) serveWeb(app, opts.webDir)

  return app
}
