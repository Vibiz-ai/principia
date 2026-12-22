import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { RELAY_PROTOCOL, TunnelHandshake, TunnelInner, type RelayToServerMsg } from '@principia/protocol'
import {
  TunnelCipher,
  b64u,
  deriveTunnelKeys,
  fromB64u,
  generateBoxKeyPair,
  generateSignKeyPair,
  helloSigningString,
  relayTicket,
  sha256Hex,
  signDetached,
  type KeyPair,
  serverIdOfKey,
} from '../src/crypto.ts'
import { startRelay, type RunningRelay } from '../src/server.ts'
import type { RelayStore } from '../src/store.ts'
import { CLOSE } from '../src/tunnel.ts'
import { deviceId, makeStore, BACKENDS } from './helpers.ts'

/** A WS client that queues every message so tests can await them in order. */
class Client {
  readonly ws: WebSocket
  private readonly queue: unknown[] = []
  private waiters: ((m: unknown) => void)[] = []
  readonly closed: Promise<{ code: number; reason: string }>
  constructor(url: string) {
    this.ws = new WebSocket(url)
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString())
      const w = this.waiters.shift()
      if (w) w(m)
      else this.queue.push(m)
    })
    this.closed = new Promise((resolve) => this.ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })))
  }
  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) return resolve()
      this.ws.once('open', () => resolve())
      this.ws.once('error', reject)
    })
  }
  next<T = any>(): Promise<T> {
    if (this.queue.length) return Promise.resolve(this.queue.shift() as T)
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no message within 3s')), 3000)
      this.waiters.push((m) => (clearTimeout(t), resolve(m as T)))
    })
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m))
  }
  close() {
    this.ws.close()
  }
}

