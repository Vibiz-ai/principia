import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import http2 from 'node:http2'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { APNS_JWT_TTL_MS, APNS_ORIGINS, apnsConfigFromEnv, apnsPayload, apnsSender, http2Transport, type ApnsConfig, type ApnsTransport } from '../src/apns.ts'
import { PUSH_BODY, PUSH_TITLE } from '../src/push.ts'

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const P8 = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
const TOKEN = 'ab'.repeat(32)
const config = (over: Partial<ApnsConfig> = {}): ApnsConfig => ({ keyP8: P8, keyId: 'KEY1234567', teamId: '49N6AJM729', topic: 'ai.vibiz.principia.v2dev', env: 'sandbox', ...over })

interface Call {
  origin: string
  path: string
  headers: Record<string, string>
  body: string
}
/** A fake HTTP/2 layer: answers per origin from a script; records every request. */
function fake(answer: (c: Call) => { status: number; reason?: string } | Error) {
  const calls: Call[] = []
  const transport: ApnsTransport = {
    async post(origin, path, headers, body) {
      const c = { origin, path, headers, body }
      calls.push(c)
      const a = answer(c)
      if (a instanceof Error) throw a
      return { status: a.status, body: a.reason ? JSON.stringify({ reason: a.reason }) : '' }
    },
  }
  return { calls, transport }
}

const b64json = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))

