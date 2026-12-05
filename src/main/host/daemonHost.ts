/**
 * CLI-FIRST.md §13.3: the daemon ProcessHost. Connects to this data folder's session daemon (starting it when the
 * settings say new sessions go there), hands every spawn to it, and at start gives the app what the daemon still holds
 * so the sessions are taken back instead of restarted.
 *
 * Handover (§13.3.2): a daemon of the same protocol major but another build (the app was updated while it ran) is
 * still talked to for what it holds, and asked to `retire`: it moves its socket aside, starts nothing new and exits once
 * its last session ends. A fresh daemon of this build takes the main socket for new sessions. Nothing is killed. A
 * daemon that refuses this app (another major) is left alone: its sessions run on, untouched.
 *
 * When no daemon can be reached a spawn falls back to the in-app host (that session then ends with the app, as before)
 * and the daemon is started again in the background. No Electron imports.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { HoldInfo, ProcInfo, AttachResult, DaemonStatus } from '../../daemon/protocol'
import { daemonSocketPath, DAEMON_PROTO } from '../../daemon/protocol'
import type { PtyLike } from '../sessions'
import type { ChildLike } from '../chat/streamProc'
import { DaemonClient, DaemonConnectError } from './daemonClient'
import { RemoteChild, RemotePty } from './remote'
import type { ChildOpts, ProcessHost, ProcTag, PtyOpts } from './processHost'

export interface DaemonHostOptions {
  userData: string
  /** this app's version and the build of the daemon script it would start (`<version>+<build>` is a daemon's name) */
  appVersion: string
  build(): string | null
  /** starts a daemon process for this data folder (launch.ts); resolves once it is spawned */
  launch(): Promise<void>
  /** new sessions go to the daemon (Settings › sessionHost); false = in-app, but what a daemon holds is still taken back */
  useForNew(): boolean
  /** the fallback when no daemon answers */
  inApp: ProcessHost
  socketPath?: string
  connectTimeoutMs?: number
  /** how long a freshly started daemon gets to answer */
  launchWaitMs?: number
  log?: { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void }
}

/** What one daemon holds, at start. */
export interface DaemonHoldings {
  client: DaemonClient
  holds: HoldInfo[]
  procs: ProcInfo[]
}

export function newProcId(): string {
  return `p_${Date.now().toString(36)}${randomBytes(5).toString('hex')}`
}

export class DaemonHost implements ProcessHost {
  readonly kind = 'daemon' as const
  private primary: DaemonClient | null = null
  /** retired (or refusing-to-retire) daemons whose sessions this app still holds */
  private others: DaemonClient[] = []
  private ensuring: Promise<DaemonClient | null> | null = null
  private lostCbs: ((sessionIds: string[]) => void)[] = []
  private remotes = new Set<RemotePty | RemoteChild>()
  private stopped = false
  /** the reason the last connect failed (status) */
  lastError: string | null = null

  constructor(private o: DaemonHostOptions) {}

  private get socketPath(): string {
    return this.o.socketPath ?? daemonSocketPath(this.o.userData)
  }
  private wantName(): string {
    const b = this.o.build()
    return b ? `${this.o.appVersion}+${b}` : this.o.appVersion
  }

  /** The daemon new spawns go to (null = none reachable right now). */
  get client(): DaemonClient | null {
    return this.primary && !this.primary.closed ? this.primary : null
  }
  connected(): boolean {
    return !!this.client
  }

  /**
   * Start: connect to what runs (every daemon of this data folder: the main socket and retired ones), hand over a
   * stale one, start a fresh one when new sessions go to the daemon, and return everything they hold.
   */
  async start(): Promise<DaemonHoldings[]> {
    const out: DaemonHoldings[] = []
    // retired daemons from an earlier handover still hold sessions
    for (const p of this.retiredSockets()) {
      const c = await this.tryConnect(p)
      if (c) {
        this.adopt(c, false)
        this.others.push(c)
      }
    }
    let main = await this.tryConnect(this.socketPath)
    if (main && main.hello.daemon !== this.wantName()) {
      this.o.log?.info('daemon: another build holds sessions; handing over', { daemon: main.hello.daemon, app: this.wantName() })
      const old = main
      main = null
      this.adopt(old, false)
      this.others.push(old)
      try {
        await old.request('retire', {})
      } catch (e) {
        // it keeps the main socket: new sessions go in-app until it is gone (nothing it holds is touched)
        this.o.log?.warn('daemon: the old daemon did not retire; new sessions run in-app until it ends', { e: String(e) })
        this.lastError = 'an older session daemon still holds the socket'
      }
    }
    if (main) this.setPrimary(main)
    else if (this.o.useForNew() && !this.lastError) await this.ensure()
    for (const c of [...this.others, ...(this.primary ? [this.primary] : [])]) {
      try {
        const r = await c.request<{ holds: HoldInfo[]; procs: ProcInfo[] }>('list', {})
        out.push({ client: c, holds: r.holds ?? [], procs: r.procs ?? [] })
      } catch (e) {
        this.o.log?.warn('daemon: list failed', { e: String(e) })
      }
    }
    return out
  }

