/**
 * CLI-FIRST.md §13.3: the session daemon. Holds the PTYs and chat CLI processes of Principia's sessions so they outlive
 * the app (quit, crash, update). The app attaches over a unix socket, replays a process's output from an offset, writes
 * input, resizes and signals; the daemon never interprets what runs (a session's role is the app's opaque `meta`).
 * Spawners, the peer check, the clock and the exit are injected: tests drive it with fakes. No Electron imports.
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  DAEMON_FEATURES,
  DAEMON_PROTO,
  DAEMON_PROTO_MINOR,
  ATTACH_CHUNK,
  EXITED_KEEP_MS,
  HOLD_KEEP_MS,
  IDLE_EXIT_MS,
  UNUSED_EXIT_MS,
  LineReader,
  RING_CAP,
  SIDE_RING_CAP,
  SIGNALS,
  encode,
  type AttachResult,
  type ClientMsg,
  type DaemonHello,
  type DaemonStatus,
  type ExitInfo,
  type HoldInfo,
  type ProcInfo,
  type ProcKind,
  type SpawnSpec,
  type DaemonSessionsFile
} from './protocol'
import { Ring } from './ring'

/** The node-pty surface the daemon uses. */
export interface DaemonPty {
  pid: number
  onData(cb: (d: string) => void): unknown
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown
  write(d: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}

/** The ChildProcess surface the daemon uses (stdio pipes). */
export interface DaemonChild {
  pid?: number | undefined
  stdin: { write(d: string): boolean; end(): void; on?(ev: 'error', cb: (e: Error) => void): unknown } | null
  stdout: { on(ev: 'data', cb: (d: Buffer | string) => void): unknown } | null
  stderr: { on(ev: 'data', cb: (d: Buffer | string) => void): unknown } | null
  on(ev: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(ev: 'error', cb: (e: Error) => void): unknown
  kill(signal?: NodeJS.Signals): boolean
}

export interface DaemonLog {
  info(m: string, meta?: Record<string, unknown>): void
  warn(m: string, meta?: Record<string, unknown>): void
}

export interface DaemonServerOptions {
  userData: string
  /** the app version this daemon was built with */
  version: string
  /** the build of the daemon script (mtime+size): an app whose script differs hands over to a fresh daemon */
  build?: string
  socketPath: string
  spawnPty(file: string, args: string[], opts: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }): DaemonPty
  spawnPipe(file: string, args: string[], opts: { cwd: string; env: Record<string, string> }): DaemonChild
  /** why this connection may not talk to the daemon (null = it may). Absent = every same-uid peer may (tests). */
  peer?(socket: net.Socket): Promise<string | null>
  killGroup?(pid: number, sig: NodeJS.Signals): boolean
  log?: DaemonLog
  now?(): number
  idleMs?: number
  /** exit after this when no app has attached yet and nothing is held (tests) */
  unusedMs?: number
  ringCap?: number
  sideCap?: number
  exitedKeepMs?: number
  holdKeepMs?: number
  /** how often idle / retention is checked (default 15 s) */
  tickMs?: number
  /** ends the daemon process (default process.exit) */
  exit?(code: number): void
  /** where the daemon says which sessions it keeps (daemonSessionsPath; main.ts). Absent = not written (tests). */
  sessionsFile?: string
}

interface Proc {
  procId: string
  sessionId: string
  kind: ProcKind
  pid: number
  spec: SpawnSpec
  meta: Record<string, unknown>
  startedAt: string
  out: Ring
  err: Ring
  in: Ring
  mark: number
  /** the app's log length at `mark` (ProcInfo.markLog) */
  markLog: number | null
  exited: ExitInfo | null
  pty: DaemonPty | null
  child: DaemonChild | null
  /** the app discarded it: forgotten as soon as it ends (nobody will take its exit back) */
  releaseOnExit: boolean
}

interface Client {
  sock: net.Socket
  role: 'app' | 'probe' | null
  attached: Set<string>
}

const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const HELLO_TIMEOUT_MS = 5000
const KILL_GRACE_MS = 1500

class ReqError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

const defaultKillGroup = (pid: number, sig: NodeJS.Signals): boolean => {
  if (!(pid > 1)) return false
  try {
    process.kill(-pid, sig)
    return true
  } catch {
    try {
      process.kill(pid, sig)
      return true
    } catch {
      return false
    }
  }
}

export class DaemonServer {
  private procs = new Map<string, Proc>()
  private holds = new Map<string, HoldInfo>()
  private clients = new Set<Client>()
  private server: net.Server | null = null
  private tick: NodeJS.Timeout | null = null
  private idleSince: number | null
  private retiring = false
  private retireExit: NodeJS.Timeout | null = null
  private closing = false
  readonly startedAt: string
  socketPath: string

