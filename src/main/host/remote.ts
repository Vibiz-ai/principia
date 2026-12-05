/**
 * CLI-FIRST.md §13.3: a daemon-held process as the app sees it: a PtyLike (terminals) or a ChildLike (a chat's
 * stream-json CLI). Output arrives as events with ring offsets, so nothing is shown twice when a snapshot (reattach)
 * and live events overlap. The app's position in the output is saved in the daemon (`mark`) so a reattach knows what
 * the session's log on disk is missing. No Electron imports.
 */
import type { DaemonEvent } from '../../daemon/protocol'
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

  constructor(
    readonly client: DaemonClient,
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
    client.on(procId, (e) => (this.primed ? this.onEvent(e) : this.buffered.push(e)))
  }

  protected spawned(pid: number): void {
    this.pid = pid
    this.resolveSpawned(pid)
  }
  protected spawnFailed(e: Error): void {
    this.rejectSpawned(e)
  }

  /** Reattach: the snapshot's ends are known; buffered events past them are delivered now. */
  prime(outEnd: number, errEnd = 0, pid?: number): void {
    this.outEnd = outEnd
    this.errEnd = errEnd
    this.markedAt = outEnd
    if (pid) this.spawned(pid)
    this.primed = true
    for (const e of this.buffered.splice(0)) this.onEvent(e)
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
  /** Tells the daemon what the app has (written to the session's log). */
  flushMark(): void {
    if (this.markTimer) clearTimeout(this.markTimer)
    this.markTimer = null
    if (this.outEnd === this.markedAt || this.exited) return
    this.markedAt = this.outEnd
    this.client.cast('mark', { procId: this.procId, at: this.outEnd })
  }

  private finish(code: number | null, signal: number | null): void {
    if (this.exited) return
    this.exited = true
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
    this.client.cast('signal', { procId: this.procId, sig, group })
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
      (e: Error) => {
        p.spawnFailed(e)
        p.dataCbs.forEach((cb) => cb(`\r\n\x1b[31mCould not start ${spec.file}: ${e.message}\x1b[0m\r\n`))
        p.finishFailed()
      }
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

  onData(cb: (d: string) => void): unknown {
    this.dataCbs.push(cb)
    return { dispose: () => (this.dataCbs = this.dataCbs.filter((x) => x !== cb)) }
  }
  onExit(cb: ExitCb): unknown {
    this.exitCbs.push(cb)
    return { dispose: () => (this.exitCbs = this.exitCbs.filter((x) => x !== cb)) }
  }
  write(d: string): void {
    if (!this.exited) this.client.cast('write', { procId: this.procId, d })
  }
  resize(cols: number, rows: number): void {
    if (!this.exited) this.client.cast('resize', { procId: this.procId, cols, rows })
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
      (e: Error) => {
        c.spawnFailed(e)
        c.failed(e)
      }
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
        return this.client.cast('write', { procId: this.procId, d })
      },
      end: () => {
        if (!this.exited) this.client.cast('end', { procId: this.procId })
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