  private retiredSockets(): string[] {
    const dir = path.dirname(this.socketPath)
    const base = path.basename(this.socketPath, '.sock')
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => f.startsWith(`${base}-retired-`) && f.endsWith('.sock'))
        .map((f) => path.join(dir, f))
    } catch {
      return []
    }
  }

  private async tryConnect(p: string, timeoutMs = this.o.connectTimeoutMs ?? 2000): Promise<DaemonClient | null> {
    try {
      return await DaemonClient.connect(p, { app: this.wantName(), timeoutMs })
    } catch (e) {
      if (e instanceof DaemonConnectError && e.kind !== 'absent') {
        this.lastError = e.message
        this.o.log?.warn('daemon: could not use the daemon at', { socket: p, kind: e.kind, e: e.message })
      } else if (p !== this.socketPath) {
        // a retired daemon that is gone left its socket file behind
        try {
          fs.rmSync(p, { force: true })
        } catch {
          /* ignore */
        }
      }
      return null
    }
  }

  private adopt(c: DaemonClient, primary: boolean): void {
    c.onClose((expected) => {
      if (primary && this.primary === c) this.primary = null
      this.others = this.others.filter((x) => x !== c)
      if (expected || this.stopped) return
      const lost = [...this.remotes].filter((r) => r.client === c && !r.exited)
      const ids = [...new Set(lost.map((r) => r.sessionId))]
      // a retired daemon leaves once its last session ended: nothing was lost
      if (!ids.length && !primary) return
      this.o.log?.warn('daemon: the session daemon went away', { sessions: ids.length, primary })
      if (ids.length) for (const cb of this.lostCbs) {
        try {
          cb(ids)
        } catch {
          /* never block the others */
        }
      }
      for (const r of lost) r.markLost()
      // the next session should not have to wait for it
      if (primary && this.o.useForNew()) void this.ensure()
    })
  }
  private setPrimary(c: DaemonClient): void {
    this.primary = c
    this.lastError = null
    this.adopt(c, true)
  }

  /** Connect to the daemon, starting one when nothing answers. */
  ensure(): Promise<DaemonClient | null> {
    if (this.client) return Promise.resolve(this.client)
    if (this.stopped) return Promise.resolve(null)
    if (this.ensuring) return this.ensuring
    this.ensuring = (async () => {
      try {
        let c = await this.tryConnect(this.socketPath, 1000)
        if (!c) {
          try {
            await this.o.launch()
          } catch (e) {
            this.lastError = `could not start the session daemon: ${String(e)}`
            this.o.log?.warn('daemon: launch failed', { e: String(e) })
            return null
          }
          const deadline = Date.now() + (this.o.launchWaitMs ?? 6000)
          while (!c && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 100))
            c = await this.tryConnect(this.socketPath, 1000)
          }
        }
        if (!c) {
          this.lastError ??= 'the session daemon did not start'
          return null
        }
        if (c.hello.daemon !== this.wantName() || c.hello.retiring) {
          // not ours to hand new sessions to; keep what it holds reachable
          this.adopt(c, false)
          this.others.push(c)
          this.lastError = `the session daemon is another build (${c.hello.daemon})`
          return null
        }
        this.setPrimary(c)
        return c
      } finally {
        this.ensuring = null
      }
    })()
    return this.ensuring
  }

  onLost(cb: (sessionIds: string[]) => void): void {
    this.lostCbs.push(cb)
  }

  private track<T extends RemotePty | RemoteChild>(r: T): T {
    this.remotes.add(r)
    const drop = (): void => void this.remotes.delete(r)
    if (r instanceof RemotePty) r.onExit(drop)
    else r.on('exit', () => drop())
    return r
  }

  /** Does this spawn go to the daemon right now? */
  private target(): DaemonClient | null {
    if (!this.o.useForNew() || this.stopped) return null
    const c = this.client
    if (!c) void this.ensure()
    return c
  }

  spawnPty(file: string, args: string[], opts: PtyOpts, tag: ProcTag): PtyLike {
    const c = this.target()
    if (!c) return this.o.inApp.spawnPty(file, args, opts, tag)
    return this.track(RemotePty.spawn(c, newProcId(), tag.sessionId, { file, args, cwd: opts.cwd, env: opts.env, cols: opts.cols, rows: opts.rows, name: opts.name }, { role: tag.role }))
  }

  spawnChild(file: string, args: string[], opts: ChildOpts, tag: ProcTag): ChildLike {
    const c = this.target()
    if (!c) return this.o.inApp.spawnChild(file, args, opts, tag)
    return this.track(RemoteChild.spawn(c, newProcId(), tag.sessionId, { file, args, cwd: opts.cwd, env: opts.env }, { role: tag.role }))
  }

  /** Takes a held process back: the proxy (prime it after using the snapshot) and the snapshot. */
  async attach(client: DaemonClient, proc: ProcInfo, from: { out?: number; err?: number; in?: number } = {}): Promise<{ remote: RemotePty | RemoteChild; snap: AttachResult }> {
    const remote = proc.kind === 'pty' ? RemotePty.attach(client, proc.procId, proc.sessionId) : RemoteChild.attach(client, proc.procId, proc.sessionId)
    // known now (the reaper and the peer check need it before the snapshot is used)
    remote.pid = proc.pid
    const snap = await client.request<AttachResult>('attach', { procId: proc.procId, from: from.out ?? 0, errFrom: from.err ?? 0, inFrom: from.in ?? 0 })
    if (!snap.info.exited) this.track(remote)
    return { remote, snap }
  }

  /** A held process the app does not take back (its session is gone): stopped and forgotten. */
  async discard(client: DaemonClient, proc: ProcInfo): Promise<void> {
    try {
      if (!proc.exited) {
        await client.request('signal', { procId: proc.procId, sig: proc.kind === 'pty' ? 'SIGHUP' : 'SIGTERM', group: true })
        setTimeout(() => void client.request('signal', { procId: proc.procId, sig: 'SIGKILL', group: true }).catch(() => undefined), 1500).unref?.()
      } else await client.request('release', { procId: proc.procId })
    } catch {
      /* gone already */
    }
  }

  /** A session the daemon keeps for the app while it is away (a chat between processes). */
  hold(sessionId: string, meta: Record<string, unknown>, client: DaemonClient | null = this.clientOfSession(sessionId) ?? this.client): void {
    if (!client || client.closed) return
    client.cast('hold', { sessionId, meta })
    // one daemon keeps it (a retired one that kept it before lets go, so it can exit)
    for (const c of [this.client, ...this.others]) if (c && c !== client && !c.closed) c.cast('unhold', { sessionId })
  }
  unhold(sessionId: string): void {
    for (const c of [this.client, ...this.others]) if (c && !c.closed) c.cast('unhold', { sessionId })
  }
  /** The app's view of a process changed (a chat's mode): kept for its next reattach. */
  setMeta(remote: RemotePty | RemoteChild, meta: Record<string, unknown>): void {
    remote.client.cast('meta', { procId: remote.procId, meta })
  }

  /** Which client holds a session's processes (the chat hub holds it on the same daemon). */
  clientOfSession(sessionId: string): DaemonClient | null {
    for (const r of this.remotes) if (r.sessionId === sessionId && !r.exited) return r.client
    return null
  }

  /** Session ids with a live process in a daemon. */
  heldSessions(): Set<string> {
    const out = new Set<string>()
    for (const r of this.remotes) if (!r.exited) out.add(r.sessionId)
    return out
  }

  async status(): Promise<{ connected: boolean; daemon: DaemonStatus | null; others: DaemonStatus[]; lastError: string | null; proto: number }> {
    const read = async (c: DaemonClient | null): Promise<DaemonStatus | null> => {
      if (!c || c.closed) return null
      try {
        return await c.request<DaemonStatus>('status', {}, 3000)
      } catch {
        return null
      }
    }
    const daemon = await read(this.client)
    const others = (await Promise.all(this.others.map(read))).filter((x): x is DaemonStatus => !!x)
    return { connected: !!daemon, daemon, others, lastError: this.lastError, proto: DAEMON_PROTO }
  }

  /**
   * Quit. keep = "Keep agents running when Principia quits": every held process runs on and the connections close.
   * Otherwise the sessions were already stopped by the caller; an idle daemon is told to go now.
   */
  async stop(o: { keep: boolean }): Promise<void> {
    this.stopped = true
    for (const r of this.remotes) if (o.keep && !r.exited) r.detach()
    for (const c of [this.primary, ...this.others]) {
      if (!c || c.closed) continue
      if (!o.keep) {
        try {
          const st = await c.request<DaemonStatus>('status', {}, 1500)
          if (!st.procs.some((p) => p.live)) await c.request('shutdown', { kill: false }, 1500)
        } catch {
          /* it idles out on its own */
        }
      }
      c.close()
    }
    this.primary = null
    this.others = []
  }
}