  constructor(private o: DaemonServerOptions) {
    this.startedAt = new Date(this.now()).toISOString()
    this.idleSince = this.now()
    this.socketPath = o.socketPath
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now()
  }

  // ---------- lifecycle ----------

  /** Listens on the socket (dir 0700, socket 0600). Refuses when another daemon already answers there. */
  async listen(): Promise<void> {
    const dir = path.dirname(this.socketPath)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(dir, 0o700)
    } catch {
      /* best effort */
    }
    if (fs.existsSync(this.socketPath)) {
      if (await answers(this.socketPath)) throw new Error(`another daemon already answers on ${this.socketPath}`)
      fs.rmSync(this.socketPath, { force: true })
    }
    const server = net.createServer((sock) => (this.closing ? sock.destroy() : this.accept(sock)))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      // umask for the bind, then chmod: the socket is never reachable by another user, not even for an instant
      const old = process.umask(0o177)
      try {
        server.listen(this.socketPath, () => {
          server.off('error', reject)
          resolve()
        })
      } finally {
        process.umask(old)
      }
    })
    fs.chmodSync(this.socketPath, 0o600)
    const every = this.o.tickMs ?? 15_000
    this.tick = setInterval(() => this.onTick(), every)
    this.tick.unref?.()
    this.writeSessions()
    this.o.log?.info('daemon: listening', { socket: this.socketPath, version: this.o.version, pid: process.pid })
  }

  /** Stops listening; kill = stop every process first (SIGHUP/SIGTERM, SIGKILL after 1.5 s). Then exit. */
  async close(o: { kill: boolean; code?: number; why?: string } = { kill: false }): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.o.log?.info('daemon: closing', { kill: o.kill, why: o.why ?? null, live: this.liveCount() })
    if (this.tick) clearInterval(this.tick)
    this.tick = null
    if (o.kill) await this.killAll()
    // no new connection from here on (a retired daemon never closes its server: see below)
    const serverClosed = this.retiring || !this.server ? Promise.resolve() : new Promise<void>((r) => this.server!.close(() => r()))
    // the last events (a process's exit) reach the app before the connection ends: end, then destroy what lingers
    const ends = [...this.clients].map(
      (c) =>
        new Promise<void>((r) => {
          const t = setTimeout(() => (c.sock.destroy(), r()), 1000)
          t.unref?.()
          c.sock.once('close', () => (clearTimeout(t), r()))
          c.sock.end()
        })
    )
    await Promise.all(ends)
    this.clients.clear()
    if (this.retiring) {
      // libuv unlinks the path a server was bound to when it closes: that is the main path, a fresh daemon's now.
      // A retired daemon never closes its server: it removes its own moved socket file and exits.
      this.server?.unref()
      fs.rmSync(this.socketPath, { force: true })
    } else {
      await serverClosed
      try {
        if (fs.existsSync(this.socketPath) && !(await answers(this.socketPath))) fs.rmSync(this.socketPath, { force: true })
      } catch {
        /* gone */
      }
    }
    try {
      this.removeSessions()
    } catch {
      /* gone */
    }
    ;(this.o.exit ?? ((c: number) => process.exit(c)))(o.code ?? 0)
  }

  private async killAll(): Promise<void> {
    const live = [...this.procs.values()].filter((p) => !p.exited)
    for (const p of live) this.signal(p, p.kind === 'pty' ? 'SIGHUP' : 'SIGTERM', true)
    const deadline = this.now() + KILL_GRACE_MS
    while (live.some((p) => !p.exited) && this.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    for (const p of live) if (!p.exited) this.signal(p, 'SIGKILL', true)
  }

  liveCount(): number {
    let n = 0
    for (const p of this.procs.values()) if (!p.exited) n++
    return n
  }
  /** an app has attached since start (a daemon whose every app was refused exits sooner: UNUSED_EXIT_MS) */
  private servedApp = false

  private appClients(): number {
    let n = 0
    for (const c of this.clients) if (c.role === 'app') n++
    return n
  }

  /**
   * Is anything kept for the app: a live process, an exited one it has not released (its exit code and last output:
   * the session ends normally when the app comes back), or a hold (a chat asleep). Only with none of them may the
   * daemon go, or a session would come back from the crash path instead of as it was.
   */
  private keepsSomething(): boolean {
    return this.procs.size > 0 || this.holds.size > 0
  }

  /** The sessions this daemon keeps, for an app that cannot reach it (protocol.ts daemonSessionsPath). */
  private sessionsWritten: string | null = null
  private writeSessions(): void {
    const file = this.o.sessionsFile
    if (!file || this.closing) return
    const sessions = [...new Set([...[...this.procs.values()].map((p) => p.sessionId), ...this.holds.keys()])].sort()
    const body: DaemonSessionsFile = { pid: process.pid, socket: this.socketPath, userData: this.o.userData, sessions }
    const text = JSON.stringify(body)
    if (text === this.sessionsWritten) return
    try {
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, text, { mode: 0o600 })
      fs.renameSync(tmp, file)
      this.sessionsWritten = text
    } catch (e) {
      this.o.log?.warn('daemon: could not write its sessions file', { e: String(e) })
    }
  }
  private removeSessions(): void {
    if (this.o.sessionsFile) fs.rmSync(this.o.sessionsFile, { force: true })
  }

  /**
   * Idle = nothing kept and no app connected; after idleMs the daemon exits. A retiring daemon exits as soon as
   * nothing is kept.
   */
  private updateIdle(): void {
    this.writeSessions()
    const idle = !this.keepsSomething() && this.appClients() === 0
    if (idle && this.idleSince === null) this.idleSince = this.now()
    if (!idle) this.idleSince = null
    if (this.retiring && !this.keepsSomething() && !this.closing && !this.retireExit) {
      // after the reply to what emptied it (a release) has gone out
      this.retireExit = setTimeout(() => {
        this.retireExit = null
        if (this.retiring && !this.keepsSomething() && !this.closing) void this.close({ kill: false, why: 'retired: nothing left' })
      }, 0)
    }
  }

  onTick(): void {
    if (this.closing) return
    const now = this.now()
    // exited processes nobody took back
    for (const [id, p] of this.procs) {
      if (p.exited && now - Date.parse(p.exited.at) > (this.o.exitedKeepMs ?? EXITED_KEEP_MS)) this.procs.delete(id)
    }
    // holds of an app that never came back
    for (const [id, h] of this.holds) if (now - Date.parse(h.heldAt) > (this.o.holdKeepMs ?? HOLD_KEEP_MS)) this.holds.delete(id)
    this.updateIdle()
    const limit = this.servedApp ? (this.o.idleMs ?? IDLE_EXIT_MS) : (this.o.unusedMs ?? UNUSED_EXIT_MS)
    if (this.idleSince !== null && now - this.idleSince >= limit) void this.close({ kill: false, why: this.servedApp ? 'idle' : 'no app attached' })
  }

  // ---------- connections ----------

  private accept(sock: net.Socket): void {
    const c: Client = { sock, role: null, attached: new Set() }
    this.clients.add(c)
    sock.setEncoding('utf8')
    const helloTimer = setTimeout(() => {
      if (!c.role) sock.destroy()
    }, HELLO_TIMEOUT_MS)
    let checked: Promise<string | null> = this.o.peer ? this.o.peer(sock).catch((e: unknown) => `peer check failed: ${String(e)}`) : Promise.resolve(null)
    const reader = new LineReader(
      (m) => {
        checked = checked.then(async (refused) => {
          if (refused) return refused
          await this.onMessage(c, m as ClientMsg)
          return null
        })
      },
      () => sock.destroy()
    )
    sock.on('data', (d) => reader.push(typeof d === 'string' ? d : String(d)))
    sock.on('error', () => undefined)
    sock.on('close', () => {
      clearTimeout(helloTimer)
      this.clients.delete(c)
      this.updateIdle()
    })
    void checked.then((refused) => {
      if (!refused) return
      this.o.log?.warn('daemon: connection refused', { reason: refused })
      this.send(c, { t: 'refuse', reason: refused })
      sock.end()
    })
  }

  private send(c: Client, o: unknown): void {
    if (c.sock.destroyed) return
    try {
      c.sock.write(encode(o))
    } catch {
      /* gone */
    }
  }

  private async onMessage(c: Client, m: ClientMsg): Promise<void> {
    if (!m || typeof m !== 'object') return
    if (m.t === 'hello') {
      if (m.proto !== DAEMON_PROTO) {
        this.send(c, { t: 'refuse', reason: `this daemon speaks protocol ${DAEMON_PROTO}, the app ${String(m.proto)}` })
        c.sock.end()
        return
      }
      c.role = m.role === 'app' ? 'app' : 'probe'
      if (c.role === 'app') this.servedApp = true
      const hello: DaemonHello = {
        t: 'hello',
        proto: DAEMON_PROTO,
        minor: DAEMON_PROTO_MINOR,
        daemon: this.o.build ? `${this.o.version}+${this.o.build}` : this.o.version,
        pid: process.pid,
        startedAt: this.startedAt,
        userData: this.o.userData,
        features: [...DAEMON_FEATURES],
        minClientProto: DAEMON_PROTO,
        retiring: this.retiring
      }
      this.send(c, hello)
      this.updateIdle()
      return
    }
    if (!c.role) {
      c.sock.destroy()
      return
    }
    if (m.t === 'cast') {
      try {
        this.call(c, m.m, m.p ?? {})
      } catch {
        /* a cast has no reply */
      }
      return
    }
    if (m.t === 'req') {
      try {
        const r = this.call(c, m.m, m.p ?? {})
        this.send(c, { t: 'res', id: m.id, ok: true, r: r ?? null })
      } catch (e) {
        const code = e instanceof ReqError ? e.code : 'internal'
        this.send(c, { t: 'res', id: m.id, ok: false, e: { code, message: e instanceof Error ? e.message : String(e) } })
      }
    }
  }

  private need(p: Record<string, unknown>): Proc {
    const id = typeof p.procId === 'string' ? p.procId : ''
    const proc = this.procs.get(id)
    if (!proc) throw new ReqError('not_found', `no process ${id}`)
    return proc
  }

  private call(c: Client, m: string, p: Record<string, unknown>): unknown {
    const probeOk = m === 'status'
    if (c.role !== 'app' && !probeOk) throw new ReqError('forbidden', 'probe connections may only ask for status')
    switch (m) {
      case 'status':
        return this.status()
      case 'spawn':
        return this.spawn(c, p)
      case 'list':
        return { holds: [...this.holds.values()], procs: [...this.procs.values()].map((x) => this.info(x, true)) }
      case 'attach':
        return this.attach(c, p)
      case 'read': {
        // the rest of a ring after a chunked attach
        const proc = this.need(p)
        const ring = p.ring === 'err' ? proc.err : p.ring === 'in' ? proc.in : proc.out
        return ring.since(typeof p.from === 'number' && Number.isFinite(p.from) ? p.from : 0, chunkMax(p.max))
      }
      case 'detach': {
        c.attached.delete(String(p.procId ?? ''))
        return { ok: true }
      }
      case 'write': {
        const proc = this.need(p)
        const d = typeof p.d === 'string' ? p.d : ''
        if (!d || proc.exited) return { written: false }
        if (proc.pty) proc.pty.write(d)
        else {
          proc.in.append(d)
          proc.child?.stdin?.write(d)
        }
        return { written: true }
      }
      case 'end': {
        const proc = this.need(p)
        try {
          proc.child?.stdin?.end()
        } catch {
          /* closed */
        }
        return { ok: true }
      }
      case 'resize': {
        const proc = this.need(p)
        const cols = clampInt(p.cols, 20, 500, 120)
        const rows = clampInt(p.rows, 5, 300, 32)
        if (proc.pty && !proc.exited) {
          try {
            proc.pty.resize(cols, rows)
          } catch {
            /* gone */
          }
        }
        proc.spec.cols = cols
        proc.spec.rows = rows
        return { ok: true }
      }
      case 'signal': {
        const proc = this.need(p)
        const sig = SIGNALS[String(p.sig ?? 'SIGTERM')]
        if (!sig) throw new ReqError('bad_request', `unknown signal ${String(p.sig)}`)
        if (p.release === true) {
          proc.releaseOnExit = true
          if (proc.exited) {
            this.forget(proc)
            return { sent: false }
          }
        }
        return { sent: this.signal(proc, sig, p.group !== false) }
      }
      case 'release': {
        const proc = this.need(p)
        if (!proc.exited) throw new ReqError('conflict', 'that process is still running')
        this.forget(proc)
        return { ok: true }
      }
      case 'mark': {
        const proc = this.need(p)
        const at = typeof p.at === 'number' && Number.isFinite(p.at) ? p.at : 0
        const next = Math.max(proc.mark, Math.min(at, proc.out.end))
        // the log length belongs to exactly this mark: kept only when the mark is the one the app sent
        const log = typeof p.log === 'number' && Number.isSafeInteger(p.log) && p.log >= 0 ? p.log : null
        if (next !== proc.mark || next === at) proc.markLog = next === at ? log : null
        proc.mark = next
        return { ok: true }
      }
      case 'meta': {
        // the app's view of a process changed (a chat's mode): kept for its next reattach
        const proc = this.need(p)
        if (p.meta && typeof p.meta === 'object') proc.meta = p.meta as Record<string, unknown>
        return { ok: true }
      }
      case 'hold': {
        const sessionId = String(p.sessionId ?? '')
        if (!ID_RE.test(sessionId)) throw new ReqError('bad_request', 'bad session id')
        this.holds.set(sessionId, { sessionId, meta: (p.meta && typeof p.meta === 'object' ? p.meta : {}) as Record<string, unknown>, heldAt: new Date(this.now()).toISOString() })
        return { ok: true }
      }
      case 'unhold': {
        this.holds.delete(String(p.sessionId ?? ''))
        this.updateIdle()
        return { ok: true }
      }
      case 'retire':
        return this.retire()
      case 'shutdown': {
        const kill = p.kill === true
        setTimeout(() => void this.close({ kill, why: 'asked by the app' }), 10)
        return { closing: true, live: this.liveCount() }
      }
      default:
        throw new ReqError('unknown_method', `the daemon has no method ${m}`)
    }
  }

  status(): DaemonStatus {
    return {
      version: this.o.build ? `${this.o.version}+${this.o.build}` : this.o.version,
      proto: DAEMON_PROTO,
      minor: DAEMON_PROTO_MINOR,
      pid: process.pid,
      startedAt: this.startedAt,
      userData: this.o.userData,
      clients: this.appClients(),
      retiring: this.retiring,
      idleSince: this.idleSince === null ? null : new Date(this.idleSince).toISOString(),
      procs: [...this.procs.values()].map((x) => ({ procId: x.procId, sessionId: x.sessionId, kind: x.kind, pid: x.pid, live: !x.exited, startedAt: x.startedAt })),
      holds: [...this.holds.keys()]
    }
  }

  /**
   * Handover (§13.3.2): this daemon steps aside for a fresh one. Its socket file moves to `…-retired-<pid>.sock` (the
   * listening socket stays bound, so the app keeps talking to it there), it starts nothing new, and it exits as soon as
   * no process is live and nothing is held. The main socket path is free for the new daemon at once.
   */
  private retire(): { socketPath: string } {
    if (!this.retiring) {
      const ext = path.extname(this.socketPath)
      const moved = `${this.socketPath.slice(0, -ext.length || undefined)}-retired-${process.pid}${ext}`
      try {
        fs.renameSync(this.socketPath, moved)
        this.socketPath = moved
      } catch (e) {
        throw new ReqError('internal', `could not move the socket aside: ${String(e)}`)
      }
      this.retiring = true
      this.o.log?.info('daemon: retiring', { socket: this.socketPath, live: this.liveCount(), holds: this.holds.size })
      setTimeout(() => this.updateIdle(), 0)
    }
    return { socketPath: this.socketPath }
  }

  // ---------- processes ----------

  private info(p: Proc, withSpec = false): ProcInfo {
    return {
      procId: p.procId,
      sessionId: p.sessionId,
      kind: p.kind,
      pid: p.pid,
      startedAt: p.startedAt,
      meta: p.meta,
      exited: p.exited,
      out: { start: p.out.start, end: p.out.end },
      err: { start: p.err.start, end: p.err.end },
      in: { start: p.in.start, end: p.in.end },
      mark: p.mark,
      markLog: p.markLog,
      ...(withSpec ? { spec: p.spec } : {})
    }
  }

  private spawn(c: Client, p: Record<string, unknown>): { pid: number; startedAt: string } {
    if (this.retiring) throw new ReqError('retiring', 'this daemon is handing over to a newer one')
    const procId = String(p.procId ?? '')
    const sessionId = String(p.sessionId ?? '')
    if (!ID_RE.test(procId) || !ID_RE.test(sessionId)) throw new ReqError('bad_request', 'bad process or session id')
    const cur = this.procs.get(procId)
    if (cur && !cur.exited) throw new ReqError('conflict', `process ${procId} is already running`)
    const kind: ProcKind = p.kind === 'pipe' ? 'pipe' : 'pty'
    const s = (p.spec ?? {}) as Partial<SpawnSpec>
    if (typeof s.file !== 'string' || !s.file || !Array.isArray(s.args) || typeof s.cwd !== 'string') throw new ReqError('bad_request', 'spawn needs file, args and cwd')
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(s.env ?? {})) if (typeof v === 'string') env[k] = v
    const spec: SpawnSpec = { file: s.file, args: s.args.map(String), cwd: s.cwd, env, cols: clampInt(s.cols, 20, 500, 120), rows: clampInt(s.rows, 5, 300, 32), name: typeof s.name === 'string' ? s.name : 'xterm-256color' }
    const proc: Proc = {
      procId,
      sessionId,
      kind,
      pid: 0,
      spec,
      meta: (p.meta && typeof p.meta === 'object' ? p.meta : {}) as Record<string, unknown>,
      startedAt: new Date(this.now()).toISOString(),
      out: new Ring(this.o.ringCap ?? RING_CAP),
      err: new Ring(this.o.sideCap ?? SIDE_RING_CAP),
      in: new Ring(this.o.sideCap ?? SIDE_RING_CAP),
      mark: 0,
      markLog: null,
      exited: null,
      pty: null,
      child: null,
      releaseOnExit: false
    }
    try {
      if (kind === 'pty') {
        const pty = this.o.spawnPty(spec.file, spec.args, { name: spec.name!, cols: spec.cols!, rows: spec.rows!, cwd: spec.cwd, env })
        proc.pty = pty
        proc.pid = pty.pid
        pty.onData((d) => this.output(proc, 'o', d))
        pty.onExit(({ exitCode, signal }) => this.exited(proc, exitCode, signal ?? null))
      } else {
        const child = this.o.spawnPipe(spec.file, spec.args, { cwd: spec.cwd, env })
        if (!child.pid) {
          // ENOENT and friends: node reports them on 'error' a tick later
          child.on('error', () => undefined)
          throw new ReqError('spawn_failed', `could not start ${spec.file}`)
        }
        proc.child = child
        proc.pid = child.pid
        const out = new StringDecoder('utf8')
        const err = new StringDecoder('utf8')
        child.stdout?.on('data', (d) => this.output(proc, 'o', typeof d === 'string' ? d : out.write(d)))
        child.stderr?.on('data', (d) => this.output(proc, 'e', typeof d === 'string' ? d : err.write(d)))
        child.stdin?.on?.('error', () => undefined)
        child.on('error', () => this.exited(proc, null, null))
        child.on('exit', (code, signal) => this.exited(proc, code, signal ? (signalNumber(signal) ?? 1) : null))
      }
    } catch (e) {
      if (e instanceof ReqError) throw e
      throw new ReqError('spawn_failed', `could not start ${spec.file}: ${e instanceof Error ? e.message : String(e)}`)
    }
    this.procs.set(procId, proc)
    c.attached.add(procId)
    this.o.log?.info('daemon: started', { procId, sessionId, kind, pid: proc.pid })
    this.updateIdle()
    return { pid: proc.pid, startedAt: proc.startedAt }
  }

  private attach(c: Client, p: Record<string, unknown>): AttachResult {
    const proc = this.need(p)
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    // an app of 1.1+ asks for chunks (`max`) and reads the rest; an older one gets the whole rings, as before
    const max = p.max === undefined ? Infinity : chunkMax(p.max)
    c.attached.add(proc.procId)
    return { info: this.info(proc), out: proc.out.since(num(p.from), max), err: proc.err.since(num(p.errFrom), max), in: proc.in.since(num(p.inFrom), max) }
  }

  private forget(proc: Proc): void {
    this.procs.delete(proc.procId)
    for (const cl of this.clients) cl.attached.delete(proc.procId)
    this.updateIdle()
  }

  private output(proc: Proc, s: 'o' | 'e', d: string): void {
    if (!d) return
    const ring = s === 'o' ? proc.out : proc.err
    const at = ring.end
    ring.append(d)
    for (const c of this.clients) if (c.attached.has(proc.procId)) this.send(c, { t: 'ev', e: 'data', proc: proc.procId, s, at, d })
  }

  private exited(proc: Proc, code: number | null, signal: number | null): void {
    if (proc.exited) return
    proc.exited = { code, signal, at: new Date(this.now()).toISOString() }
    proc.pty = null
    this.o.log?.info('daemon: exited', { procId: proc.procId, code, signal })
    for (const c of this.clients) if (c.attached.has(proc.procId)) this.send(c, { t: 'ev', e: 'exit', proc: proc.procId, code, signal })
    if (proc.releaseOnExit) this.forget(proc)
    else this.updateIdle()
  }

  private signal(proc: Proc, sig: NodeJS.Signals, group: boolean): boolean {
    if (proc.exited) return false
    const kg = this.o.killGroup ?? defaultKillGroup
    if (group && proc.pid > 1 && kg(proc.pid, sig)) return true
    try {
      if (proc.pty) proc.pty.kill(sig)
      else proc.child?.kill(sig)
      return true
    } catch {
      return false
    }
  }
}

/** A chunk size asked for, never above ATTACH_CHUNK (one reply line stays far below MAX_LINE). */
function chunkMax(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return ATTACH_CHUNK
  return Math.min(Math.floor(v), ATTACH_CHUNK)
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return dflt
  return Math.min(max, Math.max(min, Math.floor(v)))
}

const SIGNAL_NUMBERS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGUSR1: 30, SIGUSR2: 31, SIGTERM: 15 }
function signalNumber(sig: NodeJS.Signals): number | null {
  return SIGNAL_NUMBERS[sig] ?? null
}

/** Does something answer on this socket path (a live daemon)? */
export function answers(socketPath: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(socketPath)
    const t = setTimeout(() => {
      s.destroy()
      resolve(false)
    }, timeoutMs)
    s.once('connect', () => {
      clearTimeout(t)
      s.destroy()
      resolve(true)
    })
    s.once('error', () => {
      clearTimeout(t)
      resolve(false)
    })
  })
}
