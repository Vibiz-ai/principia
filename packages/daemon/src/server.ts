/**
 * The session daemon (ported from v1 src/daemon/server.ts, protocol in @principia/protocol `daemon`). It holds the
 * PTYs of the agents' CLIs so they outlive principiad (crash, restart, upgrade). principiad attaches over a 0600 unix
 * socket, replays a process's output from an offset, writes input, resizes and signals; the daemon never interprets
 * what runs (an agent's role is principiad's opaque `meta`). Spawner, memory cap, clock, identity and exit are
 * injected so tests drive it with fakes.
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { z } from 'zod'
import { daemon as P, type ErrorCode } from '@principia/protocol'
import { Ring } from './ring.ts'
import { NO_MEMORY_CAP, scopeUnitName, type MemoryCap } from './memcap.ts'
import type { PtyLike, SpawnPty } from './pty.ts'
import { killGroup as defaultKillGroup, procIdent as defaultProcIdent, retiredSocketName, sessionsFileName, writeSessionsFile, type SessionsFile } from './sessions.ts'

export interface DaemonLog {
  info(m: string, meta?: Record<string, unknown>): void
  warn(m: string, meta?: Record<string, unknown>): void
}

export interface DaemonServerOptions {
  /** where the socket and the sessions file live (dir 0700) */
  runDir: string
  /** default `<runDir>/daemon-v2.sock` */
  socketPath?: string
  version: string
  spawnPty: SpawnPty
  /** default: no caps */
  memoryCap?: MemoryCap
  log?: DaemonLog
  /** default process.pid (tests running two daemons in one process give their own) */
  pid?: number
  /** start identity of a pid (sessions.ts procIdent) */
  procIdent?(pid: number): string | null
  killGroup?(pid: number, sig: NodeJS.Signals): boolean
  now?(): number
  ringCap?: number
  exitedKeepMs?: number
  /** how often retention is checked (default 60 s) */
  tickMs?: number
  /** kept in the spawned env when a scope wraps the spawn (systemd-run --user needs them); default from process.env */
  systemdEnv?: Record<string, string>
  /** ends the daemon process (default process.exit) */
  exit?(code: number): void
  /** write the sessions file (default true) */
  sessionsFile?: boolean
}

interface Proc {
  procId: string
  pid: number
  ident: string | null
  cols: number
  rows: number
  meta: Record<string, unknown>
  startedAt: string
  out: Ring
  mark: number
  markLog: number | null
  exited: P.ExitInfo | null
  /** the process ended and the daemon is reading its scope's result (oom) */
  settling: boolean
  pty: PtyLike | null
  scope: string | null
  /** principiad discarded it: forgotten as soon as it ends */
  releaseOnExit: boolean
  killTimer: NodeJS.Timeout | null
}

interface Client {
  sock: net.Socket
  role: 'server' | 'probe' | null
  name: string
  attached: Set<string>
}

const HELLO_TIMEOUT_MS = 5000
const CLOSE_GRACE_MS = 1500

export class ReqError extends Error {
  readonly code: ErrorCode
  readonly details: unknown
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message)
    this.code = code
    this.details = details
  }
}

export class DaemonServer {
  private procs = new Map<string, Proc>()
  private clients = new Set<Client>()
  private server: net.Server | null = null
  private tick: NodeJS.Timeout | null = null
  private retiring = false
  private retireExit: NodeJS.Timeout | null = null
  private closing = false
  private readonly o: DaemonServerOptions
  private readonly cap: MemoryCap
  readonly pid: number
  readonly startedAt: string
  socketPath: string

  constructor(o: DaemonServerOptions) {
    this.o = o
    this.cap = o.memoryCap ?? NO_MEMORY_CAP('not configured')
    this.pid = o.pid ?? process.pid
    this.startedAt = new Date(this.now()).toISOString()
    this.socketPath = o.socketPath ?? path.join(o.runDir, P.daemonSocketName())
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now()
  }
  private ident(pid: number): string | null {
    return (this.o.procIdent ?? defaultProcIdent)(pid)
  }

  get features(): string[] {
    return P.DAEMON_FEATURES.filter((f) => f !== 'memory-cap' || this.cap.available)
  }

  // ---------- lifecycle ----------

