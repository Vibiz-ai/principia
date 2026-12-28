/**
 * The web client through the relay, against a relay + principiad stand-in that does the real server-side crypto:
 * pairing through the tunnel (pair ticket, hs1 carrying the new key, device.pair.complete encrypted), the stored
 * session, commands and the event stream inside the tunnel, and which host served the page.
 */
import { newId, TunnelInner, type CmdResponse, type PairingQr } from '@principia/protocol'
import { fromB64u, fromUtf8, toB64u, utf8 } from '@principia/link/b64u'
import { boxPublicKeyOf, FrameCipher, generateBoxKeyPair, guestBoxSecret, pairTicket, relayTicket, serverTunnelKeys, type KeyPair } from '@principia/link/crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pairBrowser, pairBrowserViaRelay } from '../src/lib/pairing.ts'
import { createGuestRelayClient, createRelayClient, createUnpairedRelayClient, detectHost, loadRelaySession, type KeyValueStore } from '../src/lib/relay.ts'
import { parseGuestLink } from '../src/lib/guest.ts'
import { agent, routine, T } from './fixtures.ts'

const meta = (cmd: string) => ({ cmd, requestId: newId('request'), protocol: '2.0', replayed: false, durationMs: 1 })
const until = async (what: string, f: () => unknown) => {
  for (let i = 0; i < 200; i++) {
    if (f()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`timed out: ${what}`)
}

function memStore(): KeyValueStore & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) }
}

/** A relay + principiad stand-in. The fake socket class is what `new WebSocket(url)` makes. */
function fakeRelay(o: { serverId: string; serverStatic: KeyPair; answer: (inner: TunnelInner, clientStatic: Uint8Array) => TunnelInner | null }) {
  const st = { urls: [] as string[], tickets: [] as string[], hs1: [] as any[], seen: [] as TunnelInner[], raw: [] as string[] }
  class FakeSocket {
    onopen: ((ev: unknown) => void) | null = null
    onmessage: ((ev: { data: unknown }) => void) | null = null
    onclose: ((ev: { code?: number; reason?: string }) => void) | null = null
    onerror: ((ev: unknown) => void) | null = null
    readyState = 0
    private rx: FrameCipher | null = null
    private tx: FrameCipher | null = null
    private clientStatic: Uint8Array | null = null
    constructor(url: string) {
      st.urls.push(url)
      setTimeout(() => {
        this.readyState = 1
        this.onopen?.({})
      }, 0)
    }
    private deliver(m: unknown) {
      setTimeout(() => this.onmessage?.({ data: JSON.stringify(m) }), 0)
    }
    send(data: string) {
      const msg = JSON.parse(data) as { t: string; data?: string; ticket?: string }
      if (msg.t === 'auth') return void st.tickets.push(msg.ticket!)
      if (msg.t !== 'frame') return
      st.raw.push(msg.data!)
      if (!this.rx) {
        const hs1 = JSON.parse(fromUtf8(fromB64u(msg.data!))) as { deviceId: string; e: string; s?: string }
        st.hs1.push(hs1)
        // a pairing handshake brings the new key; a paired device's is known (the test passes it via answer)
        this.clientStatic = hs1.s ? fromB64u(hs1.s) : known.clientStatic!
        const eph = generateBoxKeyPair()
        const keys = serverTunnelKeys({ deviceId: hs1.deviceId, serverId: o.serverId, eph, clientEphPublic: fromB64u(hs1.e), staticSecret: o.serverStatic.secret, clientStaticPublic: this.clientStatic })
        this.rx = new FrameCipher(keys.c2s)
        this.tx = new FrameCipher(keys.s2c)
        return this.deliver({ t: 'frame', data: toB64u(utf8(JSON.stringify({ t: 'hs2', v: 1, e: toB64u(eph.publicKey) }))) })
      }
      const inner = TunnelInner.parse(JSON.parse(fromUtf8(this.rx.open(fromB64u(msg.data!)))))
      st.seen.push(inner)
      const reply = o.answer(inner, this.clientStatic!)
      if (reply) this.push(reply)
    }
    push(inner: TunnelInner) {
      this.deliver({ t: 'frame', data: toB64u(this.tx!.seal(utf8(JSON.stringify(inner)))) })
    }
    close() {
      this.readyState = 3
      sockets.delete(this)
    }
  }
  const sockets = new Set<FakeSocket>()
  const known: { clientStatic: Uint8Array | null } = { clientStatic: null }
  const WS = class extends FakeSocket {
    constructor(url: string) {
      super(url)
      sockets.add(this)
    }
  }
  return { st, known, sockets, WebSocket: WS as unknown as typeof WebSocket }
}

