/**
 * Tunnel splicing. principiad keeps one outbound WS to /v1/tunnel/server and says a signed `hello`; phones connect to
 * /v1/tunnel/phone?serverId=…&deviceId=…, prove their relay ticket ({t:'auth'}, checked against the hashes the server
 * sent in {t:'devices'}) and only then get a slot and are spliced to that server by a fresh `conn` id. The relay moves opaque
 * base64url `data` both ways and never holds a tunnel key: the hs1/hs2 handshake and the ChaCha20-Poly1305 frames are
 * between the phone and the server (crypto.ts), so the relay sees only serverId, deviceId and conn ids.
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import {
  DeviceId,
  RELAY_PATHS,
  RELAY_PROTOCOL,
  RELAY_PHONE_AUTH_MS,
  RelayPhoneMsg,
  RelayServerMsg,
  TUNNEL_MAX_FRAME_BYTES,
  type RelayToServerMsg,
} from '@principia/protocol'
import { helloSigningString, serverIdOfKey, sha256Hex, verifyDetached } from './crypto.ts'

export interface TunnelHubOptions {
  now?: () => number
  helloTimeoutMs?: number
  maxPhonesPerServer?: number
  /** phone connections to one server from one address at most (a stranger cannot fill the server's slots) */
  maxPhonesPerIp?: number
  /** a phone connection the server has not answered (hs2) within this long is closed */
  phoneHandshakeMs?: number
  /** a phone that has not proven its relay ticket within this long is closed (it holds no server slot meanwhile) */
  phoneAuthMs?: number
  /** phone connections still proving their ticket, per client address (they hold a socket only) */
  maxPendingPerIp?: number
  /** connections per device on one server */
  maxPhonesPerDevice?: number
  /** the client address of an upgrade request (behind a proxy: from its forwarding header) */
  clientIp?: (req: IncomingMessage) => string
  heartbeatMs?: number
  log?: (msg: string) => void
  /** this deployment's revision (Cloud Run K_REVISION), told to servers in `welcome` */
  revision?: string
}

/** WS close codes the relay uses. */
export const CLOSE = {
  policy: 1008,
  tooBig: 1009,
  tryLater: 1013,
  /** the server reconnected; this older socket is done */
  replaced: 4000,
  /** the phone's server is not connected */
  offline: 4004,
  /** the server closed this phone's conn */
  closedByServer: 4001,
  /** no valid relay ticket for this device */
  unauthorized: 4003,
} as const

interface ServerSession {
  serverId: string
  ws: WebSocket
  phones: Map<string, WebSocket>
  /** conn -> client address */
  ips: Map<string, string>
  /** conns the server has sent a frame to (the handshake answered) */
  answered: Set<string>
  /** conn -> deviceId */
  devices: Map<string, string>
  /** deviceId -> sha256 hex of its relay ticket (from the server's `devices`) */
  tickets: Map<string, string>
}

const AUTH_SKEW_MS = 60_000

function send(ws: WebSocket, msg: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
}

function parseJson(data: RawData): unknown {
  try {
    return JSON.parse(data.toString())
  } catch {
    return undefined
  }
}

export class TunnelHub {
  private readonly wss: WebSocketServer
  private readonly servers = new Map<string, ServerSession>()
  private readonly alive = new WeakMap<WebSocket, boolean>()
  /** client address -> phone connections still proving their ticket */
  private readonly pending = new Map<string, number>()
  private readonly heartbeat: NodeJS.Timeout
  private readonly now: () => number
  private readonly log: (msg: string) => void
  private readonly opts: TunnelHubOptions

  constructor(opts: TunnelHubOptions) {
    this.opts = opts
    this.now = opts.now ?? Date.now
    this.log = opts.log ?? (() => {})
    this.wss = new WebSocketServer({ noServer: true, maxPayload: TUNNEL_MAX_FRAME_BYTES })
    this.heartbeat = setInterval(() => this.sweep(), opts.heartbeatMs ?? 30_000)
    this.heartbeat.unref()
  }

