/**
 * DaemonClient over the session daemon's unix socket (JSON lines, docs/V2.md §7.5). Reconnects with backoff; every
 * reconnect fires onConnect so principiad re-attaches. Requests made while disconnected fail with `unavailable`.
 */
import { connect, type Socket } from 'node:net'
import { daemon, PrincipiaError } from '@principia/protocol'
import type { DaemonClient, DaemonMethod, DaemonParams, DaemonResult } from './types.ts'

const REQUEST_TIMEOUT_MS = 30_000

export class SocketDaemonClient implements DaemonClient {
  private sock: Socket | null = null
  private helloMsg: daemon.DaemonHello | null = null
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout }>()
  private evs = new Set<(ev: daemon.DaemonEvent) => void>()
  private conns = new Set<() => void>()
  private closed = false
  private backoff = 250
  private readonly path: string
  private readonly clientName: string

  constructor(path: string, clientName = 'principiad') {
    this.path = path
    this.clientName = clientName
    this.dial()
  }

  private dial(): void {
    if (this.closed) return
    const sock = connect(this.path)
    sock.setEncoding('utf8')
    const reader = new daemon.LineReader(
      (o) => this.onLine(o),
      () => sock.destroy(),
    )
    sock.on('connect', () => {
      sock.write(daemon.encodeLine({ t: 'hello', proto: daemon.DAEMON_PROTO, minor: daemon.DAEMON_PROTO_MINOR, client: this.clientName, role: 'server' }))
    })
    sock.on('data', (d: string) => reader.push(d))
    sock.on('error', () => undefined)
    sock.on('close', () => {
      if (this.sock === sock) this.sock = null
      this.helloMsg = null
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new PrincipiaError('unavailable', 'session daemon connection closed'))
      }
      this.pending.clear()
      if (!this.closed) {
        setTimeout(() => this.dial(), this.backoff).unref()
        this.backoff = Math.min(this.backoff * 2, 5000)
      }
    })
    this.sock = sock
  }

  private onLine(o: unknown): void {
    const msg = daemon.DaemonServerMsg.safeParse(o)
    if (!msg.success) return
    const m = msg.data
    if (m.t === 'hello') {
      this.helloMsg = m
      this.backoff = 250
      for (const fn of this.conns) fn()
    } else if (m.t === 'refuse') {
      this.sock?.destroy()
    } else if (m.t === 'res') {
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      clearTimeout(p.timer)
      if (m.ok) p.resolve(m.r)
      else p.reject(PrincipiaError.from(m.e))
    } else if (m.t === 'ev') {
      for (const fn of this.evs) fn(m)
    }
  }

  request<M extends DaemonMethod>(m: M, p: DaemonParams<M>): Promise<DaemonResult<M>> {
    const sock = this.sock
    if (!sock || !this.helloMsg) return Promise.reject(new PrincipiaError('unavailable', 'session daemon is not connected'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new PrincipiaError('timeout', `session daemon did not answer ${m}`))
      }, REQUEST_TIMEOUT_MS)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      sock.write(daemon.encodeLine({ t: 'req', id, m, p }))
    })
  }

  cast(m: 'write' | 'mark', p: DaemonParams<'write'> | DaemonParams<'mark'>): void {
    if (this.sock && this.helloMsg) this.sock.write(daemon.encodeLine({ t: 'cast', m, p }))
  }

  onEvent(fn: (ev: daemon.DaemonEvent) => void): () => void {
    this.evs.add(fn)
    return () => this.evs.delete(fn)
  }
  onConnect(fn: () => void): () => void {
    this.conns.add(fn)
    return () => this.conns.delete(fn)
  }
  connected(): boolean {
    return this.helloMsg !== null
  }
  hello(): daemon.DaemonHello | null {
    return this.helloMsg
  }
  close(): void {
    this.closed = true
    this.sock?.destroy()
  }
}