function pairingLink(qr: PairingQr): string {
  return `principia://pair?d=${toB64u(utf8(JSON.stringify(qr)))}`
}

function setupQr() {
  const serverStatic = generateBoxKeyPair()
  const serverId = 'srv-web-1'
  const deviceId = newId('device')
  const qr: PairingQr = {
    v: 1,
    serverId,
    serverName: 'principia',
    serverSignPublicKey: 'A'.repeat(43),
    serverBoxPublicKey: toB64u(serverStatic.publicKey),
    relayUrl: 'https://relay.example',
    tailnetUrl: null,
    pairingId: newId('pairing'),
    deviceId,
    secret: 'S'.repeat(43),
    expiresAt: '2099-01-01T00:00:00.000Z',
  }
  return { serverStatic, serverId, deviceId, qr }
}

const pairAnswer = (deviceId: string) => (inner: TunnelInner) => {
  if (inner.t !== 'cmd' || inner.req.cmd !== 'device.pair.complete') return null
  const a = inner.req.args as any
  const device = { id: deviceId, name: a.name, platform: a.platform, signPublicKey: a.signPublicKey, boxPublicKey: a.boxPublicKey, pushRegistered: false, pairedAt: T, lastSeenAt: null, revokedAt: null }
  return { t: 'cmd.res' as const, id: inner.id, res: { status: 'ok', result: { device, token: 'tok_web_0123456789abcdefghijklmnopqrstuv' }, meta: meta('device.pair.complete') } as CmdResponse }
}

afterEach(() => vi.unstubAllGlobals())

describe('pairing a browser through the relay', () => {
  it('pairs as a web device inside the tunnel and stores only the tunnel key', async () => {
    const { serverStatic, serverId, deviceId, qr } = setupQr()
    const relay = fakeRelay({ serverId, serverStatic, answer: pairAnswer(deviceId) })
    const storage = memStore()
    const r = await pairBrowserViaRelay(pairingLink(qr), 'Mac Safari', { relayUrl: 'https://relay.example/', storage, WebSocket: relay.WebSocket })

    expect(r.device.id).toBe(deviceId)
    expect(r.token).toBe('tok_web_0123456789abcdefghijklmnopqrstuv')
    expect(relay.st.urls[0]).toBe(`wss://relay.example/v1/tunnel/phone?serverId=${serverId}&deviceId=${deviceId}`)
    // the relay got the pairing ticket (from the one-time secret), never the secret itself
    expect(relay.st.tickets).toEqual([pairTicket({ serverId, deviceId, secret: qr.secret })])
    for (const f of relay.st.raw) expect(fromUtf8(fromB64u(f))).not.toContain(qr.secret)
    // device.pair.complete ran inside the tunnel with the key the handshake carried
    const cmd = relay.st.seen[0] as Extract<TunnelInner, { t: 'cmd' }>
    expect(cmd.req.cmd).toBe('device.pair.complete')
    expect(cmd.req.args).toMatchObject({ platform: 'web', name: 'Mac Safari', pairingId: qr.pairingId, boxPublicKey: relay.st.hs1[0].s })

    const s = loadRelaySession(storage)!
    expect(s).toMatchObject({ v: 1, relayUrl: 'https://relay.example', serverId, deviceId, serverBoxPublicKey: qr.serverBoxPublicKey })
    expect(toB64u(boxPublicKeyOf(fromB64u(s.boxSecret)))).toBe((cmd.req.args as any).boxPublicKey)
    // no signing secret and no token are kept: this browser can never make a presence proof
    const stored = storage.map.get('principia.relay')!
    expect(Object.keys(JSON.parse(stored)).sort()).toEqual(['boxSecret', 'deviceId', 'deviceName', 'pairedAt', 'relayUrl', 'serverBoxPublicKey', 'serverId', 'serverName', 'serverSignPublicKey', 'v'])
    expect(stored).not.toContain('tok_web_0123456789abcdefghijklmnopqrstuv')
    await until('pairing tunnel closed', () => relay.sockets.size === 0)
  })

  it('pairBrowser routes a relay-served client through the relay (the Connect screen needs no change)', async () => {
    const { serverStatic, serverId, deviceId, qr } = setupQr()
    const relay = fakeRelay({ serverId, serverStatic, answer: pairAnswer(deviceId) })
    vi.stubGlobal('WebSocket', relay.WebSocket)
    const storage = memStore()
    vi.stubGlobal('localStorage', storage)
    const r = await pairBrowser(createUnpairedRelayClient('https://relay.served.example'), pairingLink(qr), 'Browser')
    expect(r.token).toBe('tok_web_0123456789abcdefghijklmnopqrstuv')
    expect(relay.st.urls[0]).toMatch(/^wss:\/\/relay\.served\.example\/v1\/tunnel\/phone\?/)
    expect(loadRelaySession(storage)?.relayUrl).toBe('https://relay.served.example')
  })

  it('refuses a link that cannot pair through the relay', async () => {
    const { qr } = setupQr()
    const { deviceId: _drop, ...old } = qr
    await expect(pairBrowserViaRelay(pairingLink(old as PairingQr), 'x', { storage: memStore() })).rejects.toThrow(/cannot pair through the relay/)
  })
})

