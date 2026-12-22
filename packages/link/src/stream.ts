/**
 * The live connection: events (numbered by `seq`, replayed with `since` after a reconnect) and terminal views
 * (re-attached from the last ring offset after a reconnect). Views are read-only; `termInput` sends keys only after
 * the caller made this connection the terminal's writer (terminal.take with `connId`). Reconnects with backoff.
 */
import { topicMatches, type EventBody, type StreamClientMsg, type StreamServerMsg } from '@principia/protocol'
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
}

export class EventStream {
  private readonly o: EventStreamOptions
  private conn: StreamConn | null = null
  private connected = false
  private stopped = true
  private attempt = 0
  private timer: unknown = null
  /** last event seq seen; 0 before the first hello */
  lastSeq = 0
  /** this connection's id from the server's hello (for terminal.take); null while disconnected */
  connId: string | null = null
  private readonly subs = new Set<Sub>()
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
    this.open()
  }

  stop(): void {
    this.stopped = true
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

  private send(msg: StreamClientMsg): void {
    this.conn?.send(msg)
  }

  private setConnected(v: boolean): void {
    if (this.connected === v) return
    this.connected = v
    this.o.onStatus?.(v)
  }

  private open(): void {
    this.conn = this.o.transport.openStream({
      onOpen: () => {},
      onMessage: (m) => this.handle(m),
      onClose: () => {
        this.conn = null
        this.connId = null
        this.setConnected(false)
        if (this.stopped) return
        const delay = (this.o.backoffMs ?? ((a) => Math.min(30_000, 1000 * 2 ** a)))(this.attempt++)
        this.timer = (this.o.setTimer ?? setTimeout)(() => {
          this.timer = null
          if (!this.stopped) this.open()
        }, delay)
      },
    })
  }

  private handle(m: StreamServerMsg): void {
    switch (m.t) {
      case 'hello': {
        this.attempt = 0
        this.connId = m.connId
        const first = this.lastSeq === 0
        this.setConnected(true)
        // the app reacts to everything it shows; replay what was missed since the last seq
        this.send({ t: 'sub', topics: ['*'], ...(first ? {} : { since: this.lastSeq }) })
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