describe('tunnel splicing through a running relay', () => {
  let store: RelayStore
  let relay: RunningRelay
  let clients: Client[]
  let serverId = ''
  let serverSign: KeyPair

  beforeEach(async () => {
    store = await makeStore(BACKENDS[0].make)
    relay = await startRelay({ store, push: async () => ({ ok: true }) })
    clients = []
    serverSign = generateSignKeyPair()
    serverId = serverIdOfKey(serverSign.publicKey)
  })
  afterEach(async () => {
    for (const c of clients) c.ws.terminate()
    await relay.close()
    await store.db.close()
  })

  const url = (path: string) => `ws://127.0.0.1:${relay.port}${path}`
  const client = (path: string) => {
    const c = new Client(url(path))
    clients.push(c)
    return c
  }
  const hello = (key: KeyPair = serverSign, at = new Date().toISOString(), id = serverId) => ({
    t: 'hello',
    v: RELAY_PROTOCOL,
    serverId: id,
    key: key.publicKey,
    at,
    sig: signDetached(helloSigningString(id, at), key),
  })
  async function connectServer(key: KeyPair = serverSign) {
    const s = client('/v1/tunnel/server')
    await s.opened()
    s.send(hello(key))
    expect(await s.next()).toEqual({ t: 'welcome', v: RELAY_PROTOCOL })
    return s
  }
  const phonePath = (dev: string, id = serverId) => `/v1/tunnel/phone?serverId=${id}&deviceId=${dev}`
  /** each test device's relay ticket (random here: the relay only checks its hash) */
  const tickets = new Map<string, string>()
  const ticketOf = (dev: string) => {
    if (!tickets.has(dev)) tickets.set(dev, b64u(Buffer.from(dev.padEnd(32, 'x'))))
    return tickets.get(dev)!
  }
  /** the server tells the relay which devices may have a slot */
  const allow = (server: Client, devs: string[]) => server.send({ t: 'devices', tickets: devs.map((d) => ({ deviceId: d, hash: sha256Hex(ticketOf(d)) })) })
  /** a phone that proves its ticket (the server must have allowed it) */
  async function phone(dev: string, ticket = ticketOf(dev)) {
    const p = client(phonePath(dev))
    await p.opened()
    p.send({ t: 'auth', ticket })
    return p
  }
  async function ready(p: Client) {
    expect(await p.next()).toEqual({ t: 'ready' })
    return p
  }

  it('splices an end-to-end encrypted session; the relay only ever carries ciphertext', async () => {
    const srvStatic = generateBoxKeyPair()
    const devStatic = generateBoxKeyPair()
    const dev = deviceId()
    const server = await connectServer()
    // the ticket both ends derive from the pairing keys (protocol relay.ts); the relay sees only its hash
    const ticket = relayTicket(devStatic, srvStatic.publicKey, serverId, dev)
    expect(relayTicket(srvStatic, devStatic.publicKey, serverId, dev)).toBe(ticket)
    tickets.set(dev, ticket)
    allow(server, [dev])

    const phoneC = await ready(await phone(dev))
    const open = await server.next<Extract<RelayToServerMsg, { t: 'open' }>>()
    expect(open).toMatchObject({ t: 'open', deviceId: dev })

    // handshake: plaintext hs1/hs2 carrying only ephemeral public keys
    const ephC = generateBoxKeyPair()
    phoneC.send({ t: 'frame', data: b64u(Buffer.from(JSON.stringify({ t: 'hs1', v: 1, deviceId: dev, e: ephC.publicKey }))) })
    const hs1Frame = await server.next()
    expect(hs1Frame).toMatchObject({ t: 'frame', conn: open.conn })
    const hs1 = TunnelHandshake.parse(JSON.parse(fromB64u(hs1Frame.data).toString()))
    if (hs1.t !== 'hs1') throw new Error('expected hs1')
    const ephS = generateBoxKeyPair()
    server.send({ t: 'frame', conn: open.conn, data: b64u(Buffer.from(JSON.stringify({ t: 'hs2', v: 1, e: ephS.publicKey }))) })
    const hs2 = TunnelHandshake.parse(JSON.parse(fromB64u((await phoneC.next()).data).toString()))
    if (hs2.t !== 'hs2') throw new Error('expected hs2')

    const common = { deviceId: dev, serverId, ephC: hs1.e, ephS: hs2.e }
    const phoneCipher = new TunnelCipher(deriveTunnelKeys({ ...common, role: 'client', myEph: ephC, myStatic: devStatic, theirStatic: srvStatic.publicKey }))
    const serverCipher = new TunnelCipher(deriveTunnelKeys({ ...common, role: 'server', myEph: ephS, myStatic: srvStatic, theirStatic: devStatic.publicKey }))

    // a command inside the tunnel
    const secret = 'deploy-the-thing-with-token-SUPERSECRET'
    const cmd: TunnelInner = { t: 'cmd', id: 1, req: { cmd: 'status', args: { note: secret }, idempotencyKey: 'idem-key-0001', wait: false } as never }
    phoneC.send({ t: 'frame', data: phoneCipher.encrypt(JSON.stringify(cmd)) })
    const atServer = await server.next()
    // what crossed the relay: opaque, no plaintext, no recognisable JSON
    expect(atServer.t).toBe('frame')
    const wire = fromB64u(atServer.data).toString('latin1')
    expect(wire).not.toContain(secret)
    expect(wire).not.toContain('"cmd"')
    expect(JSON.parse(serverCipher.decrypt(atServer.data).toString())).toEqual(cmd)

    // and the answer back
    const res = { t: 'cmd.res', id: 1, res: { status: 'ok', result: { up: true } } }
    server.send({ t: 'frame', conn: open.conn, data: serverCipher.encrypt(JSON.stringify(res)) })
    const back = await phoneC.next()
    expect(JSON.parse(phoneCipher.decrypt(back.data).toString())).toEqual(res)

    // a frame the relay dropped (or reordered) is detected: the next one fails the counter check
    phoneCipher.encrypt('dropped in the middle')
    expect(() => serverCipher.decrypt(phoneCipher.encrypt('after the gap'))).toThrow(/out of order/)
  })

  it('routes several phones to the right conn and tells the server when one leaves', async () => {
    const server = await connectServer()
    const [da, db] = [deviceId(), deviceId()]
    allow(server, [da, db])
    const a = await ready(await phone(da))
    const oa = await server.next()
    const b = await ready(await phone(db))
    const ob = await server.next()
    expect(oa.conn).not.toBe(ob.conn)

    server.send({ t: 'frame', conn: ob.conn, data: 'Zm9y' })
    expect(await b.next()).toEqual({ t: 'frame', data: 'Zm9y' })
    a.send({ t: 'frame', data: 'YQ' })
    expect(await server.next()).toEqual({ t: 'frame', conn: oa.conn, data: 'YQ' })

    a.close()
    expect(await server.next()).toEqual({ t: 'close', conn: oa.conn })

    server.send({ t: 'close', conn: ob.conn, reason: 'handshake failed' })
    expect((await b.closed).code).toBe(CLOSE.closedByServer)
    expect(relay.hub.stats()).toEqual([{ serverId, phones: 0 }])

    server.send({ t: 'ping' })
    expect(await server.next()).toEqual({ t: 'pong' })
  })

  it('a phone whose server is not connected is told offline', async () => {
    const p = client(phonePath(deviceId()))
    expect(await p.next()).toEqual({ t: 'offline' })
    expect((await p.closed).code).toBe(CLOSE.offline)
  })

  it('phones learn when their server goes away', async () => {
    const server = await connectServer()
    const dev = deviceId()
    allow(server, [dev])
    const p = await ready(await phone(dev))
    await server.next()
    server.close()
    expect(await p.next()).toEqual({ t: 'offline' })
    expect((await p.closed).code).toBe(CLOSE.offline)
  })

  it('refuses bad hellos: wrong signature, stale time, frames before hello, a key not bound to the serverId', async () => {
    const forged = client('/v1/tunnel/server')
    await forged.opened()
    forged.send({ ...hello(), sig: signDetached('nope', serverSign) })
    expect((await forged.closed).code).toBe(CLOSE.policy)

    const stale = client('/v1/tunnel/server')
    await stale.opened()
    stale.send(hello(serverSign, new Date(Date.now() - 120_000).toISOString()))
    expect((await stale.closed).code).toBe(CLOSE.policy)

    const eager = client('/v1/tunnel/server')
    await eager.opened()
    eager.send({ t: 'frame', conn: 'x', data: 'YQ' })
    expect((await eager.closed).code).toBe(CLOSE.policy)

    // a squatter cannot claim the victim's serverId first: the id is the hash of the victim's key
    const squatter = client('/v1/tunnel/server')
    await squatter.opened()
    squatter.send(hello(generateSignKeyPair()))
    expect((await squatter.closed).code).toBe(CLOSE.policy)
    await connectServer()
  })

  it('a reconnecting server replaces its old socket', async () => {
    const first = await connectServer()
    const second = await connectServer()
    expect((await first.closed).code).toBe(CLOSE.replaced)
    const dev = deviceId()
    allow(second, [dev])
    await ready(await phone(dev))
    expect(await second.next()).toMatchObject({ t: 'open' })
    expect(relay.hub.stats()).toEqual([{ serverId, phones: 1 }])
  })

  it('a stranger cannot fill a server’s phone slots: per-address cap and a handshake timeout', async () => {
    await relay.close()
    relay = await startRelay({ store, push: async () => ({ ok: true }), maxPhonesPerIp: 2, phoneHandshakeMs: 300 })
    const server = await connectServer()
    const devs = [deviceId(), deviceId(), deviceId()]
    allow(server, devs)
    const a = await ready(await phone(devs[0]!))
    const openA = await server.next<Extract<RelayToServerMsg, { t: 'open' }>>()
    await ready(await phone(devs[1]!))
    await server.next()
    // a third from the same address is refused at once
    const c = await phone(devs[2]!)
    expect((await c.closed).code).toBe(CLOSE.tryLater)
    expect(relay.hub.stats()[0]!.phones).toBe(2)
    // the server answers a's handshake; b never gets an answer and loses its slot
    server.send({ t: 'frame', conn: openA.conn, data: 'YQ' })
    expect(await a.next()).toEqual({ t: 'frame', data: 'YQ' })
    await new Promise((r) => setTimeout(r, 500))
    expect(relay.hub.stats()[0]!.phones).toBe(1)
  })

  it('phones must prove a relay ticket before they get a slot; the server never hears of the others', async () => {
    await relay.close()
    relay = await startRelay({ store, push: async () => ({ ok: true }), phoneAuthMs: 300 })
    const server = await connectServer()
    const good = deviceId()
    allow(server, [good])

    // an unknown device, a wrong ticket, frames before auth, and silence: all closed, none reach the server
    const unknown = await phone(deviceId())
    expect((await unknown.closed).code).toBe(CLOSE.unauthorized)
    const wrong = await phone(good, b64u(Buffer.from('not-the-ticket-not-the-ticket-xx')))
    expect((await wrong.closed).code).toBe(CLOSE.unauthorized)
    const eager = client(phonePath(good))
    await eager.opened()
    eager.send({ t: 'frame', data: 'YQ' })
    expect((await eager.closed).code).toBe(CLOSE.unauthorized)
    const silent = client(phonePath(good))
    await silent.opened()
    expect((await silent.closed).code).toBe(CLOSE.unauthorized)
    expect(relay.hub.stats()).toEqual([{ serverId, phones: 0 }])

    // the real device gets in; the first message the server sees is its open
    const p = await ready(await phone(good))
    const opened = await server.next()
    expect(opened).toMatchObject({ t: 'open', deviceId: good })
    // revoked (gone from the list): its open conn is closed at once and the server is told
    allow(server, [])
    expect((await p.closed).code).toBe(CLOSE.unauthorized)
    expect(await server.next()).toEqual({ t: 'close', conn: opened.conn, reason: 'device no longer allowed' })
    expect(relay.hub.stats()).toEqual([{ serverId, phones: 0 }])
  })

  it('caps phones still proving their ticket per address, without touching server slots', async () => {
    await relay.close()
    relay = await startRelay({ store, push: async () => ({ ok: true }), maxPendingPerIp: 2, phoneAuthMs: 2000 })
    await connectServer()
    const a = client(phonePath(deviceId()))
    const b = client(phonePath(deviceId()))
    await Promise.all([a.opened(), b.opened()])
    const c = client(phonePath(deviceId()))
    expect((await c.closed).code).toBe(CLOSE.tryLater)
    expect(relay.hub.stats()).toEqual([{ serverId, phones: 0 }])
  })

  it('rejects phones without a valid deviceId and unknown paths', async () => {
    const p = client(`/v1/tunnel/phone?serverId=${serverId}&deviceId=nope`)
    expect((await p.closed).code).toBe(CLOSE.policy)
    const bad = new WebSocket(url('/v1/elsewhere'))
    const err = await new Promise<string>((resolve) => bad.on('error', (e) => resolve(e.message)))
    expect(err).toMatch(/404/)
  })

  it('serves the HTTP API on the same port', async () => {
    const r = await fetch(`http://127.0.0.1:${relay.port}/v1/health`)
    expect(await r.json()).toEqual({ ok: true, v: RELAY_PROTOCOL })
  })
})