  /** Route this hub's two paths on an http server's `upgrade`; other paths get a 404 and are dropped. */
  attach(server: HttpServer): void {
    server.on('upgrade', (req, socket, head) => {
      if (!this.handleUpgrade(req, socket, head)) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
        socket.destroy()
      }
    })
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? '/', 'http://relay')
    if (url.pathname === RELAY_PATHS.server) {
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onServer(ws))
      return true
    }
    if (url.pathname === RELAY_PATHS.phone) {
      const serverId = url.searchParams.get('serverId') ?? ''
      const deviceId = url.searchParams.get('deviceId') ?? ''
      const ip = this.opts.clientIp ? this.opts.clientIp(req) : (req.socket.remoteAddress ?? '')
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onPhone(ws, serverId, deviceId, ip))
      return true
    }
    return false
  }

  /** Connected servers and their phone counts (routing ids only). */
  stats(): { serverId: string; phones: number }[] {
    return [...this.servers.values()].map((s) => ({ serverId: s.serverId, phones: s.phones.size }))
  }

  close(): void {
    clearInterval(this.heartbeat)
    for (const ws of this.wss.clients) ws.terminate()
    this.servers.clear()
    this.wss.close()
  }

  // ---- server side ----

  private onServer(ws: WebSocket): void {
    this.track(ws)
    let session: ServerSession | null = null
    let verifying = false
    const timer = setTimeout(() => {
      if (!session) ws.close(CLOSE.policy, 'hello timeout')
    }, this.opts.helloTimeoutMs ?? 10_000)

    ws.on('message', async (data) => {
      const parsed = RelayServerMsg.safeParse(parseJson(data))
      if (!parsed.success) return ws.close(CLOSE.policy, 'bad message')
      const msg = parsed.data
      if (!session) {
        if (msg.t !== 'hello' || verifying) return ws.close(CLOSE.policy, 'hello first')
        verifying = true
        const ok = await this.verifyHello(msg)
        clearTimeout(timer)
        if (!ok) return ws.close(CLOSE.policy, 'bad hello')
        if (ws.readyState !== WebSocket.OPEN) return
        const old = this.servers.get(msg.serverId)
        if (old) this.dropServer(old, CLOSE.replaced, 'replaced')
        session = { serverId: msg.serverId, ws, phones: new Map(), ips: new Map(), answered: new Set(), devices: new Map(), tickets: new Map() }
        this.servers.set(msg.serverId, session)
        send(ws, { t: 'welcome', v: RELAY_PROTOCOL, ...(this.opts.revision ? { rev: this.opts.revision } : {}) } satisfies RelayToServerMsg)
        this.log(`server up ${msg.serverId}`)
        return
      }
      switch (msg.t) {
        case 'hello':
          return ws.close(CLOSE.policy, 'hello twice')
        case 'frame': {
          const phone = session.phones.get(msg.conn)
          if (phone) {
            session.answered.add(msg.conn)
            send(phone, { t: 'frame', data: msg.data } satisfies RelayPhoneMsg)
          }
          return
        }
        case 'close': {
          const phone = session.phones.get(msg.conn)
          if (phone) {
            this.forget(session, msg.conn)
            phone.close(CLOSE.closedByServer, (msg.reason ?? 'closed').slice(0, 100))
          }
          return
        }
        case 'ping':
          return send(ws, { t: 'pong' } satisfies RelayToServerMsg)
        case 'devices': {
          const s = session
          s.tickets = new Map(msg.tickets.map((x) => [x.deviceId, x.hash]))
          // a device that left the list (revoked) or whose ticket changed loses its open conns at once
          for (const [conn, deviceId] of s.devices) {
            if (s.tickets.has(deviceId)) continue
            const phone = s.phones.get(conn)
            this.forget(s, conn)
            send(s.ws, { t: 'close', conn, reason: 'device no longer allowed' } satisfies RelayToServerMsg)
            phone?.close(CLOSE.unauthorized, 'device no longer allowed')
          }
          return
        }
      }
    })

    ws.on('close', () => {
      clearTimeout(timer)
      if (session && this.servers.get(session.serverId) === session) {
        this.servers.delete(session.serverId)
        this.dropServer(session, CLOSE.offline, 'server offline')
        this.log(`server down ${session.serverId}`)
      }
    })
    ws.on('error', () => ws.terminate())
  }

  private async verifyHello(msg: Extract<RelayServerMsg, { t: 'hello' }>): Promise<boolean> {
    const at = Date.parse(msg.at)
    if (!Number.isFinite(at) || Math.abs(this.now() - at) > AUTH_SKEW_MS) return false
    // the serverId IS the hash of the key: nobody can claim another server's id, and nothing is bound on first use
    if (serverIdOfKey(msg.key) !== msg.serverId) return false
    return verifyDetached(helloSigningString(msg.serverId, msg.at), msg.sig, msg.key)
  }

  private forget(s: ServerSession, conn: string): void {
    s.phones.delete(conn)
    s.ips.delete(conn)
    s.answered.delete(conn)
    s.devices.delete(conn)
  }

  /** Close a server session's phones (they learn it is offline) and, if still open, its socket. */
  private dropServer(s: ServerSession, code: number, reason: string): void {
    for (const phone of s.phones.values()) {
      send(phone, { t: 'offline' } satisfies RelayPhoneMsg)
      phone.close(CLOSE.offline, 'server offline')
    }
    s.phones.clear()
    if (s.ws.readyState === WebSocket.OPEN) s.ws.close(code, reason)
  }

  // ---- phone side ----

  private onPhone(ws: WebSocket, serverId: string, deviceId: string, ip: string): void {
    this.track(ws)
    if (!serverId || !DeviceId.safeParse(deviceId).success) return ws.close(CLOSE.policy, 'serverId and deviceId required')
    if (!this.servers.get(serverId)) {
      send(ws, { t: 'offline' } satisfies RelayPhoneMsg)
      return ws.close(CLOSE.offline, 'server offline')
    }
    // until its ticket checks out, a phone holds a socket only: no server slot, nothing sent to the server
    const pendingHere = this.pending.get(ip) ?? 0
    if (pendingHere >= (this.opts.maxPendingPerIp ?? 16)) return ws.close(CLOSE.tryLater, 'too many connections from this address')
    this.pending.set(ip, pendingHere + 1)
    let unpend = () => {
      unpend = () => {}
      const n = (this.pending.get(ip) ?? 1) - 1
      if (n <= 0) this.pending.delete(ip)
      else this.pending.set(ip, n)
    }
    const authTimer = setTimeout(() => ws.close(CLOSE.unauthorized, 'auth timeout'), this.opts.phoneAuthMs ?? RELAY_PHONE_AUTH_MS)
    authTimer.unref()
    let conn: string | null = null
    let session: ServerSession | null = null
    let hsTimer: NodeJS.Timeout | null = null

    const admit = (ticket: string): void => {
      clearTimeout(authTimer)
      unpend()
      const s = this.servers.get(serverId)
      if (!s) {
        send(ws, { t: 'offline' } satisfies RelayPhoneMsg)
        return ws.close(CLOSE.offline, 'server offline')
      }
      const want = s.tickets.get(deviceId)
      const got = Buffer.from(sha256Hex(ticket), 'hex')
      if (!want || !timingSafeEqual(Buffer.from(want, 'hex'), got)) return ws.close(CLOSE.unauthorized, 'no valid relay ticket for this device')
      if (s.phones.size >= (this.opts.maxPhonesPerServer ?? 64)) return ws.close(CLOSE.tryLater, 'too many connections')
      let fromIp = 0
      for (const x of s.ips.values()) if (x === ip) fromIp++
      if (fromIp >= (this.opts.maxPhonesPerIp ?? 8)) return ws.close(CLOSE.tryLater, 'too many connections from this address')
      let fromDevice = 0
      for (const x of s.devices.values()) if (x === deviceId) fromDevice++
      if (fromDevice >= (this.opts.maxPhonesPerDevice ?? 4)) return ws.close(CLOSE.tryLater, 'too many connections for this device')
      const c = randomBytes(9).toString('base64url')
      conn = c
      session = s
      s.phones.set(c, ws)
      s.ips.set(c, ip)
      s.devices.set(c, deviceId)
      send(s.ws, { t: 'open', conn: c, deviceId } satisfies RelayToServerMsg)
      send(ws, { t: 'ready' } satisfies RelayPhoneMsg)
      // the server answers a real phone's handshake at once; an idle one does not keep a slot
      hsTimer = setTimeout(() => {
        if (s.phones.get(c) === ws && !s.answered.has(c)) ws.close(CLOSE.policy, 'handshake timeout')
      }, this.opts.phoneHandshakeMs ?? 15_000)
      hsTimer.unref()
    }

    ws.on('message', (data) => {
      const parsed = RelayPhoneMsg.safeParse(parseJson(data))
      if (!parsed.success) return ws.close(CLOSE.policy, 'bad message')
      const msg = parsed.data
      if (msg.t === 'ping') return send(ws, { t: 'pong' } satisfies RelayPhoneMsg)
      if (!conn || !session) {
        if (msg.t !== 'auth') return ws.close(CLOSE.unauthorized, 'auth first')
        if (session === null && conn === null && ws.readyState === WebSocket.OPEN) return admit(msg.ticket)
        return
      }
      if (msg.t === 'frame') send(session.ws, { t: 'frame', conn, data: msg.data } satisfies RelayToServerMsg)
    })
    ws.on('close', () => {
      clearTimeout(authTimer)
      if (hsTimer) clearTimeout(hsTimer)
      unpend()
      if (!conn || !session) return
      const s = session
      if (s.phones.get(conn) === ws) {
        this.forget(s, conn)
        send(s.ws, { t: 'close', conn } satisfies RelayToServerMsg)
      } else {
        s.ips.delete(conn)
        s.answered.delete(conn)
      }
    })
    ws.on('error', () => ws.terminate())
  }

  // ---- liveness ----

  private track(ws: WebSocket): void {
    this.alive.set(ws, true)
    ws.on('pong', () => this.alive.set(ws, true))
  }

  private sweep(): void {
    for (const ws of this.wss.clients) {
      if (this.alive.get(ws) === false) {
        ws.terminate()
        continue
      }
      this.alive.set(ws, false)
      ws.ping()
    }
  }
}
