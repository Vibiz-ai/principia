/**
 * principiad's side of the relay tunnel (protocol relay.ts). principiad dials OUT to <relay>/v1/tunnel/server (no
 * inbound port), says a signed hello, and the relay splices phones to it by serverId. Per phone connection:
 *
 *   hs1 {deviceId, e: ephC}  ->  the device must be paired and not revoked, and match the relay's `open`
 *   hs2 {e: ephS}            <-  ikm = X25519(ephS, ephC) || X25519(staticS, ephC) || X25519(ephS, staticC)
 *   salt = SHA-256(utf8 "principia-tunnel-v1" || utf8 deviceId || utf8 serverId || raw ephC || raw ephS)
 *   HKDF-SHA256 -> c2s (we open) and s2c (we seal); ChaCha20-Poly1305, nonce = 4 zero bytes || u64 BE counter
 *
 * A guest link (protocol GUEST_KEY_SALT) is the same handshake with a key derived from the share token: its routing
 * id is the share's guestId and its static key the one stored at share.create; such a tunnel runs as that share's
 * guest only (one agent; Watch cannot send), and is re-checked on every call (revoked / expired shares fail).
 *
 * Inside: TunnelInner. `cmd` runs through the dispatcher as the device (owner scope, its own deviceId), `stream.c`
 * drives a virtual /v1/stream connection whose answers go back as `stream.s`. A frame that fails to decrypt, or any
 * handshake problem, closes that phone's connection. The relay sees routing ids and ciphertext only.
 */
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject } from 'node:crypto'
import {
  CmdRequest,
  helloSigningString,
  newId,
  PrincipiaError,
  PROTOCOL_VERSION,
  RELAY_PATHS,
  RELAY_TICKET_SALT,
  relayTicketInfo,
  RelayToServerMsg,
  TUNNEL_MAX_FRAME_BYTES,
  TunnelHandshake,
  TunnelInner,
  type RelayServerMsg,
} from '@principia/protocol'
import WebSocket from 'ws'
import type { Caller } from './auth.ts'
import type { Core } from './core.ts'
import type { Devices } from './devices.ts'
import type { Dispatcher } from './dispatch.ts'
import { signDetached, type KeyPair } from './people/crypto.ts'
import type { GuestRelays } from './plugins.ts'
import type { Stream } from './stream.ts'

const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex')
const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex')
const xPub = (raw: Buffer): KeyObject => createPublicKey({ key: Buffer.concat([X25519_SPKI, raw]), format: 'der', type: 'spki' })
const xPriv = (raw: Buffer): KeyObject => createPrivateKey({ key: Buffer.concat([X25519_PKCS8, raw]), format: 'der', type: 'pkcs8' })
const rawPub = (k: KeyObject): Buffer => {
  const der = k.export({ format: 'der', type: 'spki' })
  return der.subarray(der.length - 32)
}
const dh = (priv: KeyObject, pub: KeyObject): Buffer => diffieHellman({ privateKey: priv, publicKey: pub })

export function counterNonce(counter: bigint): Buffer {
  const n = Buffer.alloc(12)
  n.writeBigUInt64BE(counter, 4)
  return n
}

/** One direction of the tunnel: the counter is implicit, so a replayed, dropped or reordered frame fails to open. */
export class FrameCipher {
  private counter = 0n
  private readonly key: Buffer
  constructor(key: Buffer) {
    this.key = key
  }
  seal(plain: Buffer): Buffer {
    const c = createCipheriv('chacha20-poly1305', this.key, counterNonce(this.counter++), { authTagLength: 16 })
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()])
  }
  open(sealed: Buffer): Buffer {
    if (sealed.length < 16) throw new Error('short frame')
    const d = createDecipheriv('chacha20-poly1305', this.key, counterNonce(this.counter++), { authTagLength: 16 })
    d.setAuthTag(sealed.subarray(sealed.length - 16))
    return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()])
  }
}

/**
 * A device's relay ticket (protocol relay.ts): HKDF-SHA256(X25519(serverBox, deviceBox), salt RELAY_TICKET_SALT,
 * info "serverId\ndeviceId"), base64url. The phone derives the same from its side; the relay gets only its hash.
 */
