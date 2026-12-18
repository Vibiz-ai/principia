/**
 * principiad's connection to a session daemon (ported from v1 src/main/host/daemonClient.ts). One socket, JSON lines:
 * requests with ids, casts (write, mark) without, and the daemon's events routed to the process they are about.
 * `discoverDaemons` finds every live daemon (the current one and any retiring one) from their sessions files, so a
 * restarted principiad takes its agents back; `attachStream` replays a process's output from an offset and goes on
 * live with every offset delivered exactly once.
 */
import net from 'node:net'
import path from 'node:path'
import type { z } from 'zod'
import { daemon as P, PrincipiaError, type ErrorCode, ERROR_CODES } from '@principia/protocol'
import { daemonAlive, procIdent, readSessionsFiles } from './sessions.ts'

export type MethodParams<M extends P.DaemonMethod> = z.input<(typeof P.DAEMON_METHODS)[M]['params']>
export type MethodResult<M extends P.DaemonMethod> = z.output<(typeof P.DAEMON_METHODS)[M]['result']>

export interface ConnectOptions {
  /** who is connecting (logged by the daemon), e.g. `principiad 2.0.0` */
  client: string
  role?: 'server' | 'probe'
  timeoutMs?: number
  /** the protocol major this client speaks (tests: a mismatched client) */
  proto?: number
}

/** `$PRINCIPIA_RUN_DIR` or /run/principia (the systemd RuntimeDirectory). */
export function defaultRunDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PRINCIPIA_RUN_DIR || '/run/principia'
}

export function daemonSocketPath(runDir: string, proto: number = P.DAEMON_PROTO): string {
  return path.join(runDir, P.daemonSocketName(proto))
}

export interface FoundDaemon {
  pid: number
  socket: string
  version: string
  retiring: boolean
  startedAt: string
}

/** Every daemon of this protocol major that still runs, the one taking new spawns (not retiring) first. */
export function discoverDaemons(runDir: string, proto: number = P.DAEMON_PROTO): FoundDaemon[] {
  return readSessionsFiles(runDir)
    .map((x) => x.body)
    .filter((b) => b.proto === proto && daemonAlive(b, procIdent))
    .map((b) => ({ pid: b.pid, socket: b.socket, version: b.version, retiring: b.retiring, startedAt: b.startedAt }))
    .sort((a, b) => Number(a.retiring) - Number(b.retiring))
}

function connectError(kind: 'absent' | 'refused' | 'timeout' | 'protocol', message: string): PrincipiaError {
  return new PrincipiaError(kind === 'protocol' ? 'version_mismatch' : 'unavailable', message, { details: { kind } })
}

type EventHandler = (e: P.DaemonEvent) => void

