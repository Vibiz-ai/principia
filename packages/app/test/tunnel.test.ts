import { TunnelInner, type CmdResponse, newId } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { fromB64u, fromUtf8, toB64u, utf8 } from '../src/lib/b64u.ts'
import { FrameCipher, generateBoxKeyPair, serverTunnelKeys, type KeyPair } from '../src/lib/crypto.ts'
import { TransportError } from '../src/lib/transport.ts'
import { TunnelTransport, tunnelUrl } from '../src/lib/tunnel.ts'
import { FakeWs, ok, tick } from './helpers.ts'

const deviceId = newId('device')
const serverId = 'srv-abc'

/** A relay + principiad stand-in: answers the handshake, then decrypts commands and answers them encrypted. */
function fakeServer(opts: { phoneStaticPublic: Uint8Array; serverStatic: KeyPair; answer: (inner: TunnelInner) => TunnelInner | null }) {
  const seen: TunnelInner[] = []
  const rawFrames: string[] = []
  let rx: FrameCipher | null = null
  let tx: FrameCipher | null = null
  let ws!: FakeWs
  const factory = (url: string) => {
    ws = new FakeWs(url)
    ws.peer = (data, sock) => {
      const msg = JSON.parse(data) as { t: string; data: string }
      if (msg.t !== 'frame') return
      rawFrames.push(msg.data)
      if (!rx) {
        const hs1 = JSON.parse(fromUtf8(fromB64u(msg.data))) as { t: string; deviceId: string; e: string }
        const eph = generateBoxKeyPair()
        const keys = serverTunnelKeys({ deviceId: hs1.deviceId, serverId, eph, clientEphPublic: fromB64u(hs1.e), staticSecret: opts.serverStatic.secret, clientStaticPublic: opts.phoneStaticPublic })
        rx = new FrameCipher(keys.c2s)
        tx = new FrameCipher(keys.s2c)
        queueMicrotask(() => sock.deliver({ t: 'frame', data: toB64u(utf8(JSON.stringify({ t: 'hs2', v: 1, e: toB64u(eph.publicKey) }))) }))
        return
      }
      const inner = TunnelInner.parse(JSON.parse(fromUtf8(rx.open(fromB64u(msg.data)))))
      seen.push(inner)
      const reply = opts.answer(inner)
      if (reply) queueMicrotask(() => sock.deliver({ t: 'frame', data: toB64u(tx!.seal(utf8(JSON.stringify(reply)))) }))
    }
    ws.open()
    return ws
  }
  return { factory, seen, rawFrames, ws: () => ws, seal: (inner: TunnelInner) => toB64u(tx!.seal(utf8(JSON.stringify(inner)))) }
}

describe('relay tunnel', () => {
  it('handshakes, runs commands end to end encrypted, and multiplexes the stream', async () => {
    const phone = generateBoxKeyPair()
    const serverStatic = generateBoxKeyPair()
    const srv = fakeServer({
      phoneStaticPublic: phone.publicKey,
      serverStatic,
      answer: (inner) => {
        if (inner.t === 'cmd') return { t: 'cmd.res', id: inner.id, res: ok(inner.req.cmd, { echo: inner.req.args }) as CmdResponse }
        if (inner.t === 'stream.c' && inner.msg.t === 'hello') return { t: 'stream.s', msg: { t: 'hello', protocol: '2.0', serverId, seq: 5, connId: 'c1' } }
        return null
      },
    })
    const t = new TunnelTransport({ relayUrl: 'https://relay.example/', serverId, deviceId, boxSecret: phone.secret, serverBoxPublic: serverStatic.publicKey, ws: srv.factory })
    const [a, b] = await Promise.all([t.call({ cmd: 'status', args: { n: 1 }, wait: 0 }), t.call({ cmd: 'status', args: { n: 2 }, wait: 0 })])
    expect(a).toMatchObject({ status: 'ok', result: { echo: { n: 1 } } })
    expect(b).toMatchObject({ status: 'ok', result: { echo: { n: 2 } } })
    expect(srv.ws().url).toBe(`wss://relay.example/v1/tunnel/phone?serverId=${serverId}&deviceId=${deviceId}`)
    // the relay never sees the command in clear text
    for (const f of srv.rawFrames.slice(1)) expect(Buffer.from(f, 'base64url').toString('utf8')).not.toContain('status')

    const got: string[] = []
    t.openStream({ onOpen: () => got.push('open'), onMessage: (m) => got.push(m.t), onClose: (r) => got.push(`close:${r}`) })
    await tick()
    await tick()
    expect(got).toEqual(['open', 'hello'])
    srv.ws().drop('relay restarted')
    expect(got).toEqual(['open', 'hello', 'close:relay restarted'])
    t.close()
  })

  it('a phone with the wrong static key cannot talk (the server fails to decrypt)', async () => {
    const phone = generateBoxKeyPair()
    const serverStatic = generateBoxKeyPair()
    const srv = fakeServer({ phoneStaticPublic: generateBoxKeyPair().publicKey, serverStatic, answer: () => null })
    const t = new TunnelTransport({ relayUrl: 'wss://r', serverId, deviceId, boxSecret: phone.secret, serverBoxPublic: serverStatic.publicKey, ws: srv.factory, callTimeoutMs: 50 })
    await expect(t.call({ cmd: 'status', args: {}, wait: 0 })).rejects.toThrow()
    t.close()
  })

  it('closes on a replayed frame and fails pending calls', async () => {
    const phone = generateBoxKeyPair()
    const serverStatic = generateBoxKeyPair()
    let replay: string | null = null
    const srv = fakeServer({ phoneStaticPublic: phone.publicKey, serverStatic, answer: () => null })
    const t = new TunnelTransport({ relayUrl: 'wss://r', serverId, deviceId, boxSecret: phone.secret, serverBoxPublic: serverStatic.publicKey, ws: srv.factory })
    const p = t.call({ cmd: 'status', args: {}, wait: 0 })
    await tick()
    await tick()
    replay = srv.seal({ t: 'stream.s', msg: { t: 'pong', id: 1 } })
    srv.ws().deliver({ t: 'frame', data: replay })
    srv.ws().deliver({ t: 'frame', data: replay })
    await expect(p).rejects.toBeInstanceOf(TransportError)
    expect(srv.ws().closed).toBe(true)
  })

  it('reports an offline server', async () => {
    const phone = generateBoxKeyPair()
    const t = new TunnelTransport({
      relayUrl: 'wss://r',
      serverId,
      deviceId,
      boxSecret: phone.secret,
      serverBoxPublic: generateBoxKeyPair().publicKey,
      ws: (u) => {
        const ws = new FakeWs(u)
        ws.peer = (_d, s) => queueMicrotask(() => s.deliver({ t: 'offline' }))
        ws.open()
        return ws
      },
    })
    await expect(t.call({ cmd: 'status', args: {}, wait: 0 })).rejects.toThrow(/offline/)
    expect(tunnelUrl('http://r/', 's', 'd')).toBe('ws://r/v1/tunnel/phone?serverId=s&deviceId=d')
  })
})
