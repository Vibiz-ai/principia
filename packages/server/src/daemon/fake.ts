/**
 * An in-memory session daemon for tests: rings with monotonic offsets, spawn records, exit/oom simulation and a
 * "reboot" that forgets every process. It implements DaemonClient directly (no socket).
 */
import { daemon, PrincipiaError } from '@principia/protocol'
import type { DaemonClient, DaemonMethod, DaemonParams, DaemonResult } from './types.ts'

interface FakeProc {
  spec: daemon.SpawnSpec
  pid: number
  startedAt: string
  ring: string
  ringStart: number
  exited: daemon.ExitInfo | null
  mark: number
  markLog: number | null
  written: string[]
  signals: string[]
}

export class FakeDaemon implements DaemonClient {
  procs = new Map<string, FakeProc>()
  spawns: daemon.SpawnSpec[] = []
  private listeners = new Set<(ev: daemon.DaemonEvent) => void>()
  private connectListeners = new Set<() => void>()
  private nextPid = 1000
  up = true
  /** signals end the process at once with this exit (tests can turn it off) */
  exitOnSignal = true

  async request<M extends DaemonMethod>(m: M, p: DaemonParams<M>): Promise<DaemonResult<M>> {
    if (!this.up) throw new PrincipiaError('unavailable', 'session daemon is not running')
    const r = this.handle(m, p as Record<string, unknown>)
    return r as DaemonResult<M>
  }

  private info(id: string, pr: FakeProc): daemon.ProcInfo {
    return {
      procId: id,
      pid: pr.pid,
      startedAt: pr.startedAt,
      meta: pr.spec.meta,
      scope: pr.spec.memoryMaxMb ? `principia-${id}.scope` : null,
      cols: pr.spec.cols,
      rows: pr.spec.rows,
      exited: pr.exited,
      out: { start: pr.ringStart, end: pr.ringStart + pr.ring.length },
      mark: pr.mark,
      markLog: pr.markLog,
    }
  }

  private get(id: unknown): FakeProc {
    const pr = this.procs.get(String(id))
    if (!pr) throw new PrincipiaError('not_found', `no process ${String(id)}`)
    return pr
  }

  private chunk(pr: FakeProc, from: number, max: number): { start: number; data: string } {
    const start = Math.max(from, pr.ringStart)
    return { start, data: pr.ring.slice(start - pr.ringStart, start - pr.ringStart + max) }
  }

  private handle(m: DaemonMethod, p: Record<string, unknown>): unknown {
    switch (m) {
      case 'status':
        return {
          version: 'fake',
          proto: daemon.DAEMON_PROTO,
          minor: 0,
          pid: 1,
          startedAt: new Date(0).toISOString(),
          clients: 1,
          retiring: false,
          procs: [...this.procs].map(([id, pr]) => ({ procId: id, pid: pr.pid, live: !pr.exited, startedAt: pr.startedAt })),
        }
      case 'spawn': {
        const spec = daemon.SpawnSpec.parse(p)
        if (this.procs.has(spec.procId)) throw new PrincipiaError('conflict', `process ${spec.procId} exists`)
        this.spawns.push(spec)
        const pr: FakeProc = { spec, pid: this.nextPid++, startedAt: new Date().toISOString(), ring: '', ringStart: 0, exited: null, mark: 0, markLog: null, written: [], signals: [] }
        this.procs.set(spec.procId, pr)
        return this.info(spec.procId, pr)
      }
      case 'list':
        return { procs: [...this.procs].map(([id, pr]) => this.info(id, pr)) }
      case 'attach': {
        const pr = this.get(p.procId)
        return { info: this.info(String(p.procId), pr), out: this.chunk(pr, Number(p.from ?? 0), Number(p.max ?? daemon.ATTACH_CHUNK)) }
      }
      case 'read':
        return this.chunk(this.get(p.procId), Number(p.from), Number(p.max ?? daemon.ATTACH_CHUNK))
      case 'detach':
      case 'release':
        if (m === 'release') this.procs.delete(String(p.procId))
        return { ok: true }
      case 'resize': {
        const pr = this.get(p.procId)
        pr.spec.cols = Number(p.cols)
        pr.spec.rows = Number(p.rows)
        return { ok: true }
      }
      case 'signal': {
        const pr = this.get(p.procId)
        pr.signals.push(String(p.signal))
        if (this.exitOnSignal && !pr.exited) queueMicrotask(() => this.exit(String(p.procId), { code: null, signal: 15 }))
        return { ok: true }
      }
      case 'meta': {
        const pr = this.get(p.procId)
        pr.spec.meta = { ...pr.spec.meta, ...(p.meta as Record<string, unknown>) }
        return { ok: true }
      }
      case 'retire':
        return { ok: true, procs: this.procs.size }
      case 'shutdown':
        return { ok: true }
      case 'write':
      case 'mark':
        this.cast(m, p as never)
        return null
    }
  }

  cast(m: 'write' | 'mark', p: DaemonParams<'write'> | DaemonParams<'mark'>): void {
    const pr = this.procs.get(p.procId)
    if (!pr) return
    if (m === 'write') pr.written.push((p as DaemonParams<'write'>).data)
    else {
      const mp = p as DaemonParams<'mark'>
      pr.mark = mp.offset
      pr.markLog = mp.log ?? null
    }
  }

  onEvent(fn: (ev: daemon.DaemonEvent) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  onConnect(fn: () => void): () => void {
    this.connectListeners.add(fn)
    return () => this.connectListeners.delete(fn)
  }
  connected(): boolean {
    return this.up
  }
  hello(): daemon.DaemonHello | null {
    return this.up
      ? { t: 'hello', proto: daemon.DAEMON_PROTO, minor: 0, daemon: 'fake', pid: 1, startedAt: new Date(0).toISOString(), features: [...daemon.DAEMON_FEATURES], retiring: false }
      : null
  }
  close(): void {}

  // ---- test controls ----
  output(procId: string, data: string): void {
    const pr = this.get(procId)
    const start = pr.ringStart + pr.ring.length
    pr.ring += data
    if (pr.ring.length > daemon.RING_CAP) {
      const drop = pr.ring.length - daemon.RING_CAP
      pr.ring = pr.ring.slice(drop)
      pr.ringStart += drop
    }
    for (const fn of this.listeners) fn({ t: 'ev', e: 'data', proc: procId, start, d: data })
  }
  exit(procId: string, e: { code: number | null; signal?: number | null; oom?: boolean }): void {
    const pr = this.get(procId)
    if (pr.exited) return
    pr.exited = { code: e.code, signal: e.signal ?? null, oom: e.oom ?? false, at: new Date().toISOString() }
    for (const fn of this.listeners) fn({ t: 'ev', e: 'exit', proc: procId, exit: pr.exited })
  }
  /** a machine reboot: every process is gone */
  reboot(): void {
    this.procs.clear()
  }
  last(): daemon.SpawnSpec {
    const s = this.spawns.at(-1)
    if (!s) throw new Error('no spawn yet')
    return s
  }
}
