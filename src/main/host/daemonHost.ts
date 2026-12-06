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
 * and the daemon is started again in the background.
 *
 * Only a daemon of THIS data folder is ever used: its hello's `userData` must resolve to the same real path as the
 * app's. One of another folder (a symlinked `run/`, a stray socket) is left alone: never listed, retired or discarded.
 *
 * A connection that drops is not a dead daemon: while the daemon's pid lives the host reconnects to it, and every
 * process takes up where it was (the rings fill the gap). Only when the daemon is gone are its sessions reported lost.
 *
 * The same at start: a daemon that is there but does not say hello in time (a loaded Mac, a stopped process) gets
 * retries with growing timeouts; one that still does not answer, or refuses this app, is never taken for absent while
 * its pid lives. Its sessions (its sessions file, protocol.ts daemonSessionsPath) are `pending`: the app keeps them as
 * they are (not interrupted, not resumed as copies, not reaped) and takes them back once the daemon answers; only when
 * the daemon is gone are they reported lost (interrupted, and resumed). No second daemon is started meanwhile.
 * No Electron imports.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { HoldInfo, ProcInfo, AttachResult, DaemonStatus } from '../../daemon/protocol'
import { ATTACH_CHUNK, daemonRunDir, daemonSocketPath, DAEMON_PROTO, DAEMON_SESSIONS_RE, type DaemonSessionsFile } from '../../daemon/protocol'
import { execFileSync } from 'node:child_process'
import { isSessionDaemonOf } from '../engine/reaper'
import type { PtyLike } from '../sessions'
import type { ChildLike } from '../chat/streamProc'
import { DaemonClient, DaemonConnectError } from './daemonClient'
import { RemoteChild, RemotePty } from './remote'
import type { ChildOpts, ProcessHost, ProcTag, PtyOpts } from './processHost'

/** after the daemon refuses this app, how long new sessions run in the app before it asks again */
export const REFUSED_RETRY_MS = 5 * 60_000

export interface DaemonHostOptions {
  userData: string
  /** this app's version and the build of the daemon script it would start (`<version>+<build>` is a daemon's name) */
  appVersion: string
  build(): string | null
  /** starts a daemon process for this data folder (launch.ts); resolves once it is spawned */
  /** starts a daemon; its pid when known (stopped again if it then refuses this app: it holds nothing yet) */
  launch(): Promise<number | void>
  /** signals a process (tests pass a fake) */
  kill?: (pid: number, sig: NodeJS.Signals) => void
  /** new sessions go to the daemon (Settings › sessionHost); false = in-app, but what a daemon holds is still taken back */
  useForNew(): boolean
  /** the fallback when no daemon answers */
  inApp: ProcessHost
  socketPath?: string
  connectTimeoutMs?: number
  /** how long a freshly started daemon gets to answer */
  launchWaitMs?: number
  /** after a dropped connection, while the daemon's pid lives: the waits between reconnect tries */
  reconnectDelaysMs?: number[]
  /** is this pid running (tests) */
  pidAlive?(pid: number): boolean
  /** at start, how long a daemon that is there but slow to say hello gets (tries with growing timeouts). Default 6 s. */
  startPatienceMs?: number
  /** is this pid a live session daemon of this data folder (tests). Default: alive and its command line says so. */
  daemonAlive?(pid: number): boolean
  /** the waits between tries to reach a daemon that did not answer at start (the last one repeats) */
  pendingDelaysMs?: number[]
  log?: { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void }
}

/** A daemon of this data folder that lives but did not answer at start, and the sessions it keeps. */
export interface PendingDaemon {
  pid: number
  socket: string
  sessionIds: string[]
}

/** What one daemon holds, at start. */
export interface DaemonHoldings {
  client: DaemonClient
  holds: HoldInfo[]
  procs: ProcInfo[]
}