export function relayTicketFor(p: { serverId: string; deviceId: string; staticSPriv: Buffer; deviceBoxPublic: Buffer }): string {
  const ikm = dh(xPriv(p.staticSPriv), xPub(p.deviceBoxPublic))
  return Buffer.from(hkdfSync('sha256', ikm, Buffer.from(RELAY_TICKET_SALT), relayTicketInfo(p.serverId, p.deviceId), 32)).toString('base64url')
}

/** The server side of the handshake: our ephemeral public key and both directions' ciphers. */
export function serverHandshake(p: { deviceId: string; serverId: string; ephC: Buffer; staticC: Buffer; staticSPriv: Buffer }): { ephS: Buffer; recv: FrameCipher; send: FrameCipher } {
  const eph = generateKeyPairSync('x25519')
  const ephS = rawPub(eph.publicKey)
  const ikm = Buffer.concat([dh(eph.privateKey, xPub(p.ephC)), dh(xPriv(p.staticSPriv), xPub(p.ephC)), dh(eph.privateKey, xPub(p.staticC))])
  const salt = createHash('sha256').update(Buffer.concat([Buffer.from('principia-tunnel-v1'), Buffer.from(p.deviceId), Buffer.from(p.serverId), p.ephC, ephS])).digest()
  const key = (info: string) => Buffer.from(hkdfSync('sha256', ikm, salt, info, 32))
  return { ephS, recv: new FrameCipher(key('c2s')), send: new FrameCipher(key('s2c')) }
}

interface PhoneConn {
  deviceId: string
  keys: { recv: FrameCipher; send: FrameCipher } | null
  stream: ReturnType<Stream['attachVirtual']> | null
  /** a frame that decrypted arrived: the phone holds the device's key (not just its id) */
  proven: boolean
  /** a phone pairing through the relay: it may only complete this pairing, with the key from its hs1 */
  pairing: { pairingId: string; boxPublicKey: string } | null
  /** a guest link: this conn runs as the guest of the share behind this routing id (deviceId), nothing else */
  guest: boolean
}

/** after hs2, a phone that sends no frame that decrypts within this long is dropped (it frees the relay slot) */
const PROVE_WITHIN_MS = 30_000

export interface TunnelDeps {
  core: Core
  devices: Devices
  dispatcher: Dispatcher
  stream: Stream
  relayUrl: string
  keys: { sign: KeyPair; box: { publicKey: string; privateKey: string } }
  /** guest links through the relay (People's shares); null: none */
  guests?: GuestRelays | null
  /** tests: a WebSocket constructor */
  WebSocketImpl?: typeof WebSocket
  /** tests: fetch for the revision check, and how often it runs */
  fetchImpl?: typeof fetch
  revCheckMs?: number
}

/** the largest message that still fits one relay frame once sealed (16 byte tag), in base64 and in its envelope */
const MAX_INNER_BYTES = Math.floor(((TUNNEL_MAX_FRAME_BYTES - 1024) * 3) / 4) - 16
/** principiad pings the relay this often; the relay answers pong */
export const TUNNEL_PING_MS = 25_000
/** nothing from the relay for this long: the link is dead (half-open) */
export const TUNNEL_DEAD_MS = 70_000
/** how often principiad asks the relay's /v1/health which deployment is current (redial when ours is older) */
export const TUNNEL_REV_CHECK_MS = 60_000

export class RelayTunnel {
  private readonly d: TunnelDeps
  private ws: WebSocket | null = null
  private phones = new Map<string, PhoneConn>()
  private closed = false
  private backoff = 500
  private ping: NodeJS.Timeout | null = null
  private welcomed = false
  /** the relay deployment our socket is on (from welcome); null when the relay does not say */
  private rev: string | null = null
  private revTimer: NodeJS.Timeout | null = null
  /** when the relay last sent anything (a half-open link sends nothing: it is cut and redialed) */
  private lastHeard = 0

  private unsub: (() => void) | null = null
  /** the allow list last sent on this connection (it is only resent when it changes) */
  private lastList: string | null = null
  /** `${id}:${boxPublicKey}` -> sha256 hex of its relay ticket (one X25519 per key, not per refresh) */
  private ticketCache = new Map<string, string>()

  constructor(d: TunnelDeps) {
    this.d = d
  }

