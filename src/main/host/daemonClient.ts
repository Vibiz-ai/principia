/**
 * CLI-FIRST.md §13.3: the app's connection to a session daemon (src/daemon). One socket, JSON lines: requests with ids,
 * casts (write, mark) without, and the daemon's events routed to the process they are about. No Electron imports.
 */
import net from 'node:net'
import { HiveError } from '../../shared/errors'
import { DAEMON_PROTO, DAEMON_PROTO_MINOR, LineReader, encode, type DaemonEvent, type DaemonHello, type DaemonMsg } from '../../daemon/protocol'

export interface ConnectOptions {
  app: string
  role?: 'app' | 'probe'
  timeoutMs?: number
  /** the protocol major this client speaks (tests: a mismatched app) */
  proto?: number
}

/** Why a connection could not be made: nothing there, or something that refused us. */
export class DaemonConnectError extends Error {
  constructor(
    readonly kind: 'absent' | 'refused' | 'timeout' | 'protocol',
    message: string
  ) {
    super(message)
  }
}

type EventHandler = (e: DaemonEvent) => void

export class DaemonClient {
  private nextId = 0
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>()
  private handlers = new Map<string, EventHandler>()
  private closeCbs: ((expected: boolean) => void)[] = []
  private ended = false
  private expectedClose = false

  private constructor(
    private sock: net.Socket,
    readonly hello: DaemonHello,
    readonly socketPath: string
  ) {}

  /** Connects and says hello; rejects with DaemonConnectError when nothing answers, it refuses, or speaks another major. */
  static connect(socketPath: string, o: ConnectOptions): Promise<DaemonClient> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(socketPath)
      let client: DaemonClient | null = null
      let settled = false
      const fail = (e: DaemonConnectError): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        sock.destroy()
        reject(e)
      }
      const timer = setTimeout(() => fail(new DaemonConnectError('timeout', 'the session daemon did not answer')), o.timeoutMs ?? 3000)
      sock.setEncoding('utf8')
      const reader = new LineReader(
        (m) => {
          const msg = m as DaemonMsg
          if (!client) {
            if (msg.t === 'refuse') return fail(new DaemonConnectError('refused', msg.reason))
            if (msg.t !== 'hello') return fail(new DaemonConnectError('protocol', 'the session daemon did not say hello'))
            if (msg.proto !== (o.proto ?? DAEMON_PROTO)) return fail(new DaemonConnectError('protocol', `the session daemon speaks protocol ${msg.proto}`))
            settled = true
            clearTimeout(timer)
            client = new DaemonClient(sock, msg, socketPath)
            client.wire()
            resolve(client)
            return
          }
          client.onMessage(msg)
        },
        () => sock.destroy()
      )
      sock.on('data', (d) => reader.push(typeof d === 'string' ? d : String(d)))
      sock.once('error', (e: NodeJS.ErrnoException) => fail(new DaemonConnectError(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'absent' : 'refused', e.message)))
      sock.once('close', () => {
        if (!client) fail(new DaemonConnectError('absent', 'the session daemon closed the connection'))
      })
      sock.once('connect', () => sock.write(encode({ t: 'hello', proto: o.proto ?? DAEMON_PROTO, minor: DAEMON_PROTO_MINOR, app: o.app, role: o.role ?? 'app' })))
    })
  }

  private wire(): void {
    this.sock.on('error', () => undefined)
    this.sock.on('close', () => {
      this.ended = true
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new HiveError('conflict', 'The session daemon went away'))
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

  private onMessage(m: DaemonMsg): void {
    if (m.t === 'res') {
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      clearTimeout(p.timer)
      if (m.ok) p.resolve(m.r)
      else {
        const e = new HiveError(m.e.code === 'not_found' ? 'not_found' : m.e.code === 'conflict' || m.e.code === 'retiring' ? 'conflict' : 'internal', m.e.message)
        ;(e as HiveError & { daemonCode?: string }).daemonCode = m.e.code
        p.reject(e)
      }
      return
    }
    if (m.t === 'ev') this.handlers.get(m.proc)?.(m)
  }

  get closed(): boolean {
    return this.ended
  }

  request<T = unknown>(m: string, p: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> {
    if (this.ended) return Promise.reject(new HiveError('conflict', 'The session daemon is not connected'))
    const id = ++this.nextId
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new HiveError('internal', `The session daemon did not answer ${m}`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.sock.write(encode({ t: 'req', id, m, p }))
    })
  }

  /** No reply (write, mark): order is kept with the requests on the same socket. */
  cast(m: string, p: Record<string, unknown>): boolean {
    if (this.ended) return false
    try {
      return this.sock.write(encode({ t: 'cast', m, p }))
    } catch {
      return false
    }
  }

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

  /** The app goes away on purpose (quit): the daemon keeps everything. */
  close(): void {
    this.expectedClose = true
    this.sock.end()
    setTimeout(() => this.sock.destroy(), 500).unref?.()
  }
}
