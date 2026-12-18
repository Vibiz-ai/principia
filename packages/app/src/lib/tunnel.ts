/**
 * principiad through the relay: one WebSocket to the relay, spliced to the server's outbound socket. The first
 * frames are the plaintext handshake (hs1/hs2); everything after is ChaCha20-Poly1305 under the derived keys, and
 * inside runs TunnelInner (cmd / cmd.res / stream.c / stream.s). The relay sees routing ids only.
 */
import {
  PROTOCOL_VERSION,
  RELAY_PATHS,
  RelayPhoneMsg,
  TunnelHandshake,
  TunnelInner,
  type CmdRequest,
  type CmdResponse,
  type StreamClientMsg,
} from '@principia/protocol'
import { fromB64u, fromUtf8, toB64u, utf8 } from './b64u.ts'
import { clientTunnelKeys, FrameCipher, generateBoxKeyPair, pairTicket, relayTicket } from './crypto.ts'
import { messageText, TransportError, type StreamConn, type StreamHandlers, type Transport, type WsFactory, type WsLike } from './transport.ts'

export interface TunnelOptions {
  relayUrl: string
  serverId: string
  deviceId: string
  /** the device's X25519 secret (its static tunnel key from pairing) */
  boxSecret: Uint8Array
  /** the server's X25519 public key from the QR */
  serverBoxPublic: Uint8Array
  ws: WsFactory
  /**
   * pairing through the relay: the QR's one-time secret gives the relay ticket, and hs1 carries our new static box
   * public key. Such a tunnel runs device.pair.complete only.
   */
  pairing?: { secret: string; boxPublic: Uint8Array }
  handshakeTimeoutMs?: number
  callTimeoutMs?: number
}

export function tunnelUrl(relayUrl: string, serverId: string, deviceId: string): string {
  const base = relayUrl.replace(/\/+$/, '').replace(/^http(s?):/, 'ws$1:')
  return `${base}${RELAY_PATHS.phone}?serverId=${encodeURIComponent(serverId)}&deviceId=${encodeURIComponent(deviceId)}`
}

interface Session {
  ws: WsLike
  send: FrameCipher
  recv: FrameCipher
}

