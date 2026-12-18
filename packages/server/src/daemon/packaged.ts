/**
 * The production DaemonClient: @principia/daemon's own client behind principiad's `DaemonClient` interface.
 *
 * It finds the daemon through its sessions files (discoverDaemons: the one taking new spawns first, so after an
 * upgrade principiad talks to the new daemon) and falls back to the fixed socket path. It reconnects with backoff
 * whenever the connection drops, and fires onConnect after every (re)connect so principiad re-attaches its agents.
 */
import { daemon, PrincipiaError } from '@principia/protocol'
import { DaemonClient as Conn, discoverDaemons } from '@principia/daemon/client'
import type { DaemonClient, DaemonMethod, DaemonParams, DaemonResult } from './types.ts'

export interface PackagedDaemonOptions {
  runDir: string
  /** used when no sessions file names a live daemon */
  socketPath: string
  clientName?: string
}

export class PackagedDaemonClient implements DaemonClient {
  private conn: Conn | null = null
  private closed = false
  private backoff = 250
  private dialing = false
  private evs = new Set<(ev: daemon.DaemonEvent) => void>()
  private conns = new Set<() => void>()
  private readonly o: PackagedDaemonOptions

  constructor(o: PackagedDaemonOptions) {
    this.o = o
    void this.dial()
  }

  /** resolves once the first connection attempt settled (connected or not) */
  ready: Promise<void> = Promise.resolve()

  private candidates(): string[] {
    let found: string[] = []
    try {
      found = discoverDaemons(this.o.runDir)
        .filter((d) => !d.retiring)
        .map((d) => d.socket)
    } catch {
      found = []
    }
    return [...new Set([...found, this.o.socketPath])]
  }

  private dial(): Promise<void> {
    if (this.closed || this.dialing) return this.ready
    this.dialing = true
    this.ready = (async () => {
      for (const path of this.candidates()) {
        try {
          const c = await Conn.connect(path, { client: this.o.clientName ?? 'principiad', role: 'server', timeoutMs: 3000 })
          if (this.closed) {
            c.close()
            return
          }
          this.conn = c
          this.backoff = 250
          c.onAnyEvent((ev) => {
            for (const fn of this.evs) fn(ev)
          })
          c.onClose(() => {
            if (this.conn === c) this.conn = null
            this.retry()
          })
          for (const fn of this.conns) fn()
          return
        } catch {
          /* try the next one */
        }
      }
      this.retry()
    })().finally(() => {
      this.dialing = false
    })
    return this.ready
  }

  private retry(): void {
    if (this.closed) return
    const wait = this.backoff
    this.backoff = Math.min(this.backoff * 2, 5000)
    setTimeout(() => void this.dial(), wait).unref()
  }

  request<M extends DaemonMethod>(m: M, p: DaemonParams<M>): Promise<DaemonResult<M>> {
    const c = this.conn
    if (!c || c.closed) return Promise.reject(new PrincipiaError('unavailable', 'the session daemon is not connected'))
    return c.request(m, p as never, 30_000) as Promise<DaemonResult<M>>
  }

  cast(m: 'write' | 'mark', p: DaemonParams<'write'> | DaemonParams<'mark'>): void {
    const c = this.conn
    if (!c || c.closed) return
    if (m === 'write') {
      const w = p as DaemonParams<'write'>
      c.write(w.procId, w.data)
    } else {
      const k = p as DaemonParams<'mark'>
      c.mark(k.procId, k.offset, k.log)
    }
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
    return this.conn !== null && !this.conn.closed
  }
  hello(): daemon.DaemonHello | null {
    return this.connected() ? this.conn!.hello : null
  }
  close(): void {
    this.closed = true
    this.conn?.close()
    this.conn = null
  }
}