describe('apns sender', () => {
  it('signs an ES256 provider token that the public key verifies, and sends only the fixed content', async () => {
    const f = fake(() => ({ status: 200 }))
    const send = apnsSender({ config: config(), transport: f.transport, now: () => 1_700_000_000_000 })
    expect(await send({ provider: 'apns', token: TOKEN, badge: 4 })).toEqual({ ok: true })
    const c = f.calls[0]!
    expect(c.origin).toBe(APNS_ORIGINS.sandbox)
    expect(c.path).toBe(`/3/device/${TOKEN}`)
    expect(c.headers).toMatchObject({ 'apns-topic': 'ai.vibiz.principia.v2dev', 'apns-push-type': 'alert', 'apns-priority': '10' })
    expect(Object.keys(c.headers).sort()).toEqual(['apns-priority', 'apns-push-type', 'apns-topic', 'authorization'])

    const jwt = c.headers.authorization!.replace(/^bearer /, '')
    const [h, p, s] = jwt.split('.')
    expect(b64json(h!)).toEqual({ alg: 'ES256', kid: 'KEY1234567' })
    expect(b64json(p!)).toEqual({ iss: '49N6AJM729', iat: 1_700_000_000 })
    const pub = createPublicKey(publicKey.export({ format: 'pem', type: 'spki' }))
    expect(Buffer.from(s!, 'base64url')).toHaveLength(64)
    expect(verify('sha256', Buffer.from(`${h}.${p}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url'))).toBe(true)

    expect(JSON.parse(c.body)).toEqual({ aps: { alert: { title: PUSH_TITLE, body: PUSH_BODY }, sound: 'default', badge: 4 } })
    expect(apnsPayload()).toEqual({ aps: { alert: { title: 'Principia', body: 'Something needs you' }, sound: 'default' } })
  })

  it('reuses the provider token and refreshes it before it gets old', async () => {
    let t = 1_700_000_000_000
    const f = fake(() => ({ status: 200 }))
    const send = apnsSender({ config: config(), transport: f.transport, now: () => t })
    await send({ provider: 'apns', token: TOKEN })
    t += 10 * 60_000
    await send({ provider: 'apns', token: TOKEN })
    t += APNS_JWT_TTL_MS
    await send({ provider: 'apns', token: TOKEN })
    const auths = f.calls.map((c) => c.headers.authorization)
    expect(auths[0]).toBe(auths[1])
    expect(auths[2]).not.toBe(auths[1])
    expect(APNS_JWT_TTL_MS).toBeLessThan(50 * 60_000)
  })

  it('on BadDeviceToken tries the other environment and remembers the one that worked', async () => {
    const f = fake((c) => (c.origin === APNS_ORIGINS.production ? { status: 400, reason: 'BadDeviceToken' } : { status: 200 }))
    const send = apnsSender({ config: config({ env: 'production' }), transport: f.transport })
    expect(await send({ provider: 'apns', token: TOKEN })).toEqual({ ok: true })
    expect(f.calls.map((c) => c.origin)).toEqual([APNS_ORIGINS.production, APNS_ORIGINS.sandbox])
    expect(await send({ provider: 'apns', token: TOKEN })).toEqual({ ok: true })
    expect(f.calls.map((c) => c.origin)).toEqual([APNS_ORIGINS.production, APNS_ORIGINS.sandbox, APNS_ORIGINS.sandbox])
  })

  it('410 Unregistered, or BadDeviceToken in both environments, is unregistered', async () => {
    const gone = fake(() => ({ status: 410, reason: 'Unregistered' }))
    expect(await apnsSender({ config: config(), transport: gone.transport })({ provider: 'apns', token: TOKEN })).toEqual({
      ok: false,
      unregistered: true,
      error: 'Unregistered',
    })
    expect(gone.calls).toHaveLength(1)

    const bad = fake(() => ({ status: 400, reason: 'BadDeviceToken' }))
    expect(await apnsSender({ config: config(), transport: bad.transport })({ provider: 'apns', token: TOKEN })).toEqual({
      ok: false,
      unregistered: true,
      error: 'BadDeviceToken',
    })
    expect(bad.calls.map((c) => c.origin)).toEqual([APNS_ORIGINS.sandbox, APNS_ORIGINS.production])
  })

  it('other failures keep the token; an expired provider token is minted again once', async () => {
    const busy = fake(() => ({ status: 429, reason: 'TooManyRequests' }))
    expect(await apnsSender({ config: config(), transport: busy.transport })({ provider: 'apns', token: TOKEN })).toEqual({
      ok: false,
      unregistered: false,
      error: 'apns sandbox http 429 TooManyRequests',
    })
    const down = fake(() => new Error('ECONNRESET'))
    expect(await apnsSender({ config: config(), transport: down.transport })({ provider: 'apns', token: TOKEN })).toMatchObject({ ok: false, unregistered: false })

    let t = 1_700_000_000_000
    let n = 0
    const exp = fake(() => (n++ === 0 ? { status: 403, reason: 'ExpiredProviderToken' } : { status: 200 }))
    const send = apnsSender({ config: config(), transport: exp.transport, now: () => (t += 1000) })
    expect(await send({ provider: 'apns', token: TOKEN })).toEqual({ ok: true })
    expect(exp.calls).toHaveLength(2)
    expect(exp.calls[0]!.headers.authorization).not.toBe(exp.calls[1]!.headers.authorization)
  })

  it('without a key it fails softly, says why once, and never logs the key or a token', async () => {
    const logs: string[] = []
    const f = fake(() => ({ status: 200 }))
    const send = apnsSender({ config: config({ keyP8: undefined }), transport: f.transport, log: (m) => logs.push(m) })
    const out = await send({ provider: 'apns', token: TOKEN })
    expect(out).toMatchObject({ ok: false, unregistered: false })
    expect(f.calls).toHaveLength(0)
    expect(logs.join('\n')).toContain('APNS_KEY_P8 unset')

    const garbled = apnsSender({ config: config({ keyP8: 'not a key' }), transport: f.transport, log: (m) => logs.push(m) })
    expect(await garbled({ provider: 'apns', token: TOKEN })).toMatchObject({ ok: false, unregistered: false })

    const ok = apnsSender({ config: config(), transport: fake(() => ({ status: 400, reason: 'BadDeviceToken' })).transport, log: (m) => logs.push(m) })
    await ok({ provider: 'apns', token: TOKEN })
    const all = logs.join('\n')
    expect(all).not.toContain(TOKEN)
    expect(all).not.toContain('PRIVATE KEY')
    expect(all).not.toContain(P8.split('\n')[1]!)
  })

  it('reads its config from env with the defaults', () => {
    expect(apnsConfigFromEnv({})).toEqual({ teamId: '49N6AJM729', topic: 'ai.vibiz.principia.v2dev', env: 'sandbox' })
    expect(apnsConfigFromEnv({ APNS_KEY_P8: P8, APNS_KEY_ID: ' K1 ', APNS_ENV: 'production', APNS_TOPIC: 'x.y' })).toEqual({
      keyP8: P8,
      keyId: 'K1',
      teamId: '49N6AJM729',
      topic: 'x.y',
      env: 'production',
    })
  })
})

describe('http2 transport', () => {
  it('posts over one reused HTTP/2 session and returns status and body (local h2c server, no network)', async () => {
    const seen: Array<{ path: string; topic: string; body: string; session: unknown }> = []
    const srv = http2.createServer()
    srv.on('stream', (stream, headers) => {
      let body = ''
      stream.on('data', (c) => (body += c))
      stream.on('end', () => {
        seen.push({ path: String(headers[':path']), topic: String(headers['apns-topic']), body, session: stream.session })
        stream.respond({ ':status': body.includes('gone') ? 410 : 200 })
        stream.end(body.includes('gone') ? JSON.stringify({ reason: 'Unregistered' }) : '')
      })
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
    const t = http2Transport()
    try {
      expect(await t.post(origin, '/3/device/ab', { 'apns-topic': 'x' }, '{"a":1}')).toEqual({ status: 200, body: '' })
      expect(await t.post(origin, '/3/device/cd', { 'apns-topic': 'x' }, 'gone')).toEqual({ status: 410, body: '{"reason":"Unregistered"}' })
      expect(seen.map((s) => [s.path, s.topic, s.body])).toEqual([
        ['/3/device/ab', 'x', '{"a":1}'],
        ['/3/device/cd', 'x', 'gone'],
      ])
      expect(seen[0]!.session).toBe(seen[1]!.session)
    } finally {
      t.close?.()
      await new Promise((r) => srv.close(r))
    }
  })
})