export class TunnelTransport implements Transport {
  readonly kind = 'relay' as const
  private readonly o: TunnelOptions
  private session: Promise<Session> | null = null
  private nextId = 1
  private readonly pending = new Map<number, { resolve(r: CmdResponse): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>()
  private stream: StreamHandlers | null = null
  private closedByUs = false
  /** bumps on every connect, so a dead socket's late close cannot tear down its successor */
  private gen = 0

  constructor(o: TunnelOptions) {
    this.o = o
  }

  private connect(): Promise<Session> {
    if (this.session) return this.session
    const o = this.o
    this.closedByUs = false
    const gen = ++this.gen
    this.session = new Promise<Session>((resolve, reject) => {
      const ws = o.ws(tunnelUrl(o.relayUrl, o.serverId, o.deviceId))
      const eph = generateBoxKeyPair()
      let session: Session | null = null
      const timer = setTimeout(() => fail('tunnel handshake timed out'), o.handshakeTimeoutMs ?? 10_000)
      const fail = (reason: string) => {
        clearTimeout(timer)
        if (!session) reject(new TransportError(reason))
        if (gen === this.gen) this.teardown(reason)
        try {
          ws.close()
        } catch {}
      }
      ws.onopen = () => {
        // the relay gives us a slot on the server only once our ticket checks out; hs1 follows in order
        const ticket = o.pairing
          ? pairTicket({ serverId: o.serverId, deviceId: o.deviceId, secret: o.pairing.secret })
          : relayTicket({ serverId: o.serverId, deviceId: o.deviceId, boxSecret: o.boxSecret, serverBoxPublic: o.serverBoxPublic })
        ws.send(JSON.stringify({ t: 'auth', ticket } satisfies RelayPhoneMsg))
        const hs1: TunnelHandshake = { t: 'hs1', v: 1, deviceId: o.deviceId, e: toB64u(eph.publicKey), ...(o.pairing ? { s: toB64u(o.pairing.boxPublic) } : {}) }
        ws.send(JSON.stringify({ t: 'frame', data: toB64u(utf8(JSON.stringify(hs1))) }))
      }
      ws.onerror = () => {}
      ws.onclose = (ev) => {
        clearTimeout(timer)
        if (!session) reject(new TransportError(ev.reason || 'relay connection closed'))
        if (gen === this.gen) this.teardown(ev.reason || 'relay connection closed')
      }
      ws.onmessage = (ev) => {
        let msg: RelayPhoneMsg
        try {
          msg = RelayPhoneMsg.parse(JSON.parse(messageText(ev.data)))
        } catch {
          return fail('bad relay message')
        }
        if (msg.t === 'ping') return ws.send(JSON.stringify({ t: 'pong' }))
        if (msg.t === 'pong' || msg.t === 'ready') return
        if (msg.t === 'auth') return fail('bad relay message')
        if (msg.t === 'offline') return fail('server is offline')
        if (!session) {
          let hs: TunnelHandshake
          try {
            hs = TunnelHandshake.parse(JSON.parse(fromUtf8(fromB64u(msg.data))))
          } catch {
            return fail('bad handshake')
          }
          if (hs.t !== 'hs2') return fail('bad handshake')
          const keys = clientTunnelKeys({
            deviceId: o.deviceId,
            serverId: o.serverId,
            eph,
            serverEphPublic: fromB64u(hs.e),
            staticSecret: o.boxSecret,
            serverStaticPublic: o.serverBoxPublic,
          })
          clearTimeout(timer)
          session = { ws, send: new FrameCipher(keys.c2s), recv: new FrameCipher(keys.s2c) }
          resolve(session)
          return
        }
        let inner: TunnelInner
        try {
          inner = TunnelInner.parse(JSON.parse(fromUtf8(session.recv.open(fromB64u(msg.data)))))
        } catch {
          // a frame that does not decrypt (replayed, reordered, forged) ends the tunnel
          return fail('tunnel integrity error')
        }
        this.dispatch(inner)
      }
    })
    this.session.catch(() => {})
    return this.session
  }

  private dispatch(inner: TunnelInner): void {
    if (inner.t === 'cmd.res') {
      const p = this.pending.get(inner.id)
      if (!p) return
      this.pending.delete(inner.id)
      clearTimeout(p.timer)
      p.resolve(inner.res)
    } else if (inner.t === 'stream.s') {
      this.stream?.onMessage(inner.msg)
    }
  }

  private async sendInner(inner: TunnelInner): Promise<void> {
    const s = await this.connect()
    s.ws.send(JSON.stringify({ t: 'frame', data: toB64u(s.send.seal(utf8(JSON.stringify(inner)))) }))
  }

  private teardown(reason: string): void {
    this.session = null
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new TransportError(reason))
      this.pending.delete(id)
    }
    const s = this.stream
    this.stream = null
    if (s && !this.closedByUs) s.onClose(reason)
  }

  async call(req: CmdRequest): Promise<CmdResponse> {
    const id = this.nextId++
    const res = new Promise<CmdResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new TransportError('no answer through the relay'))
      }, this.o.callTimeoutMs ?? 30_000 + req.wait * 1000)
      this.pending.set(id, { resolve, reject, timer })
    })
    // if the send itself fails we throw that instead; this keeps the twin rejection from going unhandled
    res.catch(() => {})
    try {
      await this.sendInner({ t: 'cmd', id, req })
    } catch (e) {
      const p = this.pending.get(id)
      if (p) {
        clearTimeout(p.timer)
        this.pending.delete(id)
      }
      throw e instanceof TransportError ? e : new TransportError(String(e))
    }
    return res
  }

  /** One logical stream per tunnel (the server keeps one stream per tunnel connection). */
  openStream(h: StreamHandlers): StreamConn {
    this.stream = h
    let open = true
    this.connect().then(
      () => {
        if (!open) return
        void this.sendInner({ t: 'stream.c', msg: { t: 'hello', protocol: PROTOCOL_VERSION } })
        h.onOpen()
      },
      (e: Error) => {
        if (open && this.stream === h) {
          this.stream = null
          h.onClose(e.message)
        }
      },
    )
    return {
      send: (msg: StreamClientMsg) => {
        if (open) void this.sendInner({ t: 'stream.c', msg }).catch(() => {})
      },
      close: () => {
        open = false
        if (this.stream === h) this.stream = null
      },
    }
  }

  close(): void {
    this.closedByUs = true
    this.gen++
    const s = this.session
    this.session = null
    void s?.then((x) => x.ws.close(), () => {})
    this.teardown('closed')
  }
}