  /** Listens on the socket (dir 0700, socket 0600). Refuses when another daemon already answers there. */
  async listen(): Promise<void> {
    fs.mkdirSync(this.o.runDir, { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(this.o.runDir, 0o700)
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
    this.tick = setInterval(() => this.onTick(), this.o.tickMs ?? 60_000)
    this.tick.unref?.()
    this.writeSessions()
    this.o.log?.info('daemon: listening', { socket: this.socketPath, version: this.o.version, pid: this.pid, memoryCap: this.cap.reason })
  }

  /** Stops listening; kill = end every process first (SIGHUP, SIGKILL after 1.5 s). Then exit. */
  async close(o: { kill: boolean; code?: number; why?: string } = { kill: false }): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.o.log?.info('daemon: closing', { kill: o.kill, why: o.why ?? null, live: this.liveCount() })
    if (this.tick) clearInterval(this.tick)
    this.tick = null
    if (o.kill) await this.killAll()
    // a retired daemon never closes its server: libuv would unlink the path it was bound to, now the new daemon's
    const serverClosed = this.retiring || !this.server ? Promise.resolve() : new Promise<void>((r) => this.server!.close(() => r()))
    // the last events (a process's exit) reach the clients before their connection ends
    await Promise.all(
      [...this.clients].map(
        (c) =>
          new Promise<void>((r) => {
            const t = setTimeout(() => (c.sock.destroy(), r()), 1000)
            t.unref?.()
            c.sock.once('close', () => (clearTimeout(t), r()))
            c.sock.end()
          }),
      ),
    )
    for (const c of this.clients) c.sock.destroy()
    this.clients.clear()
    if (this.retiring) {
      this.server?.unref()
      fs.rmSync(this.socketPath, { force: true })
    } else {
      await serverClosed
    }
    for (const p of this.procs.values()) if (p.killTimer) clearTimeout(p.killTimer)
    if (this.o.sessionsFile !== false) fs.rmSync(this.sessionsPath(), { force: true })
    ;(this.o.exit ?? ((c: number) => process.exit(c)))(o.code ?? 0)
  }

  private async killAll(): Promise<void> {
    const live = [...this.procs.values()].filter((p) => !p.exited && !p.settling)
    for (const p of live) this.sendSignal(p, 'SIGHUP')
    const deadline = this.now() + CLOSE_GRACE_MS
    while (live.some((p) => !p.exited && !p.settling) && this.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    for (const p of live) if (!p.exited && !p.settling) this.sendSignal(p, 'SIGKILL')
    // let their exit (and its event) through
    const end = this.now() + 1000
    while (live.some((p) => !p.exited) && this.now() < end) await new Promise((r) => setTimeout(r, 25))
  }

  liveCount(): number {
    let n = 0
    for (const p of this.procs.values()) if (!p.exited) n++
    return n
  }

  sessionsPath(): string {
    return path.join(this.o.runDir, sessionsFileName(P.DAEMON_PROTO, this.pid))
  }

  private sessionsWritten: string | null = null
  private selfIdent: string | null | undefined
  private writeSessions(): void {
    if (this.o.sessionsFile === false || this.closing) return
    const body: SessionsFile = {
      v: 1,
      proto: P.DAEMON_PROTO,
      pid: this.pid,
      ident: this.selfIdent === undefined ? (this.selfIdent = this.ident(this.pid)) : this.selfIdent,
      socket: this.socketPath,
      version: this.o.version,
      startedAt: this.startedAt,
      retiring: this.retiring,
      procs: [...this.procs.values()].map((p) => ({ procId: p.procId, pid: p.pid, ident: p.ident, scope: p.scope, startedAt: p.startedAt, live: !p.exited })),
    }
    const text = JSON.stringify(body)
    if (text === this.sessionsWritten) return
    try {
      writeSessionsFile(this.sessionsPath(), body)
      this.sessionsWritten = text
    } catch (e) {
      this.o.log?.warn('daemon: could not write its sessions file', { e: String(e) })
    }
  }

  /** after anything kept changed: the sessions file, and a retiring daemon's exit once nothing is kept */
  private changed(): void {
    this.writeSessions()
    if (this.retiring && this.procs.size === 0 && !this.closing && !this.retireExit) {
      // after the reply to what emptied it (a release) has gone out
      this.retireExit = setTimeout(() => {
        this.retireExit = null
        if (this.retiring && this.procs.size === 0 && !this.closing) void this.close({ kill: false, why: 'retired: nothing left' })
      }, 20)
    }
  }

  onTick(): void {
    if (this.closing) return
    const now = this.now()
    let dropped = false
    for (const [id, p] of this.procs) {
      if (p.exited && now - Date.parse(p.exited.at) > (this.o.exitedKeepMs ?? P.EXITED_KEEP_MS)) {
        this.procs.delete(id)
        dropped = true
      }
    }
    if (dropped) this.changed()
  }

  // ---------- connections ----------

  private accept(sock: net.Socket): void {
    const c: Client = { sock, role: null, name: '', attached: new Set() }
    this.clients.add(c)
    sock.setEncoding('utf8')
    const helloTimer = setTimeout(() => {
      if (!c.role) sock.destroy()
    }, HELLO_TIMEOUT_MS)
    const reader = new P.LineReader(
      (m) => this.onMessage(c, m),
      () => sock.destroy(),
    )
    sock.on('data', (d) => reader.push(typeof d === 'string' ? d : String(d)))
    sock.on('error', () => undefined)
    sock.on('close', () => {
      clearTimeout(helloTimer)
      this.clients.delete(c)
    })
  }

  private send(c: Client, o: unknown): void {
    if (c.sock.destroyed) return
    try {
      c.sock.write(P.encodeLine(o))
    } catch {
      /* gone */
    }
  }

  private onMessage(c: Client, raw: unknown): void {
    const parsed = P.DaemonClientMsg.safeParse(raw)
    if (!parsed.success) {
      if (!c.role) c.sock.destroy()
      return
    }
    const m = parsed.data
    if (m.t === 'hello') {
      if (m.proto !== P.DAEMON_PROTO) {
        this.send(c, { t: 'refuse', reason: `this daemon speaks protocol ${P.DAEMON_PROTO}, the client ${m.proto}` })
        c.sock.end()
        return
      }
      c.role = m.role
      c.name = m.client
      const hello: P.DaemonHello = {
        t: 'hello',
        proto: P.DAEMON_PROTO,
        minor: P.DAEMON_PROTO_MINOR,
        daemon: this.o.version,
        pid: this.pid,
        startedAt: this.startedAt,
        features: this.features,
        retiring: this.retiring,
      }
      this.send(c, hello)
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
    try {
      const r = this.call(c, m.m, m.p ?? {})
      this.send(c, { t: 'res', id: m.id, ok: true, r: r ?? null })
    } catch (e) {
      const err = e instanceof ReqError ? e : new ReqError('internal', e instanceof Error ? e.message : String(e))
      this.send(c, { t: 'res', id: m.id, ok: false, e: { code: err.code, message: err.message, ...(err.details === undefined ? {} : { details: err.details }) } })
    }
  }

  private need(procId: string): Proc {
    const proc = this.procs.get(procId)
    if (!proc) throw new ReqError('not_found', `no process ${procId}`)
    return proc
  }

  private params<M extends P.DaemonMethod>(m: M, p: unknown): z.output<(typeof P.DAEMON_METHODS)[M]['params']> {
    const r = P.DAEMON_METHODS[m].params.safeParse(p)
    if (!r.success) throw new ReqError('invalid_args', `bad params for ${m}`, r.error.issues)
    return r.data as z.output<(typeof P.DAEMON_METHODS)[M]['params']>
  }

  private call(c: Client, m: string, p: unknown): unknown {
    if (!Object.hasOwn(P.DAEMON_METHODS, m)) throw new ReqError('unknown_command', `the daemon has no method ${m}`)
    const method = m as P.DaemonMethod
    if (c.role !== 'server' && method !== 'status') throw new ReqError('forbidden', 'probe connections may only ask for status')
    switch (method) {
      case 'status':
        return this.status()
      case 'spawn':
        return this.spawn(c, this.params('spawn', p))
      case 'list':
        return { procs: [...this.procs.values()].map((x) => this.info(x)) }
      case 'attach': {
        const a = this.params('attach', p)
        const proc = this.need(a.procId)
        c.attached.add(proc.procId)
        return { info: this.info(proc), out: proc.out.since(a.from, a.max) }
      }
      case 'read': {
        const a = this.params('read', p)
        return this.need(a.procId).out.since(a.from, a.max)
      }
      case 'detach': {
        c.attached.delete(this.params('detach', p).procId)
        return { ok: true }
      }
      case 'write': {
        const a = this.params('write', p)
        const proc = this.need(a.procId)
        if (a.data && proc.pty && !proc.exited && !proc.settling) proc.pty.write(a.data)
        return null
      }
      case 'resize': {
        const a = this.params('resize', p)
        const proc = this.need(a.procId)
        if (proc.pty && !proc.exited && !proc.settling) {
          try {
            proc.pty.resize(a.cols, a.rows)
          } catch {
            /* gone */
          }
        }
        proc.cols = a.cols
        proc.rows = a.rows
        return { ok: true }
      }
      case 'signal': {
        const a = this.params('signal', p)
        const proc = this.need(a.procId)
        if (a.release) {
          proc.releaseOnExit = true
          if (proc.exited) {
            this.forget(proc)
            return { ok: true }
          }
        }
        if (proc.exited || proc.settling) return { ok: true }
        this.sendSignal(proc, a.signal)
        // kill: SIGTERM (or SIGHUP), then SIGKILL after graceMs. SIGINT interrupts and is never escalated.
        if ((a.signal === 'SIGTERM' || a.signal === 'SIGHUP') && a.graceMs > 0 && !proc.killTimer) {
          proc.killTimer = setTimeout(() => {
            proc.killTimer = null
            if (!proc.exited && !proc.settling) this.sendSignal(proc, 'SIGKILL')
          }, a.graceMs)
          proc.killTimer.unref?.()
        }
        return { ok: true }
      }
      case 'release': {
        const proc = this.need(this.params('release', p).procId)
        if (!proc.exited) throw new ReqError('conflict', 'that process is still running')
        this.forget(proc)
        return { ok: true }
      }
      case 'mark': {
        const a = this.params('mark', p)
        const proc = this.need(a.procId)
        const next = Math.max(proc.mark, Math.min(a.offset, proc.out.end))
        // the log length belongs to exactly this mark: kept only when the mark is the one principiad sent
        if (next !== proc.mark || next === a.offset) proc.markLog = next === a.offset ? (a.log ?? null) : null
        proc.mark = next
        return null
      }
      case 'meta': {
        const a = this.params('meta', p)
        this.need(a.procId).meta = a.meta
        return { ok: true }
      }
      case 'retire':
        this.params('retire', p)
        return this.retire()
      case 'shutdown': {
        const a = this.params('shutdown', p)
        if (!a.kill && this.liveCount() > 0) throw new ReqError('conflict', `${this.liveCount()} processes are still running`, { live: this.liveCount() })
        setTimeout(() => void this.close({ kill: a.kill, why: `asked by ${c.name || 'a client'}` }), 10)
        return { ok: true }
      }
    }
  }

  status(): P.DaemonStatus {
    let clients = 0
    for (const c of this.clients) if (c.role === 'server') clients++
    return {
      version: this.o.version,
      proto: P.DAEMON_PROTO,
      minor: P.DAEMON_PROTO_MINOR,
      pid: this.pid,
      startedAt: this.startedAt,
      clients,
      retiring: this.retiring,
      procs: [...this.procs.values()].map((x) => ({ procId: x.procId, pid: x.pid, live: !x.exited, startedAt: x.startedAt })),
    }
  }

  /**
   * Handover: this daemon steps aside for a fresh one. Its socket file moves to `daemon-v2-retired-<pid>.sock` (the
   * listening socket stays bound, so connected clients keep talking to it, and a restarted principiad finds it there
   * through the sessions file); it starts nothing new and exits once every process has ended and been released. The
   * main socket path is free for the new daemon at once.
   */
  private retire(): { ok: true; procs: number } {
    if (!this.retiring) {
      const moved = path.join(path.dirname(this.socketPath), retiredSocketName(P.DAEMON_PROTO, this.pid))
      try {
        fs.renameSync(this.socketPath, moved)
        this.socketPath = moved
      } catch (e) {
        throw new ReqError('internal', `could not move the socket aside: ${String(e)}`)
      }
      this.retiring = true
      this.o.log?.info('daemon: retiring', { socket: this.socketPath, procs: this.procs.size })
      this.changed()
    }
    return { ok: true, procs: this.procs.size }
  }

  // ---------- processes ----------

  private info(p: Proc): P.ProcInfo {
    return {
      procId: p.procId,
      pid: p.pid,
      startedAt: p.startedAt,
      meta: p.meta,
      scope: p.scope,
      cols: p.cols,
      rows: p.rows,
      exited: p.exited,
      out: { start: p.out.start, end: p.out.end },
      mark: p.mark,
      markLog: p.markLog,
    }
  }

  private spawn(c: Client, spec: P.SpawnSpec): P.ProcInfo {
    // details.retiring: nothing was spawned, so the caller may spawn the same procId on the new daemon
    if (this.retiring) throw new ReqError('unavailable', 'this daemon is handing over to a newer one: spawn on the new daemon', { retiring: true })
    const cur = this.procs.get(spec.procId)
    if (cur && !cur.exited) throw new ReqError('conflict', `process ${spec.procId} is already running`)
    if (cur) this.forget(cur)
    let file = spec.file
    let args = spec.args
    let env = spec.env
    let scope: string | null = null
    if (spec.memoryMaxMb !== null && this.cap.available) {
      scope = scopeUnitName(spec.procId, randomBytes(3).toString('hex'))
      ;({ file, args } = this.cap.wrap(scope, spec.memoryMaxMb, spec.file, spec.args))
      // systemd-run --user finds the user manager through these; the agent's own env usually lacks them
      env = { ...this.systemdEnv(), ...spec.env }
    } else if (spec.memoryMaxMb !== null) {
      this.o.log?.warn('daemon: memory cap asked for but not available, running uncapped', { procId: spec.procId, why: this.cap.reason })
    }
    let pty: PtyLike
    try {
      pty = this.o.spawnPty(file, args, { name: 'xterm-256color', cols: spec.cols, rows: spec.rows, cwd: spec.cwd, env })
    } catch (e) {
      throw new ReqError('internal', `could not start ${spec.file}: ${e instanceof Error ? e.message : String(e)}`)
    }
    const proc: Proc = {
      procId: spec.procId,
      pid: pty.pid,
      ident: this.ident(pty.pid),
      cols: spec.cols,
      rows: spec.rows,
      meta: spec.meta,
      startedAt: new Date(this.now()).toISOString(),
      out: new Ring(this.o.ringCap ?? P.RING_CAP),
      mark: 0,
      markLog: null,
      exited: null,
      settling: false,
      pty,
      scope,
      releaseOnExit: false,
      killTimer: null,
    }
    pty.onData((d) => this.output(proc, d))
    pty.onExit(({ exitCode, signal }) => void this.onExit(proc, exitCode, signal ? signal : null))
    this.procs.set(proc.procId, proc)
    c.attached.add(proc.procId)
    this.o.log?.info('daemon: started', { procId: proc.procId, pid: proc.pid, scope })
    this.changed()
    return this.info(proc)
  }

  private systemdEnv(): Record<string, string> {
    if (this.o.systemdEnv) return this.o.systemdEnv
    const out: Record<string, string> = {}
    for (const k of ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
      const v = process.env[k]
      if (v) out[k] = v
    }
    return out
  }

  private forget(proc: Proc): void {
    if (proc.killTimer) clearTimeout(proc.killTimer)
    this.procs.delete(proc.procId)
    for (const cl of this.clients) cl.attached.delete(proc.procId)
    this.changed()
  }

  private output(proc: Proc, d: string): void {
    if (!d) return
    const start = proc.out.end
    proc.out.append(d)
    for (const c of this.clients) if (c.attached.has(proc.procId)) this.send(c, { t: 'ev', e: 'data', proc: proc.procId, start, d })
  }

  private async onExit(proc: Proc, code: number | null, signal: number | null): Promise<void> {
    if (proc.exited || proc.settling) return
    proc.settling = true
    if (proc.killTimer) clearTimeout(proc.killTimer)
    proc.killTimer = null
    proc.pty = null
    let oom = false
    if (proc.scope) {
      try {
        oom = (await this.cap.settle(proc.scope)).oom
      } catch (e) {
        this.o.log?.warn('daemon: could not read the scope result', { procId: proc.procId, e: String(e) })
      }
    }
    proc.settling = false
    proc.exited = { code, signal, oom, at: new Date(this.now()).toISOString() }
    this.o.log?.info('daemon: exited', { procId: proc.procId, code, signal, oom })
    for (const c of this.clients) if (c.attached.has(proc.procId)) this.send(c, { t: 'ev', e: 'exit', proc: proc.procId, exit: proc.exited })
    if (proc.releaseOnExit) this.forget(proc)
    else this.changed()
  }

  private sendSignal(proc: Proc, sig: NodeJS.Signals): void {
    if (proc.exited) return
    const kg = this.o.killGroup ?? defaultKillGroup
    if (proc.pid > 1 && kg(proc.pid, sig)) return
    try {
      proc.pty?.kill(sig)
    } catch {
      /* gone */
    }
  }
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