describe('the relay client', () => {
  it('runs commands and the event stream inside the tunnel with the paired key', async () => {
    const { serverStatic, serverId, deviceId, qr } = setupQr()
    const pairRelay = fakeRelay({ serverId, serverStatic, answer: pairAnswer(deviceId) })
    const storage = memStore()
    const { session } = await pairBrowserViaRelay(pairingLink(qr), 'Browser', { storage, WebSocket: pairRelay.WebSocket })

    let srvSock: { push(i: TunnelInner): void } | null = null
    const relay = fakeRelay({
      serverId,
      serverStatic,
      answer: (inner) => {
        if (inner.t === 'cmd') return { t: 'cmd.res', id: inner.id, res: { status: 'ok', result: { items: [routine()] }, meta: meta(inner.req.cmd) } as CmdResponse }
        if (inner.t === 'stream.c' && inner.msg.t === 'hello') return { t: 'stream.s', msg: { t: 'hello', protocol: '2.0', serverId, seq: 3, connId: 'c-web' } }
        return null
      },
    })
    relay.known.clientStatic = boxPublicKeyOf(fromB64u(session.boxSecret))
    const client = createRelayClient(session, { WebSocket: relay.WebSocket })
    expect(client.via).toEqual({ kind: 'relay', relayUrl: 'https://relay.example' })

    const r = await client.cmd('routine.list', {})
    expect(r.status).toBe('ok')
    // a paired device proves its relay ticket (X25519 with the server key), not the pairing one
    expect(relay.st.tickets[0]).toBe(relayTicket({ serverId, deviceId, boxSecret: fromB64u(session.boxSecret), serverBoxPublic: serverStatic.publicKey }))
    expect(relay.st.hs1[0].s).toBeUndefined()
    for (const f of relay.st.raw.slice(1)) expect(fromUtf8(fromB64u(f))).not.toContain('routine')

    await until('stream open', () => client.stream.state() === 'open')
    expect(client.stream.connId()).toBe('c-web')
    expect(relay.st.seen).toContainEqual({ t: 'stream.c', msg: { t: 'sub', topics: ['*', 'agent.live'] } })
    const got: number[] = []
    client.stream.onEvent((e) => got.push(e.seq))
    srvSock = [...relay.sockets][0] as unknown as { push(i: TunnelInner): void }
    srvSock.push({ t: 'stream.s', msg: { t: 'event', event: { seq: 4, at: T, body: { type: 'agent.updated', agent: agent() } } } })
    await until('event', () => got.length === 1)
    expect(got).toEqual([4])

    // mutating commands still need an idempotency key
    await expect(client.cmd('routine.enable', { routineId: routine().id })).rejects.toMatchObject({ code: 'bad_request' })
    client.stream.close()
    await until('tunnel closed', () => relay.sockets.size === 0)
  })

  it('the unpaired relay client runs nothing', async () => {
    await expect(createUnpairedRelayClient('https://r').cmd('status', {})).rejects.toMatchObject({ code: 'unauthorized' })
  })
})

