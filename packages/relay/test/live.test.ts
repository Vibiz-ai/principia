/**
 * The deployed relay, end to end over the internet. Skipped unless RELAY_LIVE_URL is set:
 *   RELAY_LIVE_URL=https://principia-relay-….run.app pnpm --filter @principia/relay exec vitest run test/live.test.ts
 * Uses fresh random identities each run (nothing of a real server or phone), sends no real push (only register /
 * unregister and a send to a device with no token), and acks what it put.
 */
import { describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { MAILBOX_RATE_PER_HOUR, RELAY_AUTH_HEADERS, RELAY_PROTOCOL, TunnelHandshake, type PeerEnvelope } from '@principia/protocol'
import {
  TunnelCipher,
  b64u,
  deriveTunnelKeys,
  fromB64u,
  generateBoxKeyPair,
  generateSignKeyPair,
  helloSigningString,
  openEnvelope,
  relayTicket,
  sealEnvelope,
  serverIdOfKey,
  sha256Hex,
  signDetached,
  signRelayRequest,
  type KeyPair,
} from '../src/crypto.ts'
import { CLOSE } from '../src/tunnel.ts'
import { deviceId, identity } from './helpers.ts'

const BASE = (process.env.RELAY_LIVE_URL ?? '').replace(/\/+$/, '')
const WS_BASE = BASE.replace(/^http/, 'ws')

class Sock {
  readonly ws: WebSocket
  private readonly q: any[] = []
  private w: ((m: any) => void)[] = []
  readonly closed: Promise<{ code: number; reason: string }>
  constructor(url: string) {
    this.ws = new WebSocket(url)
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString())
      const f = this.w.shift()
      if (f) f(m)
      else this.q.push(m)
    })
    this.closed = new Promise((r) => this.ws.on('close', (code, reason) => r({ code, reason: reason.toString() })))
    this.ws.on('error', () => undefined)
  }
  opened() {
    return new Promise<void>((res, rej) => (this.ws.readyState === WebSocket.OPEN ? res() : (this.ws.once('open', () => res()), this.ws.once('error', rej))))
  }
  next(ms = 10_000): Promise<any> {
    if (this.q.length) return Promise.resolve(this.q.shift())
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no message')), ms)
      this.w.push((m) => (clearTimeout(t), res(m)))
    })
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m))
  }
}

async function call(signer: KeyPair, method: string, path: string, body?: unknown, tamper?: (h: Record<string, string>) => void) {
  const raw = body === undefined ? '' : JSON.stringify(body)
  const a = signRelayRequest(signer, method, path, raw)
  const headers: Record<string, string> = { [RELAY_AUTH_HEADERS.key]: a.key, [RELAY_AUTH_HEADERS.at]: a.at, [RELAY_AUTH_HEADERS.sig]: a.sig, 'content-type': 'application/json' }
  tamper?.(headers)
  const res = await fetch(BASE + path, { method, headers, ...(method === 'GET' ? {} : { body: raw }) })
  return { status: res.status, json: (await res.json()) as any }
}

