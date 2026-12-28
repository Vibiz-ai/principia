/**
 * WS /v1/stream: events (replayed from `since`, or `resync`) and terminal bytes (daemon ring offsets, so a reattach
 * gets exactly what it missed). Owners see everything; agents see their own project's agents; guests see only
 * their shared agent and never type. One writer per terminal (terminal.take).
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { daemon, PROTOCOL_VERSION, type PrincipiaEvent, PrincipiaError, StreamClientMsg, LIVE_TOPIC, type LiveMessage, type StreamServerMsg, topicMatches, isCompatible } from '@principia/protocol'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Agents } from './agents.ts'
import type { Caller } from './auth.ts'
import type { Core } from './core.ts'
import type { DaemonClient } from './daemon/types.ts'
import { guestEventBody } from './guest.ts'
import { bearerOf, resolveCaller, type Transport } from './http.ts'
import type { Terminals } from './terminals.ts'
import { randomToken } from './util.ts'

/** a client this far behind is dropped (it reconnects and replays) */
const MAX_BUFFERED = 8 * 1024 * 1024

/** what a connection needs of its socket: a ws WebSocket, or a virtual one (the relay tunnel) */
interface SocketLike {
  readonly readyState: number
  readonly OPEN: number
  readonly bufferedAmount: number
  send(data: string): void
  close(code?: number, reason?: string): void
  terminate(): void
}

type TermEvent = { e: 'data'; start: number; data: string } | { e: 'exit'; code: number | null; signal: number | null }

interface Conn {
  id: string
  ws: SocketLike
  caller: Caller | null
  /** the bearer token it authenticated with (re-checked: a revoked device or share loses its open streams) */
  token: string | null
  /** how it connected (the owner token counts on the unix socket only) */
  transport: Transport
  /** virtual connections (the relay tunnel): is the caller still allowed? */
  valid: (() => boolean) | null
  topics: Set<string>
  /** agentId -> procId attached */
  terms: Map<string, string>
  /** attaches replaying the backlog: live terminal events wait here so they never arrive before the history */
  attaching: Map<string, { procId: string; held: TermEvent[] }>
}

export interface StreamDeps {
  core: Core
  agents: Agents
  daemon: DaemonClient
  terminals: Terminals
  serverId: () => string
  resolveBearer: (token: string) => Caller
  /** the unix socket's owner token check (local-auth.ts) */
  isOwnerToken: (token: string | null) => boolean
}