  /**
   * The relay's allow list: sha256(ticket) of every paired, unrevoked device, every pairing in progress and every
   * live guest link (sent on welcome and whenever it changes; refreshAllowList() looks again).
   */
  private sendDevices(): void {
    if (!this.welcomed) return
    const serverId = this.d.devices.identity().serverId
    const staticSPriv = Buffer.from(this.d.keys.box.privateKey, 'base64url')
    const hashOf = (id: string, boxPublicKey: string): string => {
      const k = `${id}:${boxPublicKey}`
      let h = this.ticketCache.get(k)
      if (!h) {
        h = createHash('sha256')
          .update(relayTicketFor({ serverId, deviceId: id, staticSPriv, deviceBoxPublic: Buffer.from(boxPublicKey, 'base64url') }))
          .digest('hex')
        if (this.ticketCache.size > 5000) this.ticketCache.clear()
        this.ticketCache.set(k, h)
      }
      return h
    }
    const tickets = this.d.devices
      .list(false)
      .filter((dev) => !dev.revokedAt && dev.boxPublicKey)
      .slice(0, 1000)
      .map((dev) => ({ deviceId: dev.id, hash: hashOf(dev.id, dev.boxPublicKey) }))
    // phones still pairing (no Tailscale): their reserved device id with the pairing ticket's hash
    const pairing = this.d.devices.pendingRelayPairings().map((p) => ({ deviceId: p.deviceId, hash: p.ticketHash }))
    // guest links: the share's routing id with the ticket of the guest's token-derived key
    let guests: { deviceId: string; hash: string }[] = []
    try {
      guests = (this.d.guests?.list() ?? []).map((g) => ({ deviceId: g.guestId, hash: hashOf(g.guestId, g.boxPublicKey) }))
    } catch (e) {
      this.d.core.log.warn('guest links could not be listed for the relay', { error: e })
    }
    const list = [...tickets, ...pairing, ...guests].slice(0, 1000)
    const key = JSON.stringify(list)
    if (key === this.lastList) return
    this.lastList = key
    this.raw({ t: 'devices', tickets: list })
  }

  /** Sends the relay's allow list again if it changed (shares made, revoked or expired; called on share changes and every tick). */
  refreshAllowList(): void {
    this.sendDevices()
  }

  /** true once the relay said welcome on the current connection */
  connected(): boolean {
    return this.welcomed && this.ws?.readyState === WebSocket.OPEN
  }

  /**
   * A redeploy (Cloud Run) sends new phones to the new revision while our socket may stay on the draining old one
   * until the request timeout. Ask /v1/health which revision is current and redial when ours is older.
   */
  async checkRevision(): Promise<boolean> {
    if (!this.rev || !this.connected()) return false
    try {
      const f = this.d.fetchImpl ?? fetch
      const res = await f(this.d.relayUrl.replace(/\/+$/, '') + '/v1/health', { signal: AbortSignal.timeout(10_000) })
      const j = (await res.json()) as { rev?: unknown }
      if (typeof j.rev !== 'string' || j.rev === this.rev || !this.connected()) return false
      this.d.core.log.info('relay redeployed; moving the tunnel to the new revision', { from: this.rev, to: j.rev })
      this.ws?.close(1000, 'relay revision changed')
      return true
    } catch {
      return false
    }
  }

