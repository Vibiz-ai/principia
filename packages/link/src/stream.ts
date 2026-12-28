/**
 * The live connection: events (numbered by `seq`, replayed with `since` after a reconnect) and terminal views
 * (re-attached from the last ring offset after a reconnect). Views are read-only; `termInput` sends keys only after
 * the caller made this connection the terminal's writer (terminal.take with `connId`). Reconnects with backoff.
 */
import { LIVE_TOPIC, topicMatches, type EventBody, type LiveMessage, type StreamClientMsg, type StreamServerMsg } from '@principia/protocol'
import type { StreamConn, Transport } from './transport.ts'

export type EventListener = (body: EventBody) => void
export type TermListener = (chunk: { start: number; data: string } | { exit: true; code: number | null } | { size: { cols: number; rows: number } }) => void

interface Sub {
  topics: string[]
  fn: EventListener
}

export interface EventStreamOptions {
  transport: Transport
  /** called after a `resync`: lists must be refetched */
  onResync?: () => void
  onStatus?: (connected: boolean) => void
  backoffMs?: (attempt: number) => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  /** how often a quiet connection is checked */
  heartbeatMs?: number
  /** how long the server has to answer: after the app came back, and to a routine check (it may wait behind an upload) */
  pongMs?: number
  heartbeatPongMs?: number
  /** how long a new connection has to get the server's hello before it is given up and tried again */
  helloMs?: number
}

export class EventStream {
  private readonly o: EventStreamOptions
  private conn: StreamConn | null = null
  private connected = false
  private stopped = true
  private attempt = 0
  private timer: unknown = null
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private pong: ReturnType<typeof setTimeout> | null = null
  private pongBy = 0
  private hello: ReturnType<typeof setTimeout> | null = null
  /** last event seq seen; 0 before the first hello */
  lastSeq = 0
  /** this connection's id from the server's hello (for terminal.take); null while disconnected */
  connId: string | null = null
  private readonly subs = new Set<Sub>()
  private readonly lives = new Set<(l: LiveMessage) => void>()
  private readonly terms = new Map<string, { offset: number; fns: Set<TermListener> }>()

  constructor(o: EventStreamOptions) {
    this.o = o
  }

  get isConnected(): boolean {
    return this.connected
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.heartbeat = setInterval(() => this.connected && this.check(this.routinePongMs(), true), this.o.heartbeatMs ?? 10_000)
    this.open()
  }

  /**
   * Is the connection really there? A phone's socket can die while the app sleeps without ever saying so: the chat
   * would just stop updating. Call it when the app comes back; no answer in time means a new connection, and a wait
   * between retries is cut short.
   */
  check(pongMs = this.o.pongMs ?? 8_000, routine = false): void {
    if (this.stopped) return
    if (!this.connected) {
      if (this.timer === null) return
      ;(this.o.clearTimer ?? clearTimeout)(this.timer as ReturnType<typeof setTimeout>)
      this.timer = null
      this.attempt = 0
      this.open()
      return
    }
    const by = Date.now() + pongMs
    if (this.pong !== null && this.pongBy <= by) return
    // a routine check is waiting: the app coming back wants to know sooner
    this.alive()
    this.pongBy = by
    this.send({ t: 'ping', id: Date.now() })
    this.pong = setTimeout(() => {
      this.pong = null
      if (this.stopped || !this.connected) return
      // an upload began meanwhile, and the answer waits behind it
      if (routine && pongMs < this.routinePongMs()) return this.check(this.routinePongMs(), true)
      this.restart()
    }, pongMs)
  }

  /** With nothing on its way, an answer is quick or the connection is gone. */
  private routinePongMs(): number {
    return this.o.transport.inflight === 0 ? (this.o.pongMs ?? 8_000) : (this.o.heartbeatPongMs ?? 30_000)
  }

  /** Drops the connection and opens a new one now: for an app that was away long enough for its socket to be dead. */
  restart(): void {
    if (this.stopped) return
    this.alive()
    this.helloDone()
    if (this.timer !== null) (this.o.clearTimer ?? clearTimeout)(this.timer as ReturnType<typeof setTimeout>)
    this.timer = null
    this.attempt = 0
    this.conn?.close()
    this.conn = null
    this.connId = null
    this.setConnected(false)
    this.o.transport.close()
    this.open()
  }

  private helloDone(): void {
    if (this.hello !== null) clearTimeout(this.hello)
    this.hello = null
  }

  private alive(): void {
    if (this.pong !== null) clearTimeout(this.pong)
    this.pong = null
  }

  stop(): void {
    this.stopped = true
    clearInterval(this.heartbeat)
    this.alive()
    this.helloDone()
    if (this.timer !== null) (this.o.clearTimer ?? clearTimeout)(this.timer as ReturnType<typeof setTimeout>)
    this.timer = null
    this.conn?.close()
    this.conn = null
    this.setConnected(false)
  }

