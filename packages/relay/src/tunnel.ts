/**
 * Tunnel splicing. principiad keeps one outbound WS to /v1/tunnel/server and says a signed `hello`; phones connect to
 * /v1/tunnel/phone?serverId=…&deviceId=… and get spliced to that server by a fresh `conn` id. The relay moves opaque
 * base64url `data` both ways and never holds a tunnel key: the hs1/hs2 handshake and the ChaCha20-Poly1305 frames are
 * between the phone and the server (crypto.ts), so the relay sees only serverId, deviceId and conn ids.
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import {
  DeviceId,
  RELAY_PATHS,
  RELAY_PROTOCOL,
  RelayPhoneMsg,
  RelayServerMsg,
  TUNNEL_MAX_FRAME_BYTES,
  type RelayToServerMsg,
} from '@principia/protocol'
import { helloSigningString, serverIdOfKey, verifyDetached } from './crypto.ts'
import type { RelayStore } from './store.ts'

export interface TunnelHubOptions {
  store: RelayStore
  now?: () => number
  helloTimeoutMs?: number
  maxPhonesPerServer?: number
  /** phone connections to one server from one address at most (a stranger cannot fill the server's slots) */
  maxPhonesPerIp?: number
  /** a phone connection the server has not answered (hs2) within this long is closed */
  phoneHandshakeMs?: number
  /** the client address of an upgrade request (behind a proxy: from its forwarding header) */
  clientIp?: (req: IncomingMessage) => string
  heartbeatMs?: number
  log?: (msg: string) => void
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
} as const

interface ServerSession {
  serverId: string
  ws: WebSocket
  phones: Map<string, WebSocket>
  /** conn -> client address */
  ips: Map<string, string>
  /** conns the server has sent a frame to (the handshake answered) */
  answered: Set<string>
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
        session = { serverId: msg.serverId, ws, phones: new Map(), ips: new Map(), answered: new Set() }
        this.servers.set(msg.serverId, session)
        send(ws, { t: 'welcome', v: RELAY_PROTOCOL } satisfies RelayToServerMsg)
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
            session.phones.delete(msg.conn)
            session.ips.delete(msg.conn)
            session.answered.delete(msg.conn)
            phone.close(CLOSE.closedByServer, (msg.reason ?? 'closed').slice(0, 100))
          }
          return
        }
        case 'ping':
          return send(ws, { t: 'pong' } satisfies RelayToServerMsg)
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
    // the serverId is the hash of the key: nobody can bind (squat) another server's id
    if (serverIdOfKey(msg.key) !== msg.serverId) return false
    if (!verifyDetached(helloSigningString(msg.serverId, msg.at), msg.sig, msg.key)) return false
    try {
      return (await this.opts.store.bindServer(msg.serverId, msg.key, this.now())) === msg.key
    } catch (e) {
      this.log(`hello store error: ${(e as Error).message}`)
      return false
    }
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
    const session = this.servers.get(serverId)
    if (!session) {
      send(ws, { t: 'offline' } satisfies RelayPhoneMsg)
      return ws.close(CLOSE.offline, 'server offline')
    }
    if (session.phones.size >= (this.opts.maxPhonesPerServer ?? 64)) return ws.close(CLOSE.tryLater, 'too many connections')
    let fromIp = 0
    for (const x of session.ips.values()) if (x === ip) fromIp++
    if (fromIp >= (this.opts.maxPhonesPerIp ?? 8)) return ws.close(CLOSE.tryLater, 'too many connections from this address')
    const conn = randomBytes(9).toString('base64url')
    session.phones.set(conn, ws)
    session.ips.set(conn, ip)
    send(session.ws, { t: 'open', conn, deviceId } satisfies RelayToServerMsg)
    // the server answers a real phone's handshake at once; an idle or unknown one does not keep a slot
    const hsTimer = setTimeout(() => {
      if (session.phones.get(conn) === ws && !session.answered.has(conn)) ws.close(CLOSE.policy, 'handshake timeout')
    }, this.opts.phoneHandshakeMs ?? 15_000)
    hsTimer.unref()

    ws.on('message', (data) => {
      const parsed = RelayPhoneMsg.safeParse(parseJson(data))
      if (!parsed.success) return ws.close(CLOSE.policy, 'bad message')
      const msg = parsed.data
      if (msg.t === 'frame') send(session.ws, { t: 'frame', conn, data: msg.data } satisfies RelayToServerMsg)
      else if (msg.t === 'ping') send(ws, { t: 'pong' } satisfies RelayPhoneMsg)
    })
    ws.on('close', () => {
      clearTimeout(hsTimer)
      session.ips.delete(conn)
      session.answered.delete(conn)
      if (session.phones.get(conn) === ws) {
        session.phones.delete(conn)
        send(session.ws, { t: 'close', conn } satisfies RelayToServerMsg)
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