  start(): void {
    if (this.closed || this.ws) return
    if (!this.revTimer) {
      this.revTimer = setInterval(() => void this.checkRevision(), this.d.revCheckMs ?? TUNNEL_REV_CHECK_MS)
      this.revTimer.unref()
    }
    if (!this.unsub) {
      const offBus = this.d.core.bus.subscribe((ev) => {
        if (ev.body.type === 'device.updated') this.sendDevices()
      })
      const offPairing = this.d.devices.onPairingStarted(() => this.sendDevices())
      this.unsub = () => {
        offBus()
        offPairing()
      }
    }
    const url = this.d.relayUrl.replace(/\/+$/, '').replace(/^http(s?):/, 'ws$1:') + RELAY_PATHS.server
    const WS = this.d.WebSocketImpl ?? WebSocket
    const ws = new WS(url, { maxPayload: 2 * 1024 * 1024 })
    this.ws = ws
    ws.on('open', () => {
      const serverId = this.d.devices.identity().serverId
      const at = new Date(this.d.core.clock.now()).toISOString()
      const sig = signDetached(helloSigningString(at, createHash('sha256').update(serverId).digest('hex')), this.d.keys.sign)
      this.raw({ t: 'hello', v: 1, serverId, key: this.d.keys.sign.publicKey, at, sig })
      this.lastHeard = Date.now()
      this.ping = setInterval(() => {
        if (Date.now() - this.lastHeard > TUNNEL_DEAD_MS) {
          this.d.core.log.warn('relay tunnel silent; reconnecting', { relay: this.d.relayUrl })
          ws.terminate()
          return
        }
        this.raw({ t: 'ping' })
      }, TUNNEL_PING_MS)
      this.ping.unref()
    })
    ws.on('message', (data) => {
      this.lastHeard = Date.now()
      try {
        this.onRelay(String(data))
      } catch (e) {
        this.d.core.log.warn('tunnel message failed', { error: e })
      }
    })
    ws.on('error', () => undefined)
    ws.on('close', () => {
      if (this.ws !== ws) return
      this.ws = null
      this.welcomed = false
      this.lastList = null
      if (this.ping) clearInterval(this.ping)
      for (const p of this.phones.values()) p.stream?.close()
      this.phones.clear()
      if (this.closed) return
      const wait = this.backoff
      this.backoff = Math.min(this.backoff * 2, 30_000)
      setTimeout(() => this.start(), wait).unref()
    })
  }

  close(): void {
    this.closed = true
    if (this.revTimer) clearInterval(this.revTimer)
    this.unsub?.()
    this.unsub = null
    if (this.ping) clearInterval(this.ping)
    for (const p of this.phones.values()) p.stream?.close()
    this.phones.clear()
    this.ws?.close()
    this.ws = null
  }