  /** Listen to events whose type matches any of the topics ('agent' = agent.*, '*' = all). */
  on(topics: string[], fn: EventListener): () => void {
    const sub = { topics, fn }
    this.subs.add(sub)
    return () => this.subs.delete(sub)
  }

  /** Replies as agents write them (whole so far). */
  onLive(fn: (l: LiveMessage) => void): () => void {
    this.lives.add(fn)
    return () => this.lives.delete(fn)
  }

  /** Watch an agent's terminal (read-only). The first watcher attaches; the last one detaches. */
  watchTerminal(agentId: string, fn: TermListener): () => void {
    let t = this.terms.get(agentId)
    if (!t) {
      t = { offset: -1, fns: new Set() }
      this.terms.set(agentId, t)
      if (this.connected) this.send({ t: 'term.attach', agentId })
    }
    t.fns.add(fn)
    return () => {
      const cur = this.terms.get(agentId)
      if (!cur) return
      cur.fns.delete(fn)
      if (cur.fns.size === 0) {
        this.terms.delete(agentId)
        if (this.connected) this.send({ t: 'term.detach', agentId })
      }
    }
  }

  /** Keys for an agent's terminal; false when offline. The server refuses them unless this connection is the writer. */
  termInput(agentId: string, data: string): boolean {
    if (!this.connected || !this.conn) return false
    this.send({ t: 'term.input', agentId, data })
    return true
  }

  /** The size of the terminal, from the connection that holds it (others are ignored). */
  termResize(agentId: string, cols: number, rows: number): void {
    if (this.connected && this.conn) this.send({ t: 'term.resize', agentId, cols, rows })
  }

  private send(msg: StreamClientMsg): void {
    this.conn?.send(msg)
  }

  private setConnected(v: boolean): void {
    if (this.connected === v) return
    this.connected = v
    this.o.onStatus?.(v)
  }

  private open(): void {
    let over = false
    const closed = () => {
      if (over) return
      over = true
      this.alive()
      this.helloDone()
      this.conn = null
      this.connId = null
      this.setConnected(false)
      if (this.stopped) return
      const delay = (this.o.backoffMs ?? ((a) => Math.min(10_000, 500 * 2 ** a)))(this.attempt++)
      this.timer = (this.o.setTimer ?? setTimeout)(() => {
        this.timer = null
        if (!this.stopped) this.open()
      }, delay)
    }
    this.helloDone()
    // a route that leads nowhere (Tailscale switched off) can take minutes to say so
    this.hello = setTimeout(() => {
      this.hello = null
      this.conn?.close()
      this.o.transport.close()
      closed()
    }, this.o.helloMs ?? 12_000)
    this.conn = this.o.transport.openStream({
      onOpen: () => {},
      onMessage: (m) => {
        if (over) return
        this.alive()
        this.handle(m)
      },
      onClose: closed,
    })
  }

  private handle(m: StreamServerMsg): void {
    switch (m.t) {
      case 'hello': {
        this.attempt = 0
        this.helloDone()
        this.connId = m.connId
        const first = this.lastSeq === 0
        this.setConnected(true)
        // the app reacts to everything it shows; replay what was missed since the last seq
        this.send({ t: 'sub', topics: ['*', LIVE_TOPIC], ...(first ? {} : { since: this.lastSeq }) })
        if (first) this.lastSeq = m.seq
        for (const [agentId, t] of this.terms) this.send({ t: 'term.attach', agentId, ...(t.offset >= 0 ? { from: t.offset } : {}) })
        return
      }
      case 'event': {
        if (m.event.seq <= this.lastSeq) return
        this.lastSeq = m.event.seq
        for (const s of this.subs) if (s.topics.some((t) => topicMatches(t, m.event.body.type))) s.fn(m.event.body)
        return
      }
      case 'resync':
        this.lastSeq = m.seq
        this.o.onResync?.()
        return
      case 'agent.live':
        for (const fn of this.lives) fn(m.live)
        return
      case 'term.data': {
        const t = this.terms.get(m.agentId)
        if (!t) return
        // skip what we already have (a re-attach may overlap)
        let { start, data } = m
        if (t.offset >= 0 && start < t.offset) {
          const skip = t.offset - start
          if (skip >= data.length) return
          data = data.slice(skip)
          start = t.offset
        }
        t.offset = start + data.length
        for (const fn of t.fns) fn({ start, data })
        return
      }
      case 'term.exit': {
        const t = this.terms.get(m.agentId)
        if (t) for (const fn of t.fns) fn({ exit: true, code: m.code })
        return
      }
      case 'term.size': {
        const t = this.terms.get(m.agentId)
        if (t) for (const fn of t.fns) fn({ size: { cols: m.cols, rows: m.rows } })
        return
      }
      default:
        return
    }
  }
}