export class DaemonClient {
  private nextId = 0
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout; m: P.DaemonMethod }>()
  private handlers = new Map<string, EventHandler>()
  private anyHandlers = new Set<EventHandler>()
  private closeCbs: ((expected: boolean) => void)[] = []
  private ended = false
  private expectedClose = false
  private readonly sock: net.Socket
  readonly hello: P.DaemonHello
  readonly socketPath: string

  private constructor(sock: net.Socket, hello: P.DaemonHello, socketPath: string) {
    this.sock = sock
    this.hello = hello
    this.socketPath = socketPath
  }

  /** Connects and says hello; rejects (`unavailable` / `version_mismatch`) when nothing answers, it refuses, or speaks another major. */
  static connect(socketPath: string, o: ConnectOptions): Promise<DaemonClient> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(socketPath)
      let client: DaemonClient | null = null
      let settled = false
      const fail = (e: PrincipiaError): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        sock.destroy()
        reject(e)
      }
      const timer = setTimeout(() => fail(connectError('timeout', 'the session daemon did not answer')), o.timeoutMs ?? 3000)
      sock.setEncoding('utf8')
      const reader = new P.LineReader(
        (m) => {
          if (!client) {
            const msg = m as { t?: string; reason?: string }
            if (msg.t === 'refuse') return fail(connectError('refused', `the session daemon refused: ${msg.reason ?? ''}`))
            const hello = P.DaemonHello.safeParse(m)
            if (!hello.success) return fail(connectError('protocol', 'the session daemon did not say hello'))
            if (hello.data.proto !== (o.proto ?? P.DAEMON_PROTO)) return fail(connectError('protocol', `the session daemon speaks protocol ${hello.data.proto}`))
            settled = true
            clearTimeout(timer)
            client = new DaemonClient(sock, hello.data, socketPath)
            client.wire()
            resolve(client)
            return
          }
          client.onMessage(m)
        },
        () => sock.destroy(),
      )
      sock.on('data', (d) => reader.push(typeof d === 'string' ? d : String(d)))
      sock.once('error', (e: NodeJS.ErrnoException) => fail(connectError(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'absent' : 'refused', e.message)))
      sock.once('close', () => {
        if (!client) fail(connectError('absent', 'the session daemon closed the connection'))
      })
      sock.once('connect', () => sock.write(P.encodeLine({ t: 'hello', proto: o.proto ?? P.DAEMON_PROTO, minor: P.DAEMON_PROTO_MINOR, client: o.client, role: o.role ?? 'server' })))
    })
  }

  private wire(): void {
    this.sock.on('error', () => undefined)
    this.sock.on('close', () => {
      this.ended = true
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new PrincipiaError('unavailable', `the session daemon went away during ${p.m}`))
      }
      this.pending.clear()
      for (const cb of this.closeCbs.splice(0)) {
        try {
          cb(this.expectedClose)
        } catch {
          /* never block the others */
        }
      }
    })
  }

  private onMessage(raw: unknown): void {
    const r = P.DaemonServerMsg.safeParse(raw)
    if (!r.success) return
    const m = r.data
    if (m.t === 'res') {
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      clearTimeout(p.timer)
      if (m.ok) {
        const parsed = P.DAEMON_METHODS[p.m].result.safeParse(m.r)
        if (parsed.success) p.resolve(parsed.data)
        else p.reject(new PrincipiaError('internal', `the session daemon answered ${p.m} with something unexpected`, { details: parsed.error.issues }))
      } else {
        const code: ErrorCode = Object.hasOwn(ERROR_CODES, m.e.code) ? m.e.code : 'internal'
        p.reject(new PrincipiaError(code, m.e.message, m.e.details === undefined ? {} : { details: m.e.details }))
      }
      return
    }
    if (m.t === 'ev') {
      this.handlers.get(m.proc)?.(m)
      for (const h of this.anyHandlers) h(m)
    }
  }

  /** Every event of every process this connection is subscribed to (principiad's own routing); returns an unsubscribe. */
  onAnyEvent(h: EventHandler): () => void {
    this.anyHandlers.add(h)
    return () => this.anyHandlers.delete(h)
  }

  get closed(): boolean {
    return this.ended
  }

  request<M extends P.DaemonMethod>(m: M, p: MethodParams<M>, timeoutMs = 10_000): Promise<MethodResult<M>> {
    if (this.ended) return Promise.reject(new PrincipiaError('unavailable', 'the session daemon is not connected'))
    const id = ++this.nextId
    return new Promise<MethodResult<M>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new PrincipiaError('timeout', `the session daemon did not answer ${m}`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, m })
      this.sock.write(P.encodeLine({ t: 'req', id, m, p }))
    })
  }

  /** No reply; order is kept with the requests on the same socket. */
  private cast(m: 'write' | 'mark', p: Record<string, unknown>): boolean {
    if (this.ended) return false
    try {
      return this.sock.write(P.encodeLine({ t: 'cast', m, p }))
    } catch {
      return false
    }
  }

  write(procId: string, data: string): boolean {
    return this.cast('write', { procId, data })
  }

  /** principiad saved the output up to `offset`; its log is `log` bytes long there */
  mark(procId: string, offset: number, log?: number): boolean {
    return this.cast('mark', log === undefined ? { procId, offset } : { procId, offset, log })
  }

  /** One handler per process (the last one set wins); spawn and attach subscribe the connection. */
  on(procId: string, h: EventHandler): void {
    this.handlers.set(procId, h)
  }
  off(procId: string): void {
    this.handlers.delete(procId)
  }
  onClose(cb: (expected: boolean) => void): void {
    if (this.ended) cb(this.expectedClose)
    else this.closeCbs.push(cb)
  }

  /**
   * Attaches and replays from `from` in chunks (`read` for the rest of the ring), then goes on live: `onData` sees
   * every offset once and in order. A `start` above the last end means the ring had already dropped that output.
   * `onExit` is called once, also when the process had already ended. Returns the info at attach time.
   */
  async attachStream(procId: string, from: number, h: { onData(start: number, data: string): void; onExit?(exit: P.ExitInfo): void }): Promise<P.ProcInfo> {
    let pos = -1
    let paging = true
    let exitedSeen = false
    const queue: P.DaemonEvent[] = []
    const deliver = (start: number, d: string): void => {
      if (pos >= 0 && start + d.length <= pos) return
      if (pos >= 0 && start < pos) {
        d = d.slice(pos - start)
        start = pos
      }
      if (!d) return
      h.onData(start, d)
      pos = start + d.length
    }
    const handle = (e: P.DaemonEvent): void => {
      if (e.e === 'data') deliver(e.start, e.d)
      else if (!exitedSeen) {
        exitedSeen = true
        h.onExit?.(e.exit)
      }
    }
    this.on(procId, (e) => (paging ? queue.push(e) : handle(e)))
    try {
      const a = await this.request('attach', { procId, from })
      pos = a.out.start
      deliver(a.out.start, a.out.data)
      pos = a.out.start + a.out.data.length
      while (pos < a.info.out.end) {
        const c = await this.request('read', { procId, from: pos })
        if (!c.data) break
        deliver(c.start, c.data)
      }
      paging = false
      for (const e of queue.splice(0)) handle(e)
      if (a.info.exited && !exitedSeen) {
        exitedSeen = true
        h.onExit?.(a.info.exited)
      }
      return a.info
    } catch (e) {
      this.off(procId)
      throw e
    }
  }

  /** principiad goes away on purpose: the daemon keeps everything. */
  close(): void {
    this.expectedClose = true
    this.sock.end()
    setTimeout(() => this.sock.destroy(), 500).unref?.()
  }
}