export class Stream {
  private readonly d: StreamDeps
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })
  private conns = new Set<Conn>()
  private unsubs: (() => void)[] = []

  constructor(d: StreamDeps) {
    this.d = d
    this.unsubs.push(d.core.bus.subscribe((ev) => this.onEvent(ev)))
    this.unsubs.push(d.agents.onTerminal((t) => this.onTerminal(t)))
    this.unsubs.push(d.agents.onLive((l) => this.onLive(l)))
  }

  /** for http.Server 'upgrade' */
  upgrade(transport: Transport, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!req.url || new URL(req.url, 'http://x').pathname !== '/v1/stream') {
      socket.destroy()
      return
    }
    let caller: Caller | null = null
    let token: string | null = null
    try {
      token = bearerOf(req.headers.authorization)
      if (token) caller = resolveCaller(this.d, transport, token)
    } catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, caller, token, transport))
  }

  private accept(ws: WebSocket, caller: Caller | null, token: string | null, transport: Transport): void {
    const conn: Conn = { id: `c_${randomToken(9)}`, ws, caller, token, transport, valid: null, topics: new Set(), terms: new Map(), attaching: new Map() }
    this.conns.add(conn)
    this.registerOwner(conn)
    ws.on('message', (raw) => {
      void this.onMessage(conn, String(raw)).catch((e) => this.send(conn, { t: 'error', error: PrincipiaError.from(e).toJSON() }))
    })
    const drop = () => {
      this.conns.delete(conn)
      this.d.terminals.dropConn(conn.id)
    }
    ws.on('close', drop)
    ws.on('error', drop)
  }

  /**
   * A stream connection that is not a WebSocket: the relay tunnel carries StreamClientMsg / StreamServerMsg inside
   * its encrypted frames. `send` gets each server message as JSON text; feed client messages to `receive`.
   */
  attachVirtual(caller: Caller, send: (text: string) => void, valid: (() => boolean) | null = null, onClosed: () => void = () => undefined): { receive(raw: string): void; close(): void } {
    let open = true
    const conn: Conn = {
      id: `c_${randomToken(9)}`,
      ws: {
        get readyState() {
          return open ? 1 : 3
        },
        OPEN: 1,
        bufferedAmount: 0,
        send: (d) => open && send(d),
        close: () => drop(),
        terminate: () => drop(),
      },
      caller,
      token: null,
      transport: 'tcp',
      valid,
      topics: new Set(),
      terms: new Map(),
      attaching: new Map(),
    }
    const drop = () => {
      if (!open) return
      open = false
      this.conns.delete(conn)
      this.d.terminals.dropConn(conn.id)
      onClosed()
    }
    this.conns.add(conn)
    this.registerOwner(conn)
    return {
      receive: (raw) => {
        if (!open) return
        void this.onMessage(conn, raw).catch((e) => this.send(conn, { t: 'error', error: PrincipiaError.from(e).toJSON() }))
      },
      close: drop,
    }
  }

  /** owner connections can become a terminal's writer by their conn id (terminal.take {connId}) */
  private registerOwner(conn: Conn): void {
    if (conn.caller?.kind === 'owner') this.d.terminals.registerConn(conn.id, conn.caller.deviceId)
  }

  /** the PTY's size, from the daemon (null when it does not know the process) */
  private async sizeOf(procId: string): Promise<{ cols: number; rows: number } | null> {
    const { procs } = await this.d.daemon.request('list', {})
    const p = procs.find((x) => x.procId === procId)
    return p ? { cols: p.cols, rows: p.rows } : null
  }

  private send(conn: Conn, msg: StreamServerMsg): void {
    if (conn.ws.readyState !== conn.ws.OPEN) return
    if (conn.ws.bufferedAmount > MAX_BUFFERED) {
      conn.ws.close(1013, 'too far behind; reconnect')
      return
    }
    conn.ws.send(JSON.stringify(msg))
  }

  private async onMessage(conn: Conn, raw: string): Promise<void> {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new PrincipiaError('bad_request', 'not JSON')
    }
    const m = StreamClientMsg.safeParse(parsed)
    if (!m.success) throw new PrincipiaError('bad_request', 'not a stream message', { details: m.error.issues })
    const msg = m.data
    if (msg.t === 'hello') {
      if (!isCompatible(msg.protocol)) {
        this.send(conn, { t: 'error', error: { code: 'version_mismatch', message: `this server speaks ${PROTOCOL_VERSION}` } })
        conn.ws.close()
        return
      }
      if (msg.token && !conn.caller) {
        conn.caller = resolveCaller(this.d, conn.transport, msg.token)
        conn.token = msg.token
        this.registerOwner(conn)
      }
      this.send(conn, { t: 'hello', protocol: PROTOCOL_VERSION, serverId: this.d.serverId(), seq: this.d.core.bus.lastSeq(), connId: conn.id })
      return
    }
    if (msg.t === 'ping') {
      this.send(conn, { t: 'pong', id: msg.id })
      return
    }
    const caller = conn.caller
    if (!caller || caller.kind === 'public') throw new PrincipiaError('unauthorized', 'say hello with a token first')
    switch (msg.t) {
      case 'sub': {
        for (const t of msg.topics) conn.topics.add(t)
        // a client that opens a chat mid-reply sees what was written so far
        if (msg.topics.includes(LIVE_TOPIC)) for (const l of this.d.agents.liveNow()) this.sendLive(conn, l)
        if (msg.since !== undefined) {
          const missed = this.d.core.bus.since(msg.since)
          if (missed === 'resync') this.send(conn, { t: 'resync', seq: this.d.core.bus.lastSeq() })
          else for (const ev of missed) if (this.wants(conn, ev)) this.sendEvent(conn, ev)
        }
        return
      }
      case 'unsub':
        for (const t of msg.topics) conn.topics.delete(t)
        return
      case 'term.attach': {
        this.mayView(caller, msg.agentId)
        const procId = this.d.agents.procOf(msg.agentId)
        if (!procId) throw new PrincipiaError('conflict', 'the agent has no running process', { hint: 'read its transcript instead' })
        // live output during the replay is held back and sent after it, trimmed to what the replay did not cover
        conn.terms.delete(msg.agentId)
        const att = { procId, held: [] as TermEvent[] }
        conn.attaching.set(msg.agentId, att)
        let from = msg.from ?? 0
        try {
          const size = await this.sizeOf(procId).catch(() => null)
          if (size) this.send(conn, { t: 'term.size', agentId: msg.agentId, ...size })
          for (;;) {
            const c = await this.d.daemon.request('read', { procId, from, max: daemon.ATTACH_CHUNK })
            if (!c.data) break
            this.sendData(conn, msg.agentId, c.start, c.data)
            from = c.start + c.data.length
          }
        } finally {
          if (conn.attaching.get(msg.agentId) === att) conn.attaching.delete(msg.agentId)
        }
        let exited = false
        for (const ev of att.held) {
          if (ev.e === 'exit') {
            this.send(conn, { t: 'term.exit', agentId: msg.agentId, code: ev.code, signal: ev.signal })
            exited = true
            continue
          }
          if (ev.start + ev.data.length <= from) continue
          const data = ev.start < from ? ev.data.slice(from - ev.start) : ev.data
          const start = Math.max(ev.start, from)
          this.sendData(conn, msg.agentId, start, data)
          from = start + data.length
        }
        if (!exited) conn.terms.set(msg.agentId, procId)
        return
      }
      case 'term.detach':
        conn.terms.delete(msg.agentId)
        conn.attaching.delete(msg.agentId)
        return
      case 'term.input': {
        if (caller.kind !== 'owner') throw new PrincipiaError('forbidden', 'only the owner types into a terminal')
        if (!this.d.terminals.mayWrite(msg.agentId, conn.id, caller.deviceId)) throw new PrincipiaError('forbidden', 'another client is the writer of this terminal', { hint: 'terminal.take' })
        this.d.agents.write(msg.agentId, msg.data)
        return
      }
      case 'term.resize': {
        if (caller.kind !== 'owner') throw new PrincipiaError('forbidden', 'only the owner resizes a terminal')
        if (!this.d.terminals.isWriter(msg.agentId, conn.id, caller.deviceId)) return
        await this.d.agents.resize(msg.agentId, msg.cols, msg.rows)
        for (const c of this.conns) if (c.terms.has(msg.agentId)) this.send(c, { t: 'term.size', agentId: msg.agentId, cols: msg.cols, rows: msg.rows })
        return
      }
    }
  }

  private mayView(caller: Caller, agentId: string): void {
    if (caller.kind === 'owner') return
    if (caller.kind === 'guest' && caller.share.agentId === agentId) return
    if (caller.kind === 'agent' && !caller.agent.sandboxed && this.d.agents.get(agentId).projectId === caller.agent.projectId) return
    throw new PrincipiaError('forbidden', 'you may not view this terminal')
  }

  /** does this connection get this event? */
  private wants(conn: Conn, ev: PrincipiaEvent): boolean {
    const c = conn.caller
    if (!c || c.kind === 'public') return false
    if (![...conn.topics].some((t) => topicMatches(t, ev.body.type))) return false
    if (c.kind === 'owner') return true
    const b = ev.body
    const agentId = b.type === 'agent.created' || b.type === 'agent.updated' ? b.agent.id : b.type === 'agent.transcript' || b.type === 'terminal.writer' ? b.agentId : null
    if (!agentId) return false
    if (c.kind === 'guest') return agentId === c.share.agentId
    if (c.agent.sandboxed) return agentId === c.agent.id
    const projectId = b.type === 'agent.created' || b.type === 'agent.updated' ? b.agent.projectId : this.projectOf(agentId)
    return projectId === c.agent.projectId
  }

  private projectOf(agentId: string): string | null {
    return this.d.core.db.get<{ project_id: string }>('SELECT project_id FROM agents WHERE id = :id', { id: agentId })?.project_id ?? null
  }

  private onEvent(ev: PrincipiaEvent): void {
    for (const conn of this.conns) if (this.wants(conn, ev)) this.sendEvent(conn, ev)
  }

  private onLive(l: LiveMessage): void {
    for (const conn of this.conns) this.sendLive(conn, l)
  }

  /** the reply being written, to those who may read the agent's transcript; secrets masked for all but the owner */
  private sendLive(conn: Conn, l: LiveMessage): void {
    const c = conn.caller
    if (!c || !conn.topics.has(LIVE_TOPIC)) return
    try {
      this.mayView(c, l.agentId)
    } catch {
      return
    }
    this.send(conn, { t: 'agent.live', live: c.kind === 'owner' ? l : { ...l, text: this.d.core.redactor.mask(l.text) } })
  }

  /** guests get their agent's events with the agent trimmed to what a guest may see (guest.ts) */
  private sendEvent(conn: Conn, ev: PrincipiaEvent): void {
    this.send(conn, { t: 'event', event: conn.caller?.kind === 'guest' ? { ...ev, body: guestEventBody(ev.body) } : ev })
  }

  /**
   * Terminal bytes to one connection. Viewers other than the owner (guests, other agents) get project secrets
   * masked: same length, so the byte offsets stay true; a secret cut across two chunks is masked on both sides.
   */
  private sendData(conn: Conn, agentId: string, start: number, data: string): void {
    const out = conn.caller?.kind === 'owner' ? data : this.d.core.redactor.mask(data)
    this.send(conn, { t: 'term.data', agentId, start, data: out })
  }

  /**
   * Re-checks every connection's caller: a revoked or expired device, agent token or share loses its open streams
   * at once (called after device / share / contact changes, and on every tick for expiries).
   */
  revalidate(): void {
    for (const conn of [...this.conns]) {
      let ok = true
      if (conn.valid) ok = conn.valid()
      else if (conn.token) {
        try {
          conn.caller = resolveCaller(this.d, conn.transport, conn.token)
        } catch {
          ok = false
        }
      }
      if (ok) continue
      this.send(conn, { t: 'error', error: { code: 'revoked', message: 'this connection’s access was revoked or expired' } })
      this.conns.delete(conn)
      this.d.terminals.dropConn(conn.id)
      conn.ws.close(4001, 'revoked')
    }
  }

  private onTerminal(t: Parameters<Parameters<Agents['onTerminal']>[0]>[0]): void {
    for (const conn of this.conns) {
      const att = conn.attaching.get(t.agentId)
      if (att && att.procId === t.procId) {
        att.held.push(t.e === 'data' ? { e: 'data', start: t.start, data: t.data } : { e: 'exit', code: t.exit.code, signal: t.exit.signal })
        continue
      }
      if (conn.terms.get(t.agentId) !== t.procId) continue
      if (t.e === 'data') this.sendData(conn, t.agentId, t.start, t.data)
      else {
        this.send(conn, { t: 'term.exit', agentId: t.agentId, code: t.exit.code, signal: t.exit.signal })
        conn.terms.delete(t.agentId)
      }
    }
  }

  close(): void {
    for (const u of this.unsubs) u()
    for (const c of this.conns) c.ws.terminate()
    this.conns.clear()
    this.wss.close()
  }
}
