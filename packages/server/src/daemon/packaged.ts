/**
 * The production DaemonClient: @principia/daemon's own client behind principiad's `DaemonClient` interface.
 *
 * It finds daemons through their sessions files (discoverDaemons) and falls back to the fixed socket path. After an
 * upgrade handover (§7.5) there can be two: the new daemon takes every new spawn (the primary), and a retiring one
 * keeps serving the processes it already holds until they end. principiad talks to both: `list` merges them, every
 * per-process call goes to the daemon that holds that process, and events come from all of them. A retiring daemon
 * is never asked to spawn.
 *
 * It reconnects with backoff whenever the primary connection drops (or the primary starts retiring), and fires
 * onConnect after every (re)connect so principiad re-attaches its agents.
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

const PER_PROC = new Set<DaemonMethod>(['attach', 'read', 'detach', 'release', 'resize', 'signal', 'meta'])

export class PackagedDaemonClient implements DaemonClient {
  private conn: Conn | null = null
  /** retiring daemons still holding processes, by daemon pid */
  private retired = new Map<number, Conn>()
  /** which connection holds a process (learned from list and spawn) */
  private owner = new Map<string, Conn>()
  private closed = false
  private backoff = 250
  private dialing = false
  private evs = new Set<(ev: daemon.DaemonEvent) => void>()
  private conns = new Set<() => void>()
  /** spawns waiting for a daemon's answer: onConnect waits for them (see notifyConnected) */
  private inflight = new Set<Promise<unknown>>()
  private readonly o: PackagedDaemonOptions

  constructor(o: PackagedDaemonOptions) {
    this.o = o
    void this.dial()
  }

  /** resolves once the first connection attempt settled (connected or not) */
  ready: Promise<void> = Promise.resolve()

  private found(): { primary: string[]; retiring: { pid: number; socket: string }[] } {
    let all: { pid: number; socket: string; retiring: boolean }[] = []
    try {
      all = discoverDaemons(this.o.runDir)
    } catch {
      all = []
    }
    const primary = all.filter((d) => !d.retiring).map((d) => d.socket)
    return { primary: [...new Set([...primary, this.o.socketPath])], retiring: all.filter((d) => d.retiring).map((d) => ({ pid: d.pid, socket: d.socket })) }
  }

  private async open(path: string): Promise<Conn> {
    const c = await Conn.connect(path, { client: this.o.clientName ?? 'principiad', role: 'server', timeoutMs: 3000 })
    c.onAnyEvent((ev) => {
      for (const fn of this.evs) fn(ev)
    })
    return c
  }

  private dial(): Promise<void> {
    if (this.closed || this.dialing) return this.ready
    this.dialing = true
    this.ready = (async () => {
      // the primary, if it is retiring now, stays as a retired connection for the processes it keeps
      const old = this.conn
      if (old && !old.closed) {
        const st = await old.request('status', {}, 3000).catch(() => null)
        if (st && !st.retiring) return
        this.retired.set(st?.pid ?? old.hello.pid, old)
        this.conn = null
      }
      const { primary, retiring } = this.found()
      // every retiring daemon: its processes are still ours to read, write and signal
      for (const d of retiring) {
        if (this.retired.get(d.pid)?.closed === false) continue
        try {
          const c = await this.open(d.socket)
          if (this.closed) return c.close()
          this.retired.set(d.pid, c)
          c.onClose(() => {
            if (this.retired.get(d.pid) === c) this.retired.delete(d.pid)
          })
        } catch {
          /* gone meanwhile */
        }
      }
      for (const path of primary) {
        try {
          const c = await this.open(path)
          if (this.closed) return c.close()
          this.conn = c
          this.backoff = 250
          c.onClose(() => {
            if (this.conn === c) this.conn = null
            this.retry()
          })
          void this.notifyConnected()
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

  /**
   * onConnect listeners (principiad's reconcile) run only once no spawn is waiting for an answer: principiad records
   * a procId before it asks the daemon, so a reconcile that lists the daemon's processes before a spawn answered would
   * take that agent for one whose process is gone and resume it a second time.
   */
  private async notifyConnected(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight])
    if (this.closed || !this.connected()) return
    for (const fn of this.conns) fn()
  }

  private retry(): void {
    if (this.closed) return
    const wait = this.backoff
    this.backoff = Math.min(this.backoff * 2, 5000)
    setTimeout(() => void this.dial(), wait).unref()
  }

  private live(): Conn[] {
    const out: Conn[] = []
    if (this.conn && !this.conn.closed) out.push(this.conn)
    for (const c of this.retired.values()) if (!c.closed) out.push(c)
    return out
  }

  /** the connection that holds this process (its daemon), else the primary */
  private connFor(procId: string): Conn | null {
    const o = this.owner.get(procId)
    if (o && !o.closed) return o
    return this.conn && !this.conn.closed ? this.conn : null
  }

  async request<M extends DaemonMethod>(m: M, p: DaemonParams<M>): Promise<DaemonResult<M>> {
    if (m === 'list') {
      const all = this.live()
      if (!all.length) throw new PrincipiaError('unavailable', 'the session daemon is not connected')
      const procs: daemon.ProcInfo[] = []
      for (const c of all) {
        try {
          const r = (await c.request('list', {}, 30_000)) as { procs: daemon.ProcInfo[] }
          for (const pr of r.procs) {
            this.owner.set(pr.procId, c)
            procs.push(pr)
          }
        } catch (e) {
          if (c === this.conn) throw e
        }
      }
      return { procs } as DaemonResult<M>
    }
    if (PER_PROC.has(m)) {
      const procId = (p as { procId: string }).procId
      const c = this.connFor(procId)
      if (!c) throw new PrincipiaError('unavailable', 'the session daemon is not connected')
      const r = (await c.request(m, p as never, 30_000)) as DaemonResult<M>
      if (m === 'release') this.owner.delete(procId)
      return r
    }
    if (m === 'spawn') {
      const job = this.primaryRequest(m, p)
      this.inflight.add(job)
      try {
        return await job
      } finally {
        this.inflight.delete(job)
      }
    }
    return this.primaryRequest(m, p)
  }

  private async primaryRequest<M extends DaemonMethod>(m: M, p: DaemonParams<M>): Promise<DaemonResult<M>> {
    const c = this.conn
    if (!c || c.closed) throw new PrincipiaError('unavailable', 'the session daemon is not connected')
    try {
      const r = (await c.request(m, p as never, 30_000)) as DaemonResult<M>
      if (m === 'spawn') this.owner.set((p as { procId: string }).procId, c)
      return r
    } catch (e) {
      const err = PrincipiaError.from(e)
      if (m !== 'spawn' || err.code !== 'unavailable' || this.closed) throw e
      // the primary started handing over (someone sent it `retire`): find the new one, keep the old for its processes.
      // When the old daemon said it refused because it is retiring (nothing was spawned), the spawn goes to the new
      // one, so the first agent launched during an upgrade does not fail. The new daemon may still be starting (its
      // unit runs `--retire-current` first): wait for it a little.
      if (!(err.details as { retiring?: unknown } | undefined)?.retiring) {
        void this.dial()
        throw e
      }
      const fresh = await this.newPrimary(c, 5000)
      if (!fresh) throw e
      const r = (await fresh.request(m, p as never, 30_000)) as DaemonResult<M>
      this.owner.set((p as { procId: string }).procId, fresh)
      return r
    }
  }

  /** after `old` refused a spawn because it is retiring: the next primary, once there is one (null after `ms`) */
  private async newPrimary(old: Conn, ms: number): Promise<Conn | null> {
    const end = Date.now() + ms
    for (;;) {
      await this.dial()
      const c = this.conn
      if (c && c !== old && !c.closed) return c
      if (this.closed || Date.now() >= end) return null
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  cast(m: 'write' | 'mark', p: DaemonParams<'write'> | DaemonParams<'mark'>): void {
    const c = this.connFor(p.procId)
    if (!c) return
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
    for (const c of this.retired.values()) c.close()
    this.retired.clear()
  }
}
