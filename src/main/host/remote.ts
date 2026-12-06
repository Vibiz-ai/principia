/**
 * CLI-FIRST.md §13.3: a daemon-held process as the app sees it: a PtyLike (terminals) or a ChildLike (a chat's
 * stream-json CLI). Output arrives as events with ring offsets, so nothing is shown twice when a snapshot (reattach)
 * and live events overlap. The app's position in the output is saved in the daemon (`mark`) so a reattach knows what
 * the session's log on disk is missing. No Electron imports.
 */
import type { AttachResult, DaemonEvent, ExitInfo } from '../../daemon/protocol'
import type { PtyLike } from '../sessions'
import type { ChildLike } from '../chat/streamProc'
import type { DaemonClient } from './daemonClient'

const MARK_EVERY_MS = 2000

type ExitCb = (e: { exitCode: number; signal?: number }) => void

/** Shared by RemotePty and RemoteChild: spawn / attach, offsets, exit, mark, detach. */
abstract class RemoteProc {
  readonly hosted = 'daemon' as const
  pid = 0
  exited = false
  /** the daemon went away under it (not an exit of its own) */
  lost = false
  /**
   * The connection dropped and the host is reconnecting to the same daemon (the process runs on there): input is
   * queued, a spawn that lost its reply is not a failure yet. rebind() + resume() end it; markLost() if it is gone.
   */
  suspended = false
  /** the attach snapshot said it had already ended: prime() delivers that exit (no event will) */
  exitedAtAttach: ExitInfo | null = null
  private isSpawned = false
  private queued: { m: string; p: Record<string, unknown> }[] = []
  readonly whenSpawned: Promise<number>
  private resolveSpawned!: (pid: number) => void
  private rejectSpawned!: (e: Error) => void
  /** offsets delivered so far (stdout / pty, stderr) */
  protected outEnd = 0
  protected errEnd = 0
  private primed: boolean
  private buffered: DaemonEvent[] = []
  private markedAt = 0
  private markTimer: NodeJS.Timeout | null = null
  /** what the session's log on disk has: `out` up to `at`, the log `bytes` long (logged) */
  private logged_: { at: number; bytes: number } | null = null

  constructor(
    public client: DaemonClient,
    readonly procId: string,
    readonly sessionId: string,
    attach: boolean
  ) {
    this.primed = !attach
    this.whenSpawned = new Promise<number>((res, rej) => {
      this.resolveSpawned = res
      this.rejectSpawned = rej
    })
    this.whenSpawned.catch(() => undefined)
    this.listen(client)
  }

  private listen(client: DaemonClient): void {
    client.on(this.procId, (e) => (this.primed ? this.onEvent(e) : this.buffered.push(e)))
  }

  protected spawned(pid: number): void {
    this.pid = pid
    this.isSpawned = true
    this.resolveSpawned(pid)
  }
  protected spawnFailed(e: Error): void {
    this.rejectSpawned(e)
  }
  /** A spawn request failed: a real failure, or only its connection dropped (the host finds out which). */
  protected spawnRejected(client: DaemonClient, e: Error, fail: () => void): void {
    if (this.exited) return
    if (this.suspended || client.closed || this.client !== client) return
    this.spawnFailed(e)
    fail()
  }

  /** Casts that carry input (write, resize, signal): queued while the connection is being restored. */
  protected send(m: string, p: Record<string, unknown>): boolean {
    if (this.suspended) {
      this.queued.push({ m, p })
      return true
    }
    return this.client.cast(m, p)
  }

  /** The connection dropped; the host is reconnecting. */
  suspend(): void {
    if (this.exited) return
    this.suspended = true
    this.primed = false
    if (this.markTimer) clearTimeout(this.markTimer)
    this.markTimer = null
  }

  /** Same daemon, new connection: events for this process are buffered until resume(). */
  rebind(client: DaemonClient): void {
    this.client.off(this.procId)
    this.client = client
    this.primed = false
    this.listen(client)
  }

  /** Where the app is in the process's rings (a reattach asks from there). */
  offsets(): { out: number; err: number } {
    return { out: this.outEnd, err: this.errEnd }
  }

  /**
   * After rebind(): the snapshot from the app's offsets fills the gap (nothing shown twice), queued input goes out, and
   * an exit that happened while the connection was down is delivered.
   */
  resume(snap: AttachResult): void {
    if (this.exited) return
    if (!this.isSpawned) this.spawned(snap.info.pid)
    this.suspended = false
    if (snap.out.data) this.onEvent({ t: 'ev', e: 'data', proc: this.procId, s: 'o', at: snap.out.start, d: snap.out.data })
    if (snap.err.data) this.onEvent({ t: 'ev', e: 'data', proc: this.procId, s: 'e', at: snap.err.start, d: snap.err.data })
    this.primed = true
    for (const e of this.buffered.splice(0)) this.onEvent(e)
    for (const q of this.queued.splice(0)) this.client.cast(q.m, q.p)
    if (snap.info.exited && !this.exited) this.finish(snap.info.exited.code, snap.info.exited.signal)
  }