  private raw(m: RelayServerMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m))
  }

  private drop(conn: string, reason: string): void {
    const p = this.phones.get(conn)
    this.phones.delete(conn)
    p?.stream?.close()
    this.raw({ t: 'close', conn, reason })
  }

  private onRelay(text: string): void {
    const parsed = RelayToServerMsg.safeParse(JSON.parse(text))
    if (!parsed.success) return
    const m = parsed.data
    switch (m.t) {
      case 'welcome':
        this.welcomed = true
        this.lastList = null
        this.rev = m.rev ?? null
        this.backoff = 500
        this.sendDevices()
        this.d.core.log.info('relay tunnel up', { relay: this.d.relayUrl })
        return
      case 'pong':
        return
      case 'open':
        this.phones.set(m.conn, { deviceId: m.deviceId, keys: null, stream: null, proven: false, pairing: null, guest: false })
        return
      case 'close':
        this.phones.get(m.conn)?.stream?.close()
        this.phones.delete(m.conn)
        return
      case 'frame':
        this.onFrame(m.conn, Buffer.from(m.data, 'base64url'))
        return
    }
  }

  private onFrame(conn: string, data: Buffer): void {
    const p = this.phones.get(conn)
    if (!p) return this.raw({ t: 'close', conn, reason: 'unknown connection' })
    if (!p.keys) return this.handshake(conn, p, data)
    let inner: TunnelInner
    try {
      const r = TunnelInner.safeParse(JSON.parse(p.keys.recv.open(data).toString('utf8')))
      if (!r.success) throw new Error('not a tunnel message')
      inner = r.data
    } catch {
      return this.drop(conn, 'bad frame')
    }
    p.proven = true
    if (p.pairing) {
      if (inner.t === 'cmd') void this.onPairingCmd(conn, p, inner.id, inner.req)
      else this.drop(conn, 'pairing only')
      return
    }
    if (p.guest) return this.onGuestInner(conn, p, inner)
    if (inner.t === 'cmd') void this.onCmd(conn, p, inner.id, inner.req)
    else if (inner.t === 'stream.c') {
      if (!p.stream) {
        if (!this.deviceLive(p.deviceId)) return this.drop(conn, 'revoked')
        const caller: Caller = { kind: 'owner', deviceId: p.deviceId }
        p.stream = this.d.stream.attachVirtual(
          caller,
          (text) => this.sendInner(conn, { t: 'stream.s', msg: JSON.parse(text) }),
          // re-checked by Stream.revalidate: a revoked phone's event and terminal stream stops too, not only its commands
          () => this.deviceLive(p.deviceId),
          () => {
            if (this.phones.get(conn) === p) this.drop(conn, 'revoked')
          },
        )
      }
      p.stream.receive(JSON.stringify(inner.msg))
    }
  }

  private deviceLive(deviceId: string): boolean {
    try {
      return !this.d.devices.get(deviceId).revokedAt
    } catch {
      return false
    }
  }

  private handshake(conn: string, p: PhoneConn, data: Buffer): void {
    let hs: TunnelHandshake
    try {
      const r = TunnelHandshake.safeParse(JSON.parse(data.toString('utf8')))
      if (!r.success || r.data.t !== 'hs1') throw new Error('hs1 expected')
      hs = r.data
    } catch {
      return this.drop(conn, 'bad handshake')
    }
    if (hs.t !== 'hs1' || hs.deviceId !== p.deviceId) return this.drop(conn, 'bad handshake')
    let staticC: Buffer
    let known = true
    try {
      const dev = this.d.devices.get(hs.deviceId)
      if (dev.revokedAt) return this.drop(conn, 'revoked')
      staticC = Buffer.from(dev.boxPublicKey, 'base64url')
    } catch {
      known = false
      staticC = Buffer.alloc(0)
    }
    if (!known) {
      // not a device yet: only a live pairing that reserved this id, with the phone's new key in hs1
      const pending = this.d.devices.pendingPairingFor(hs.deviceId)
      if (pending && hs.s) {
        staticC = Buffer.from(hs.s, 'base64url')
        p.pairing = { pairingId: pending.pairingId, boxPublicKey: hs.s }
      } else {
        // or a guest link: its key is the one stored with the share (hs1 brings none)
        const g = this.guestShare(hs.deviceId)
        if (!g || hs.s) return this.drop(conn, 'unknown device')
        staticC = Buffer.from(g.boxPublicKey, 'base64url')
        p.guest = true
      }
    }
    const k = serverHandshake({
      deviceId: hs.deviceId,
      serverId: this.d.devices.identity().serverId,
      ephC: Buffer.from(hs.e, 'base64url'),
      staticC,
      staticSPriv: Buffer.from(this.d.keys.box.privateKey, 'base64url'),
    })
    this.raw({ t: 'frame', conn, data: Buffer.from(JSON.stringify({ t: 'hs2', v: 1, e: k.ephS.toString('base64url') })).toString('base64url') })
    p.keys = { recv: k.recv, send: k.send }
    setTimeout(() => {
      if (this.phones.get(conn) === p && !p.proven) this.drop(conn, 'no frame after the handshake')
    }, PROVE_WITHIN_MS).unref()
    this.d.core.log.info(p.guest ? 'tunnel: guest connected' : 'tunnel: device connected', { deviceId: hs.deviceId })
  }

  /** the live share behind a guest routing id, or null (unknown, revoked, expired, or no People) */
  private guestShare(guestId: string): ReturnType<GuestRelays['get']> | null {
    if (!this.d.guests) return null
    try {
      return this.d.guests.get(guestId)
    } catch {
      return null
    }
  }

  /**
   * A guest link's tunnel: commands run as that share's guest (the dispatcher limits it to its agent, and Watch to
   * reading), the stream shows that agent only. The share is looked up again on every call: once it is revoked or
   * expired the call is answered with that error and the tunnel closes.
   */
  private onGuestInner(conn: string, p: PhoneConn, inner: TunnelInner): void {
    let share: ReturnType<GuestRelays['get']>['share']
    try {
      if (!this.d.guests) throw new PrincipiaError('unauthorized', 'unknown share link')
      share = this.d.guests.get(p.deviceId).share
    } catch (e) {
      const err = PrincipiaError.from(e)
      if (inner.t === 'cmd') {
        const req = inner.req
        this.sendInner(conn, {
          t: 'cmd.res',
          id: inner.id,
          res: { status: 'error', error: err.toJSON(), meta: { cmd: req.cmd, requestId: newId('request'), protocol: PROTOCOL_VERSION, replayed: false, durationMs: 0 } },
        })
      }
      return this.drop(conn, err.code)
    }
    if (inner.t === 'cmd') {
      const id = inner.id
      void this.d.dispatcher.handle(CmdRequest.parse(inner.req), { kind: 'guest', share }).then((res) => this.sendInner(conn, { t: 'cmd.res', id, res: res.body }))
      return
    }
    if (inner.t !== 'stream.c') return this.drop(conn, 'bad frame')
    if (!p.stream) {
      const guestId = p.deviceId
      p.stream = this.d.stream.attachVirtual(
        { kind: 'guest', share },
        (text) => this.sendInner(conn, { t: 'stream.s', msg: JSON.parse(text) }),
        () => this.guestShare(guestId) !== null,
        () => {
          if (this.phones.get(conn) === p) this.drop(conn, 'revoked')
        },
      )
    }
    p.stream.receive(JSON.stringify(inner.msg))
  }

  private sendInner(conn: string, inner: TunnelInner): void {
    const p = this.phones.get(conn)
    if (!p?.keys) return
    const plain = Buffer.from(JSON.stringify(inner))
    if (plain.length > MAX_INNER_BYTES) return this.sendTooBig(conn, inner, plain.length)
    this.raw({ t: 'frame', conn, data: p.keys.send.seal(plain).toString('base64url') })
  }

  /**
   * A message over the relay's frame limit must never leave: the relay closes the socket it came on, and that socket
   * is every device's. Terminal output is cut in pieces (escape codes and box drawing grow a lot as JSON), an answer
   * becomes an error, and an event becomes a resync.
   */
  private sendTooBig(conn: string, inner: TunnelInner, bytes: number): void {
    if (inner.t === 'stream.s' && inner.msg.t === 'term.data' && inner.msg.data.length > 1) {
      const { agentId, start, data } = inner.msg
      const half = data.length >> 1
      this.sendInner(conn, { t: 'stream.s', msg: { t: 'term.data', agentId, start, data: data.slice(0, half) } })
      this.sendInner(conn, { t: 'stream.s', msg: { t: 'term.data', agentId, start: start + half, data: data.slice(half) } })
      return
    }
    this.d.core.log.warn('tunnel: message over the relay limit', { kind: inner.t === 'stream.s' ? inner.msg.t : inner.t, bytes })
    if (inner.t === 'cmd.res') {
      const error = new PrincipiaError('too_large', 'the answer is too large for the relay', { hint: 'ask for fewer items at a time' })
      this.sendInner(conn, { t: 'cmd.res', id: inner.id, res: { status: 'error', error: error.toJSON(), meta: inner.res.meta } })
    } else if (inner.t === 'stream.s' && inner.msg.t === 'event') {
      this.sendInner(conn, { t: 'stream.s', msg: { t: 'resync', seq: inner.msg.event.seq } })
    }
  }

  /** a pairing tunnel runs device.pair.complete for its own pairing and key only, as the public caller; then closes */
  private async onPairingCmd(conn: string, p: PhoneConn, id: number, req: CmdRequest): Promise<void> {
    const pairing = p.pairing!
    const args = (req.args ?? {}) as { pairingId?: unknown; boxPublicKey?: unknown }
    if (req.cmd !== 'device.pair.complete' || args.pairingId !== pairing.pairingId || args.boxPublicKey !== pairing.boxPublicKey) {
      return this.drop(conn, 'pairing only')
    }
    const res = await this.d.dispatcher.handle(CmdRequest.parse(req), { kind: 'public' })
    this.sendInner(conn, { t: 'cmd.res', id, res: res.body })
    if (res.body.status === 'ok') this.d.core.log.info('tunnel: device paired through the relay', { deviceId: p.deviceId })
  }

  private async onCmd(conn: string, p: PhoneConn, id: number, req: CmdRequest): Promise<void> {
    // the device is re-checked on every call: a revoked phone's open tunnel stops at once
    try {
      if (this.d.devices.get(p.deviceId).revokedAt) throw new PrincipiaError('revoked', 'this device was revoked')
    } catch (e) {
      this.drop(conn, PrincipiaError.from(e).code)
      return
    }
    const res = await this.d.dispatcher.handle(CmdRequest.parse(req), { kind: 'owner', deviceId: p.deviceId })
    this.sendInner(conn, { t: 'cmd.res', id, res: res.body })
  }
}