describe.skipIf(!BASE)(`live relay ${BASE}`, () => {
  it('health', async () => {
    const r = await fetch(`${BASE}/v1/health`)
    // rev: the Cloud Run revision serving now (principiad redials when its socket is on an older one)
    expect(await r.json()).toMatchObject({ ok: true, v: RELAY_PROTOCOL, rev: expect.stringMatching(/^principia-relay-/) })
  })

  it('tunnel: a test server and a test phone, E2E encrypted, ticket-gated', async () => {
    const sign = generateSignKeyPair()
    const srvBox = generateBoxKeyPair()
    const devBox = generateBoxKeyPair()
    const serverId = serverIdOfKey(sign.publicKey)
    const dev = deviceId()

    const server = new Sock(`${WS_BASE}/v1/tunnel/server`)
    await server.opened()
    const at = new Date().toISOString()
    server.send({ t: 'hello', v: RELAY_PROTOCOL, serverId, key: sign.publicKey, at, sig: signDetached(helloSigningString(serverId, at), sign) })
    expect(await server.next()).toMatchObject({ t: 'welcome', v: RELAY_PROTOCOL, rev: expect.stringMatching(/^principia-relay-/) })
    const ticket = relayTicket(srvBox, devBox.publicKey, serverId, dev)
    server.send({ t: 'devices', tickets: [{ deviceId: dev, hash: sha256Hex(ticket) }] })

    // a phone without the ticket is closed and the server never hears of it
    const stranger = new Sock(`${WS_BASE}/v1/tunnel/phone?serverId=${serverId}&deviceId=${dev}`)
    await stranger.opened()
    stranger.send({ t: 'auth', ticket: b64u(Buffer.alloc(32, 7)) })
    expect((await stranger.closed).code).toBe(CLOSE.unauthorized)

    const phone = new Sock(`${WS_BASE}/v1/tunnel/phone?serverId=${serverId}&deviceId=${dev}`)
    await phone.opened()
    phone.send({ t: 'auth', ticket: relayTicket(devBox, srvBox.publicKey, serverId, dev) })
    expect(await phone.next()).toEqual({ t: 'ready' })
    const open = await server.next()
    expect(open).toMatchObject({ t: 'open', deviceId: dev })

    const ephC = generateBoxKeyPair()
    phone.send({ t: 'frame', data: b64u(Buffer.from(JSON.stringify({ t: 'hs1', v: 1, deviceId: dev, e: ephC.publicKey }))) })
    const f1 = await server.next()
    const hs1 = TunnelHandshake.parse(JSON.parse(fromB64u(f1.data).toString()))
    if (hs1.t !== 'hs1') throw new Error('hs1')
    const ephS = generateBoxKeyPair()
    server.send({ t: 'frame', conn: open.conn, data: b64u(Buffer.from(JSON.stringify({ t: 'hs2', v: 1, e: ephS.publicKey }))) })
    const hs2 = TunnelHandshake.parse(JSON.parse(fromB64u((await phone.next()).data).toString()))
    if (hs2.t !== 'hs2') throw new Error('hs2')
    const common = { deviceId: dev, serverId, ephC: hs1.e, ephS: hs2.e }
    const pc = new TunnelCipher(deriveTunnelKeys({ ...common, role: 'client', myEph: ephC, myStatic: devBox, theirStatic: srvBox.publicKey }))
    const sc = new TunnelCipher(deriveTunnelKeys({ ...common, role: 'server', myEph: ephS, myStatic: srvBox, theirStatic: devBox.publicKey }))
    phone.send({ t: 'frame', data: pc.encrypt('{"t":"cmd","id":1,"secret":"LIVE-SECRET"}') })
    const got = await server.next()
    expect(fromB64u(got.data).toString('latin1')).not.toContain('LIVE-SECRET')
    expect(sc.decrypt(got.data).toString()).toContain('LIVE-SECRET')
    server.send({ t: 'frame', conn: open.conn, data: sc.encrypt('pong-from-server') })
    expect(pc.decrypt((await phone.next()).data).toString()).toBe('pong-from-server')

    // revoking the device (it leaves the list) closes its conn
    server.send({ t: 'devices', tickets: [] })
    expect((await phone.closed).code).toBe(CLOSE.unauthorized)
    expect(await server.next()).toEqual({ t: 'close', conn: open.conn, reason: 'device no longer allowed' })
    server.ws.close()
  }, 60_000)

  it('push registration (no real push sent) and serverId ownership', async () => {
    const sign = generateSignKeyPair()
    const serverId = serverIdOfKey(sign.publicKey)
    const dev = deviceId()
    const reg = { serverId, deviceId: dev, provider: 'expo', token: 'ExponentPushToken[principia-live-test]' }
    expect((await call(generateSignKeyPair(), 'POST', '/v1/push/register', reg)).status).toBe(403)
    expect((await call(sign, 'POST', '/v1/push/register', reg)).json).toEqual({ ok: true })
    expect((await call(sign, 'POST', '/v1/push/unregister', { serverId, deviceId: dev })).json).toEqual({ ok: true, removed: true })
    // a send to a device with no token never reaches Expo
    expect((await call(sign, 'POST', '/v1/push/send', { serverId, deviceId: dev })).status).toBe(404)
    // a tampered signature
    expect((await call(sign, 'POST', '/v1/push/register', reg, (h) => (h[RELAY_AUTH_HEADERS.sig] = signDetached('x', sign)))).status).toBe(401)
  }, 30_000)

  it('mailbox put/get/ack with signature checks and the per-pair rate limit', async () => {
    const alice = identity()
    const bob = identity()
    const env = (text: string): PeerEnvelope =>
      sealEnvelope({ from: alice, toSign: bob.sign.publicKey, toBox: bob.box.publicKey, payload: { kind: 'request', requestId: 'r', toAgent: 'a', text } })
    const put = (e: PeerEnvelope, signer = alice.sign) => call(signer, 'PUT', `/v1/mailbox/${e.to}`, e)

    const first = env('hello bob')
    expect((await put(first)).status).toBe(200)
    // bad envelope signature, someone else putting alice's envelope, someone else reading bob's mailbox
    expect((await put({ ...env('x'), sig: signDetached('forged', alice.sign) })).status).toBe(401)
    expect((await put(env('y'), bob.sign)).status).toBe(403)
    expect((await call(alice.sign, 'GET', `/v1/mailbox/${bob.sign.publicKey}`)).status).toBe(403)

    const g = await call(bob.sign, 'GET', `/v1/mailbox/${bob.sign.publicKey}`)
    expect(g.status).toBe(200)
    expect(g.json.envelopes).toHaveLength(1)
    expect(openEnvelope(g.json.envelopes[0].envelope, bob)).toMatchObject({ text: 'hello bob' })
    expect((await call(bob.sign, 'POST', `/v1/mailbox/${bob.sign.publicKey}/ack`, { seqs: [g.json.envelopes[0].seq] })).json).toEqual({ ok: true, acked: 1 })
    expect((await call(bob.sign, 'GET', `/v1/mailbox/${bob.sign.publicKey}`)).json.envelopes).toEqual([])

    // rate: 120 per hour per sender -> recipient (the first one counts too)
    const statuses: number[] = []
    for (let i = 1; i < MAILBOX_RATE_PER_HOUR; i += 20) {
      const batch = Array.from({ length: Math.min(20, MAILBOX_RATE_PER_HOUR - i) }, (_, k) => put(env(`n${i + k}`)))
      for (const r of await Promise.all(batch)) statuses.push(r.status)
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(MAILBOX_RATE_PER_HOUR - 1)
    const over = await put(env('one too many'))
    expect(over.status).toBe(429)
    expect(over.json.error.code).toBe('rate_limited')

    // clean up: ack everything bob holds
    for (;;) {
      const p = await call(bob.sign, 'GET', `/v1/mailbox/${bob.sign.publicKey}`)
      if (!p.json.envelopes.length) break
      await call(bob.sign, 'POST', `/v1/mailbox/${bob.sign.publicKey}/ack`, { seqs: p.json.envelopes.map((e: any) => e.seq) })
    }
  }, 120_000)
})
