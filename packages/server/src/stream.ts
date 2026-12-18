/**
 * WS /v1/stream: events (replayed from `since`, or `resync`) and terminal bytes (daemon ring offsets, so a reattach
 * gets exactly what it missed). Owners see everything; agents see their own project's agents; guests see only
 * their shared agent and never type. One writer per terminal (terminal.take).
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { daemon, PROTOCOL_VERSION, type PrincipiaEvent, PrincipiaError, StreamClientMsg, type StreamServerMsg, topicMatches, isCompatible } from '@principia/protocol'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Agents } from './agents.ts'
import type { Caller } from './auth.ts'
import type { Core } from './core.ts'
import type { DaemonClient } from './daemon/types.ts'
import { bearerOf, type Transport } from './http.ts'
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

interface Conn {
  id: string
  ws: SocketLike
  caller: Caller | null
  topics: Set<string>
  /** agentId -> procId attached */
  terms: Map<string, string>
}

export interface StreamDeps {
  core: Core
  agents: Agents
  daemon: DaemonClient
  terminals: Terminals
  serverId: () => string
  resolveBearer: (token: string) => Caller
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
  }

  /** for http.Server 'upgrade' */
  upgrade(transport: Transport, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!req.url || new URL(req.url, 'http://x').pathname !== '/v1/stream') {
      socket.destroy()
      return
    }
    let caller: Caller | null = null
    try {
      if (transport === 'unix') caller = { kind: 'owner', deviceId: null }
      else {
        const token = bearerOf(req.headers.authorization)
        if (token) caller = this.d.resolveBearer(token)
      }
    } catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, caller))
  }

  private accept(ws: WebSocket, caller: Caller | null): void {
    const conn: Conn = { id: `c_${randomToken(9)}`, ws, caller, topics: new Set(), terms: new Map() }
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
  attachVirtual(caller: Caller, send: (text: string) => void): { receive(raw: string): void; close(): void } {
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
      topics: new Set(),
      terms: new Map(),
    }
    const drop = () => {
      open = false
      this.conns.delete(conn)
      this.d.terminals.dropConn(conn.id)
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
        conn.caller = this.d.resolveBearer(msg.token)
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
        if (msg.since !== undefined) {
          const missed = this.d.core.bus.since(msg.since)
          if (missed === 'resync') this.send(conn, { t: 'resync', seq: this.d.core.bus.lastSeq() })
          else for (const ev of missed) if (this.wants(conn, ev)) this.send(conn, { t: 'event', event: ev })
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
        conn.terms.set(msg.agentId, procId)
        const size = await this.sizeOf(procId).catch(() => null)
        if (size) this.send(conn, { t: 'term.size', agentId: msg.agentId, ...size })
        let from = msg.from ?? 0
        for (;;) {
          const c = await this.d.daemon.request('read', { procId, from, max: daemon.ATTACH_CHUNK })
          if (!c.data) break
          this.send(conn, { t: 'term.data', agentId: msg.agentId, start: c.start, data: c.data })
          from = c.start + c.data.length
        }
        return
      }
      case 'term.detach':
        conn.terms.delete(msg.agentId)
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
    for (const conn of this.conns) if (this.wants(conn, ev)) this.send(conn, { t: 'event', event: ev })
  }

  private onTerminal(t: Parameters<Parameters<Agents['onTerminal']>[0]>[0]): void {
    for (const conn of this.conns) {
      if (conn.terms.get(t.agentId) !== t.procId) continue
      if (t.e === 'data') this.send(conn, { t: 'term.data', agentId: t.agentId, start: t.start, data: t.data })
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