  /** The process is not in the daemon any more (released, or the spawn never happened). */
  vanished(): void {
    if (this.exited) return
    this.suspended = false
    this.queued = []
    if (!this.isSpawned) {
      this.spawnFailed(new Error('The session daemon lost the process before it started'))
      this.failSpawn()
      return
    }
    this.markLost()
  }
  protected abstract failSpawn(): void

  /** Reattach: the snapshot's ends are known; buffered events past them are delivered now. */
  prime(outEnd: number, errEnd = 0, pid?: number): void {
    this.outEnd = outEnd
    this.errEnd = errEnd
    this.markedAt = outEnd
    if (pid) this.spawned(pid)
    this.primed = true
    for (const e of this.buffered.splice(0)) this.onEvent(e)
    // it ended between the app's list and its attach: the daemon sent no exit event to this connection
    const x = this.exitedAtAttach
    if (x && !this.exited) this.finish(x.code, x.signal)
  }

  private onEvent(e: DaemonEvent): void {
    if (e.e === 'exit') return this.finish(e.code, e.signal)
    if (this.exited) return
    const end = e.s === 'o' ? this.outEnd : this.errEnd
    let d = e.d
    if (e.at + d.length <= end) return
    if (e.at < end) d = d.slice(end - e.at)
    if (e.s === 'o') this.outEnd = e.at + e.d.length
    else this.errEnd = e.at + e.d.length
    this.data(e.s, d)
    if (e.s === 'o') this.scheduleMark()
  }

  private scheduleMark(): void {
    if (this.markTimer) return
    this.markTimer = setTimeout(() => {
      this.markTimer = null
      this.flushMark()
    }, MARK_EVERY_MS)
    this.markTimer.unref?.()
  }
  /**
   * The session wrote everything this process printed so far to its log, which is now `bytes` long: the next mark
   * is that position with that length (a reattach after an unclean exit cuts the log back to it, nothing twice).
   */
  logged(bytes: number): void {
    if (this.exited || !Number.isSafeInteger(bytes) || bytes < 0) return
    this.logged_ = { at: this.outEnd, bytes }
    this.scheduleMark()
  }
  /** Tells the daemon what the app has (written to the session's log). */
  flushMark(): void {
    if (this.markTimer) clearTimeout(this.markTimer)
    this.markTimer = null
    const l = this.logged_
    const at = l ? l.at : this.outEnd
    if (at <= this.markedAt || this.exited) return
    this.markedAt = at
    this.client.cast('mark', { procId: this.procId, at, ...(l ? { log: l.bytes } : {}) })
  }

  private finish(code: number | null, signal: number | null): void {
    if (this.exited) return
    this.exited = true
    this.suspended = false
    this.queued = []
    if (!this.isSpawned) this.spawnFailed(new Error('The session daemon went away'))
    if (this.markTimer) clearTimeout(this.markTimer)
    this.markTimer = null
    this.client.off(this.procId)
    this.exit(code, signal)
    // the app has seen the exit: the daemon may forget the process
    if (!this.lost) this.client.cast('release', { procId: this.procId })
  }

  /** The daemon is gone: the process is reported as ended by a signal (it lost its terminal or its pipes). */
  markLost(): void {
    this.lost = true
    this.finish(null, 9)
  }

  /** Quit with "keep agents running": the app lets go, the process runs on. */
  detach(): void {
    this.flushMark()
    this.primed = false
    this.client.off(this.procId)
  }

  protected signal(sig: string, group: boolean): void {
    this.send('signal', { procId: this.procId, sig, group })
  }

  protected abstract data(s: 'o' | 'e', d: string): void
  protected abstract exit(code: number | null, signal: number | null): void
}

export class RemotePty extends RemoteProc implements PtyLike {
  private dataCbs: ((d: string) => void)[] = []
  private exitCbs: ExitCb[] = []

  /** Starts a pty in the daemon. */
  static spawn(client: DaemonClient, procId: string, sessionId: string, spec: { file: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number; name: string }, meta: Record<string, unknown>): RemotePty {
    const p = new RemotePty(client, procId, sessionId, false)
    client.request<{ pid: number }>('spawn', { procId, sessionId, kind: 'pty', spec, meta }).then(
      (r) => p.spawned(r.pid),
      (e: Error) =>
        p.spawnRejected(client, e, () => {
          p.dataCbs.forEach((cb) => cb(`\r\n\x1b[31mCould not start ${spec.file}: ${e.message}\x1b[0m\r\n`))
          p.finishFailed()
        })
    )
    return p
  }
  /** Takes back a pty the daemon holds (call prime() once the snapshot is used). */
  static attach(client: DaemonClient, procId: string, sessionId: string): RemotePty {
    return new RemotePty(client, procId, sessionId, true)
  }