/** Does a process with this pid run (EPERM: it does, as another user). */
export function pidAlive(pid: number): boolean {
  if (!(pid > 0)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function realDir(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

const isDisconnect = (c: DaemonClient): boolean => c.closed

/** Is `pid` a running session daemon of this data folder (its command line: launch.ts). */
export function sessionDaemonAlive(pid: number, userData: string): boolean {
  if (!pidAlive(pid)) return false
  try {
    const command = execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return isSessionDaemonOf({ pid, ppid: 0, pgid: pid, etimeMs: 0, command, env: null }, userData)
  } catch {
    // ps could not say: alive is what we know (never give up a daemon's sessions on a doubt)
    return true
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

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
  /** a dropped connection -> the reconnect to the same daemon (null: it is gone) */
  private successors = new Map<DaemonClient, Promise<DaemonClient | null>>()
  /** where a client's daemon listens now (a retired one moved its socket) */
  private paths = new WeakMap<DaemonClient, string>()
  /** the last connect found a daemon of another data folder there */
  private foreign = false
  /** why the last connect failed: nothing there, or something there that did not answer / refused */
  private lastKind: DaemonConnectError['kind'] | null = null
  /** when the daemon last refused this app (ensure() does not ask again for REFUSED_RETRY_MS) */
  private refusedAt: number | null = null
  /** daemons that live but did not answer at start: their sessions wait for them (watchPending) */
  private pending: PendingDaemon[] = []
  /** wire.ts gave up waiting for start: what start finds later is taken up by watchPending, not returned */
  private startAbandoned = false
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
      const c = await this.connectPatiently(p)
      if (c) {
        this.adopt(c, false)
        this.others.push(c)
      }
    }
    let main = await this.connectPatiently(this.socketPath)
    if (main && main.hello.daemon !== this.wantName()) {
      this.o.log?.info('daemon: another build holds sessions; handing over', { daemon: main.hello.daemon, app: this.wantName() })
      const old = main
      main = null
      this.adopt(old, false)
      this.others.push(old)
      try {
        const r = await old.request<{ socketPath?: string }>('retire', {})
        if (typeof r?.socketPath === 'string') this.paths.set(old, r.socketPath)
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
    if (this.startAbandoned) return []
    // a daemon that lives but gave no list (slow, refused this app, list failed): its sessions wait for it
    this.pending = this.scanPending(new Set(out.map((h) => h.client.hello.pid))).filter((p) => p.sessionIds.length)
    if (this.pending.length) this.o.log?.warn('daemon: a session daemon lives but did not answer; its sessions wait for it', { daemons: this.pending.map((p) => ({ pid: p.pid, sessions: p.sessionIds.length })), e: this.lastError })
    return out
  }

  /**
   * A connect at start: a daemon that is there but slow to say hello (a timeout, not "nothing there") gets more tries
   * with growing timeouts, within startPatienceMs.
   */
  private async connectPatiently(p: string): Promise<DaemonClient | null> {
    const deadline = Date.now() + (this.o.startPatienceMs ?? 6000)
    let t = this.o.connectTimeoutMs ?? 2000
    for (;;) {
      const c = await this.tryConnect(p, t)
      if (c || this.foreign || this.lastKind !== 'timeout' || this.stopped || this.startAbandoned) return c
      const left = deadline - Date.now()
      if (left <= 0) return null
      t = Math.max(50, Math.min(t * 2, left))
      this.o.log?.info('daemon: the session daemon is slow to answer; trying again', { socket: p, timeoutMs: t })
    }
  }

  /**
   * The daemons of this data folder that live (their sessions files, daemonSessionsPath) other than `answered`:
   * their sessions must not be given up. A file whose daemon is gone is removed.
   */
  scanPending(answered: ReadonlySet<number> = new Set()): PendingDaemon[] {
    const dir = daemonRunDir(this.o.userData)
    const alive = this.o.daemonAlive ?? ((pid: number) => sessionDaemonAlive(pid, this.o.userData))
    const out: PendingDaemon[] = []
    let names: string[] = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      return out
    }
    for (const name of names) {
      const m = DAEMON_SESSIONS_RE.exec(name)
      if (!m || Number(m[1]) !== DAEMON_PROTO) continue
      const pid = Number(m[2])
      if (!(pid > 1) || answered.has(pid)) continue
      const file = path.join(dir, name)
      let body: Partial<DaemonSessionsFile> | null = null
      try {
        body = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DaemonSessionsFile>
      } catch {
        continue
      }
      if (!body || body.pid !== pid || typeof body.socket !== 'string' || !Array.isArray(body.sessions)) continue
      if (typeof body.userData !== 'string' || realDir(body.userData) !== realDir(this.o.userData)) continue
      if (!alive(pid)) {
        try {
          fs.rmSync(file, { force: true })
        } catch {
          /* ignore */
        }
        continue
      }
      out.push({ pid, socket: body.socket, sessionIds: body.sessions.filter((x): x is string => typeof x === 'string') })
    }
    return out
  }

  /** wire.ts stopped waiting for start (its cap): every live daemon is pending, taken up by watchPending. */
  abandonStart(): PendingDaemon[] {
    this.startAbandoned = true
    this.pending = this.scanPending().filter((p) => p.sessionIds.length)
    return this.pending
  }

  /** Session ids kept by daemons that did not answer at start. */
  pendingSessions(): Set<string> {
    return new Set(this.pending.flatMap((p) => p.sessionIds))
  }

  /**
   * Keeps trying the daemons that did not answer at start. When one answers, what it holds for its pending sessions is
   * handed to `take` (reattach); when it is gone, those sessions are reported lost (onLost: interrupted, resumed).
   */
  watchPending(take: (h: DaemonHoldings, sessionIds: string[]) => Promise<void>): void {
    for (const p of this.pending) void this.follow(p, take)
  }

  private async follow(p: PendingDaemon, take: (h: DaemonHoldings, sessionIds: string[]) => Promise<void>): Promise<void> {
    const alive = this.o.daemonAlive ?? ((pid: number) => sessionDaemonAlive(pid, this.o.userData))
    const delays = this.o.pendingDelaysMs?.length ? this.o.pendingDelaysMs : [1000, 2000, 5000, 10_000]
    const done = (): void => void (this.pending = this.pending.filter((x) => x !== p))
    for (let i = 0; !this.stopped; i++) {
      await sleep(delays[Math.min(i, delays.length - 1)]!)
      if (this.stopped) return
      if (!alive(p.pid)) {
        done()
        this.o.log?.warn('daemon: a session daemon that did not answer is gone; its sessions come back', { pid: p.pid, sessions: p.sessionIds.length })
        if (p.sessionIds.length) for (const cb of this.lostCbs) {
          try {
            cb([...p.sessionIds])
          } catch {
            /* never block the others */
          }
        }
        return
      }
      // a retired daemon moved its socket: its sessions file says where it listens now
      const now = this.scanPending().find((x) => x.pid === p.pid)
      if (now) p.socket = now.socket
      let c = this.clientOfPid(p.pid)
      if (!c) {
        c = await this.tryConnect(p.socket, this.o.connectTimeoutMs ?? 2000)
        if (!c) continue
        if (c.hello.pid !== p.pid || this.stopped) {
          // another daemon answers there now: this one is reached through its own socket, or is gone (next round)
          if (!this.isTracked(c)) c.close()
          continue
        }
        if (!this.primary && c.hello.daemon === this.wantName() && !c.hello.retiring) this.setPrimary(c)
        else {
          this.adopt(c, false)
          this.others.push(c)
        }
      }
      let r: { holds: HoldInfo[]; procs: ProcInfo[] }
      try {
        r = await c.request<{ holds: HoldInfo[]; procs: ProcInfo[] }>('list', {})
      } catch (e) {
        this.o.log?.warn('daemon: list failed', { e: String(e) })
        continue
      }
      done()
      const ids = new Set(p.sessionIds)
      this.o.log?.info('daemon: a session daemon that did not answer at start answers now', { pid: p.pid, sessions: ids.size })
      try {
        await take({ client: c, holds: (r.holds ?? []).filter((h) => ids.has(h.sessionId)), procs: (r.procs ?? []).filter((x) => ids.has(x.sessionId)) }, [...ids])
      } catch (e) {
        this.o.log?.warn('daemon: taking back the sessions of a late daemon failed', { e: String(e) })
      }
      return
    }
  }

  private clientOfPid(pid: number): DaemonClient | null {
    for (const c of [this.primary, ...this.others]) if (c && !c.closed && c.hello.pid === pid) return c
    return null
  }
  private isTracked(c: DaemonClient): boolean {
    return c === this.primary || this.others.includes(c)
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

  /** Is this daemon the one of the app's own data folder (not reached through a symlink or a stray socket)? */
  private ownsDataFolder(c: DaemonClient): boolean {
    return typeof c.hello.userData === 'string' && !!c.hello.userData && realDir(c.hello.userData) === realDir(this.o.userData)
  }

  private async tryConnect(p: string, timeoutMs = this.o.connectTimeoutMs ?? 2000): Promise<DaemonClient | null> {
    this.foreign = false
    this.lastKind = null
    try {
      const c = await DaemonClient.connect(p, { app: this.wantName(), timeoutMs })
      if (!this.ownsDataFolder(c)) {
        // never take back, retire or discard what another instance's daemon holds
        this.foreign = true
        c.close()
        this.lastError = `the session daemon at ${p} belongs to another data folder (${c.hello.userData})`
        this.o.log?.warn('daemon: refusing a daemon of another data folder', { socket: p, daemonUserData: c.hello.userData, userData: this.o.userData, pid: c.hello.pid })
        return null
      }
      return c
    } catch (e) {
      this.lastKind = e instanceof DaemonConnectError ? e.kind : null
      if (this.lastKind === 'refused') this.refusedAt = Date.now()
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
      const mine = [...this.remotes].filter((r) => r.client === c && !r.exited)
      // a drop is not a death: the processes run on in the daemon while its pid lives. Hold everything and reconnect.
      for (const r of mine) r.suspend()
      const rec = this.reconnect(c, primary)
      this.successors.set(c, rec)
      if (primary && !this.ensuring) {
        // a spawn meanwhile waits for the same daemon instead of starting another
        const gate: Promise<DaemonClient | null> = rec.then((n) => {
          if (this.ensuring === gate) this.ensuring = null
          return n
        })
        this.ensuring = gate
      }
      void rec.then(async (n) => {
        if (n) {
          this.o.log?.info('daemon: reconnected after a dropped connection', { pid: n.hello.pid, processes: mine.length })
          for (const r of mine) await this.resumeOn(r, n)
          return
        }
        if (this.stopped) return
        const lost = mine.filter((r) => !r.exited)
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
    })
  }

  /** Reconnects to the daemon behind a dropped connection: the same pid, while it lives. */
  private async reconnect(c: DaemonClient, primary: boolean): Promise<DaemonClient | null> {
    const pid = c.hello.pid
    const alive = this.o.pidAlive ?? pidAlive
    const where = this.paths.get(c) ?? c.socketPath
    for (const wait of this.o.reconnectDelaysMs ?? [0, 200, 500, 1000, 2000, 3000]) {
      if (wait) await new Promise((r) => setTimeout(r, wait))
      if (this.stopped || !alive(pid)) return null
      const n = await this.tryConnect(where, 1000)
      if (!n) {
        if (this.foreign) return null
        continue
      }
      if (this.stopped || n.hello.pid !== pid) {
        // another daemon answers there now: the one that held these processes is gone
        n.close()
        return null
      }
      this.paths.set(n, where)
      if (primary && !this.primary && n.hello.daemon === this.wantName() && !n.hello.retiring) this.setPrimary(n)
      else {
        this.adopt(n, false)
        this.others.push(n)
      }
      return n
    }
    return null
  }

  /** The live connection to a client's daemon (after drops, its reconnect); null when that daemon is gone. */
  private async current(c: DaemonClient): Promise<DaemonClient | null> {
    let cur: DaemonClient | null = c
    for (let i = 0; cur && cur.closed && i < 32; i++) {
      const next = this.successors.get(cur)
      cur = next ? await next : null
    }
    return cur && !cur.closed ? cur : null
  }

  /** A process whose connection dropped carries on over the new one, from where the app was. */
  private async resumeOn(r: RemotePty | RemoteChild, n: DaemonClient): Promise<void> {
    if (r.exited) return
    r.rebind(n)
    try {
      const at = r.offsets()
      const snap = await this.readAttach(n, r.procId, { out: at.out, err: at.err })
      r.resume(snap)
    } catch (e) {
      // dropped again: the next reconnect takes it (it is bound to n now)
      if (n.closed) return
      this.o.log?.warn('daemon: a process could not be taken up again', { procId: r.procId, e: String(e) })
      r.vanished()
    }
  }

  /**
   * attach, in bounded replies: a daemon of 1.1+ sends at most ATTACH_CHUNK of each ring per line and the rest comes
   * through `read`. (One 2 MB ring of control bytes is ~12M units of JSON: over MAX_LINE, the line would drop the
   * connection.) An older daemon sends the whole rings at once, as before.
   */
  private async readAttach(c: DaemonClient, procId: string, from: { out?: number; err?: number; in?: number }): Promise<AttachResult> {
    const chunked = Array.isArray(c.hello.features) && c.hello.features.includes('attach-chunks')
    const snap = await c.request<AttachResult>('attach', { procId, from: from.out ?? 0, errFrom: from.err ?? 0, inFrom: from.in ?? 0, ...(chunked ? { max: ATTACH_CHUNK } : {}) })
    if (!chunked) return snap
    for (const k of ['out', 'err', 'in'] as const) {
      const part = snap[k]
      const parts = [part.data]
      let start = part.start
      let end = part.start + part.data.length
      const want = snap.info[k].end
      while (end < want) {
        const r = await c.request<{ start: number; data: string }>('read', { procId, ring: k, from: end, max: ATTACH_CHUNK })
        if (!r.data) break
        if (r.start > end) {
          // the ring dropped what was not read yet: keep what follows (as an attach a moment later would have)
          parts.length = 0
          start = r.start
        }
        parts.push(r.data)
        end = r.start + r.data.length
      }
      snap[k] = { start, data: parts.join('') }
    }
    return snap
  }
  private setPrimary(c: DaemonClient): void {
    this.primary = c
    this.lastError = null
    this.refusedAt = null
    this.adopt(c, true)
  }

  /** Connect to the daemon, starting one when nothing answers. */
  ensure(): Promise<DaemonClient | null> {
    if (this.client) return Promise.resolve(this.client)
    if (this.stopped) return Promise.resolve(null)
    if (this.ensuring) return this.ensuring
    // refused this app a moment ago: sessions run in the app meanwhile; ask again only after REFUSED_RETRY_MS
    if (this.refusedAt !== null && Date.now() - this.refusedAt < REFUSED_RETRY_MS) return Promise.resolve(null)
    this.ensuring = (async () => {
      try {
        let c = await this.tryConnect(this.socketPath, 1000)
        // the socket path reaches another data folder's daemon: start nothing (it would refuse anyway)
        if (!c && this.foreign) return null
        // a daemon is there but did not answer (slow) or refused this app: never start a second one over it
        if (!c && (this.lastKind === 'timeout' || this.lastKind === 'refused')) {
          if (this.lastKind === 'refused') this.refusedAt = Date.now()
          return null
        }
        if (!c) {
          let launched: number | void
          try {
            launched = await this.o.launch()
          } catch (e) {
            this.lastError = `could not start the session daemon: ${String(e)}`
            this.o.log?.warn('daemon: launch failed', { e: String(e) })
            return null
          }
          const deadline = Date.now() + (this.o.launchWaitMs ?? 6000)
          while (!c && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 100))
            c = await this.tryConnect(this.socketPath, 1000)
            if (this.foreign) return null
            // it is up and refused this app (launched from a detached, launchd-adopted process): stop asking
            if (!c && this.lastKind === 'refused') {
              this.refusedAt = Date.now()
              // the daemon this app just started holds nothing and will never serve it: do not leave it running
              if (typeof launched === 'number' && launched > 0) {
                try {
                  ;(this.o.kill ?? ((pid, sig) => process.kill(pid, sig)))(launched, 'SIGTERM')
                } catch {
                  /* gone */
                }
                this.o.log?.warn('daemon: it refused this app; sessions run in the app', { pid: launched })
              }
              return null
            }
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

  /**
   * Takes a held process back: the proxy (prime it after using the snapshot) and the snapshot. A connection that drops
   * meanwhile is waited for (same daemon, new connection) and the attach asked again there.
   * When the snapshot says the process already ended (it exited after the app's list), prime() delivers that exit.
   */
  async attach(client: DaemonClient, proc: ProcInfo, from: { out?: number; err?: number; in?: number } = {}): Promise<{ remote: RemotePty | RemoteChild; snap: AttachResult }> {
    for (let tries = 0; ; tries++) {
      const c = await this.current(client)
      if (!c) throw new Error('The session daemon went away')
      const remote = proc.kind === 'pty' ? RemotePty.attach(c, proc.procId, proc.sessionId) : RemoteChild.attach(c, proc.procId, proc.sessionId)
      // known now (the reaper and the peer check need it before the snapshot is used)
      remote.pid = proc.pid
      let snap: AttachResult
      try {
        snap = await this.readAttach(c, proc.procId, from)
      } catch (e) {
        c.off(proc.procId)
        if (isDisconnect(c) && tries < 3) continue
        throw e
      }
      remote.exitedAtAttach = snap.info.exited
      if (!snap.info.exited) this.track(remote)
      return { remote, snap }
    }
  }

  /** A held process the app does not take back (its session is gone): stopped and forgotten (the daemon keeps no exit for it). */
  async discard(client: DaemonClient, proc: ProcInfo): Promise<void> {
    const c = await this.current(client)
    if (!c) return
    try {
      if (!proc.exited) {
        await c.request('signal', { procId: proc.procId, sig: proc.kind === 'pty' ? 'SIGHUP' : 'SIGTERM', group: true, release: true })
        setTimeout(() => void c.request('signal', { procId: proc.procId, sig: 'SIGKILL', group: true, release: true }).catch(() => undefined), 1500).unref?.()
      } else await c.request('release', { procId: proc.procId })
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