describe('which host served the page', () => {
  const answering = (body: unknown) => (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch
  it('tells the relay from principiad by /v1/health', async () => {
    expect(await detectHost({ fetch: answering({ ok: true, v: 1, rev: 'r-7' }) })).toBe('relay')
    expect(await detectHost({ fetch: answering({ ok: true, protocol: '2.0' }) })).toBe('principiad')
    expect(await detectHost({ fetch: (async () => { throw new TypeError('down') }) as unknown as typeof fetch })).toBe('principiad')
  })
})

describe('the guest relay client (a share link on a server reachable only through the relay)', () => {
  function guestLink() {
    const serverStatic = generateBoxKeyPair()
    const serverId = 'srv-web-guest'
    const guestId = newId('device')
    const token = 'G'.repeat(20) + 'uest_token-0123456789abcdefghij'
    const frag = new URLSearchParams({ t: token, s: serverId, g: guestId, k: toB64u(serverStatic.publicKey) })
    const link = parseGuestLink({ pathname: '/guest', hash: `#${frag}` })!
    return { serverStatic, serverId, guestId, token, link }
  }

  it('dials the tunnel with a key derived from the token; the relay gets the routing id and a ticket only', async () => {
    const { serverStatic, serverId, guestId, token, link } = guestLink()
    expect(link).toEqual({ shareId: null, token, relay: { serverId, guestId, serverBoxPublicKey: toB64u(serverStatic.publicKey) } })
    const relay = fakeRelay({
      serverId,
      serverStatic,
      answer: (inner) => (inner.t === 'cmd' ? { t: 'cmd.res', id: inner.id, res: { status: 'ok', result: { shareId: newId('share'), mode: 'watch', expiresAt: T, agent: agent() }, meta: meta(inner.req.cmd) } as CmdResponse } : null),
    })
    const secret = guestBoxSecret({ serverId, guestId, token })
    relay.known.clientStatic = boxPublicKeyOf(secret)
    const client = createGuestRelayClient(link as any, 'https://relay.example', { WebSocket: relay.WebSocket, live: false })
    expect((await client.cmd('share.self', {})).status).toBe('ok')
    expect(relay.st.urls[0]).toBe(`wss://relay.example/v1/tunnel/phone?serverId=${serverId}&deviceId=${guestId}`)
    expect(relay.st.tickets).toEqual([relayTicket({ serverId, deviceId: guestId, boxSecret: secret, serverBoxPublic: serverStatic.publicKey })])
    // hs1 brings no key (principiad has the guest's public key from share.create); nothing in clear holds the token
    expect(relay.st.hs1[0].s).toBeUndefined()
    for (const f of relay.st.raw) expect(fromUtf8(fromB64u(f))).not.toContain(token)
    expect(relay.st.urls.join() + relay.st.tickets.join()).not.toContain(token)
  })

  it('a tunnel the relay refuses (revoked or expired share) reads as revoked, not as a network error', async () => {
    const { link } = guestLink()
    class Refused {
      onopen: ((ev: unknown) => void) | null = null
      onmessage: ((ev: { data: unknown }) => void) | null = null
      onclose: ((ev: { code?: number; reason?: string }) => void) | null = null
      onerror: ((ev: unknown) => void) | null = null
      constructor() {
        setTimeout(() => this.onopen?.({}), 0)
      }
      send(data: string) {
        if (JSON.parse(data).t === 'auth') setTimeout(() => this.onclose?.({ code: 4003, reason: 'no valid relay ticket for this device' }), 0)
      }
      close() {}
    }
    const client = createGuestRelayClient(link as any, 'https://relay.example', { WebSocket: Refused as unknown as typeof WebSocket, live: false })
    await expect(client.cmd('share.self', {})).rejects.toMatchObject({ code: 'revoked' })
  })
})