  private finishFailed(): void {
    if (this.exited) return
    this.exited = true
    this.client.off(this.procId)
    for (const cb of this.exitCbs) cb({ exitCode: 127 })
  }
  protected failSpawn(): void {
    this.finishFailed()
  }

  onData(cb: (d: string) => void): unknown {
    this.dataCbs.push(cb)
    return { dispose: () => (this.dataCbs = this.dataCbs.filter((x) => x !== cb)) }
  }
  onExit(cb: ExitCb): unknown {
    this.exitCbs.push(cb)
    return { dispose: () => (this.exitCbs = this.exitCbs.filter((x) => x !== cb)) }
  }
  write(d: string): void {
    if (!this.exited) this.send('write', { procId: this.procId, d })
  }
  resize(cols: number, rows: number): void {
    if (!this.exited) this.send('resize', { procId: this.procId, cols, rows })
  }
  kill(signal?: string): void {
    this.signal(signal ?? 'SIGHUP', false)
  }
  protected data(_s: 'o' | 'e', d: string): void {
    for (const cb of this.dataCbs) cb(d)
  }
  protected exit(code: number | null, signal: number | null): void {
    for (const cb of this.exitCbs) cb({ exitCode: code ?? 0, ...(signal ? { signal } : {}) })
  }
}

type ChildEvents = { data: ((d: string) => void)[]; err: ((d: string) => void)[]; exit: ((code: number | null, signal: NodeJS.Signals | null) => void)[]; error: ((e: Error) => void)[] }

const SIGNAL_NAMES: Record<number, NodeJS.Signals> = { 1: 'SIGHUP', 2: 'SIGINT', 3: 'SIGQUIT', 9: 'SIGKILL', 15: 'SIGTERM' }

export class RemoteChild extends RemoteProc implements ChildLike {
  private ev: ChildEvents = { data: [], err: [], exit: [], error: [] }
  readonly stdin: NonNullable<ChildLike['stdin']>
  readonly stdout: NonNullable<ChildLike['stdout']>
  readonly stderr: NonNullable<ChildLike['stderr']>

  static spawn(client: DaemonClient, procId: string, sessionId: string, spec: { file: string; args: string[]; cwd: string; env: Record<string, string> }, meta: Record<string, unknown>): RemoteChild {
    const c = new RemoteChild(client, procId, sessionId, false)
    client.request<{ pid: number }>('spawn', { procId, sessionId, kind: 'pipe', spec, meta }).then(
      (r) => c.spawned(r.pid),
      (e: Error) => c.spawnRejected(client, e, () => c.failed(e))
    )
    return c
  }
  static attach(client: DaemonClient, procId: string, sessionId: string): RemoteChild {
    return new RemoteChild(client, procId, sessionId, true)
  }

  private constructor(client: DaemonClient, procId: string, sessionId: string, attach: boolean) {
    super(client, procId, sessionId, attach)
    this.stdin = {
      write: (d: string) => {
        if (this.exited) return false
        return this.send('write', { procId: this.procId, d })
      },
      end: () => {
        if (!this.exited) this.send('end', { procId: this.procId })
      },
      on: () => undefined
    }
    this.stdout = { on: (_ev: 'data', cb: (d: Buffer | string) => void) => this.ev.data.push(cb as (d: string) => void), setEncoding: () => undefined }
    this.stderr = { on: (_ev: 'data', cb: (d: Buffer | string) => void) => this.ev.err.push(cb as (d: string) => void) }
  }

  private failed(e: Error): void {
    if (this.exited) return
    this.exited = true
    this.client.off(this.procId)
    for (const cb of this.ev.error) cb(e)
  }
  protected failSpawn(): void {
    this.failed(new Error('The session daemon lost the process before it started'))
  }

  on(ev: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(ev: 'error', cb: (e: Error) => void): unknown
  on(ev: 'exit' | 'error', cb: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((e: Error) => void)): unknown {
    if (ev === 'exit') this.ev.exit.push(cb as (code: number | null, signal: NodeJS.Signals | null) => void)
    else this.ev.error.push(cb as (e: Error) => void)
    return this
  }
  kill(signal?: NodeJS.Signals): boolean {
    if (this.exited) return false
    this.signal(signal ?? 'SIGTERM', false)
    return true
  }
  protected data(s: 'o' | 'e', d: string): void {
    for (const cb of s === 'o' ? this.ev.data : this.ev.err) cb(d)
  }
  protected exit(code: number | null, signal: number | null): void {
    const sig = signal ? (SIGNAL_NAMES[signal] ?? 'SIGTERM') : null
    for (const cb of this.ev.exit) cb(code, sig)
  }
}
