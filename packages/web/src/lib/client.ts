/**
 * The web client's only door to principiad, typed by @principia/protocol. Screens depend on the `PrincipiaClient`
 * interface, so tests swap in a mock. Underneath, a Transport (@principia/link) carries the commands and the stream:
 *  - direct  `POST /v1/cmd` + the `/v1/stream` WebSocket with the device token (principiad serves this app, same origin)
 *  - relay   the end-to-end encrypted tunnel through the relay, exactly like the phone (see relay.ts)
 */
import { reporter } from '@principia/link/reporter'
import {
  API_PATHS,
  CmdResponse,
  HEADERS,
  LIVE_TOPIC,
  PROTOCOL_VERSION,
  PrincipiaError,
  StreamServerMsg,
  getCommand,
  type Approval,
  type ArgsIn,
  type CmdRequest,
  type CommandName,
  type LiveMessage,
  type PrincipiaEvent,
  type ResultOf,
  type StreamClientMsg,
} from '@principia/protocol'
import { TransportError, type StreamConn, type StreamHandlers, type Transport } from '@principia/link/transport'

export type CmdOutcome<N extends CommandName> =
  | { status: 'ok'; result: ResultOf<N> }
  | { status: 'pending_approval'; approval: Approval }

export interface CmdOptions {
  /** required for mutating commands: one key per user intent, reused on every retry of that intent */
  idempotencyKey?: string
}

export interface TerminalHandlers {
  onData(start: number, data: string): void
  onExit(code: number | null, signal: number | null): void
  /** the PTY's size (on attach and when the writer resizes it) */
  onSize?(cols: number, rows: number): void
}

export interface TerminalHandle {
  input(data: string): void
  resize(cols: number, rows: number): void
  detach(): void
}

export type ConnectionState = 'connecting' | 'open' | 'closed'

export interface StreamClient {
  onEvent(fn: (e: PrincipiaEvent) => void): () => void
  /** replies as agents write them (whole so far) */
  onLive(fn: (l: LiveMessage) => void): () => void
  /** the server no longer has the events we missed: refetch lists */
  onResync(fn: () => void): () => void
  onState(fn: (s: ConnectionState) => void): () => void
  state(): ConnectionState
  /** this browser's stream connection id (the terminal writer identity), null until the server's hello */
  connId(): string | null
  attachTerminal(agentId: string, handlers: TerminalHandlers): TerminalHandle
  close(): void
}

/** How a client reaches principiad. `relay`: through the relay at relayUrl (pairing goes through it too). */
export type ClientVia = { kind: 'direct' } | { kind: 'relay'; relayUrl: string }

export interface PrincipiaClient {
  cmd<N extends CommandName>(name: N, args: ArgsIn<N>, opts?: CmdOptions): Promise<CmdOutcome<N>>
  stream: StreamClient
  /** absent (test doubles, older code): direct */
  readonly via?: ClientVia
}

/** A fresh idempotency key (matches the protocol's IdempotencyKey). */
export function newIdempotencyKey(): string {
  return `web:${globalThis.crypto.randomUUID()}`
}

// ---- direct transport (same origin or a base URL) --------------------------------------------------------------

export interface HttpTransportOptions {
  /** '' = same origin (principiad serves this app) */
  baseUrl?: string
  token: string | null
  fetch?: typeof fetch
  WebSocket?: typeof WebSocket
}

function streamWsUrl(baseUrl: string): string {
  if (baseUrl) return baseUrl.replace(/\/+$/, '').replace(/^http/, 'ws') + API_PATHS.stream
  const loc = globalThis.location
  return `${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}${API_PATHS.stream}`
}

/** principiad over plain HTTP + WebSocket with the bearer device token. */
export class HttpTransport implements Transport {
  readonly kind = 'direct' as const
  private readonly o: HttpTransportOptions
  private readonly baseUrl: string
  private readonly doFetch: typeof fetch
  private readonly sockets = new Set<StreamConn>()

  constructor(o: HttpTransportOptions) {
    this.o = o
    this.baseUrl = o.baseUrl ?? ''
    this.doFetch = o.fetch ?? globalThis.fetch.bind(globalThis)
  }

  async call(req: CmdRequest): Promise<CmdResponse> {
    const headers: Record<string, string> = { 'content-type': 'application/json', [HEADERS.protocol]: PROTOCOL_VERSION }
    if (this.o.token) headers[HEADERS.authorization] = `Bearer ${this.o.token}`
    let res: Response
    try {
      res = await this.doFetch(`${this.baseUrl}${API_PATHS.cmd}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cmd: req.cmd, args: req.args, ...(req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {}), ...(req.wait ? { wait: req.wait } : {}) }),
      })
    } catch (e) {
      throw new TransportError(`principiad is not reachable (${e instanceof Error ? e.message : String(e)})`)
    }
    let body: unknown
    try {
      body = await res.json()
    } catch {
      throw new PrincipiaError(res.status >= 500 ? 'unavailable' : 'internal', `bad answer from principiad (HTTP ${res.status})`)
    }
    const parsed = CmdResponse.safeParse(body)
    if (!parsed.success) throw new PrincipiaError('internal', `principiad answered something this client does not understand (HTTP ${res.status})`)
    return parsed.data
  }

  openStream(h: StreamHandlers): StreamConn {
    const WS = this.o.WebSocket ?? globalThis.WebSocket
    const sock = new WS(streamWsUrl(this.baseUrl))
    let closed = false
    const conn: StreamConn = {
      send: (m) => {
        if (sock.readyState === 1) sock.send(JSON.stringify(m))
      },
      close: () => {
        if (closed) return
        closed = true
        this.sockets.delete(conn)
        sock.close()
      },
    }
    this.sockets.add(conn)
    sock.onopen = () => {
      sock.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, ...(this.o.token ? { token: this.o.token } : {}) } satisfies StreamClientMsg))
      h.onOpen()
    }
    sock.onmessage = (ev) => {
      let raw: unknown
      try {
        raw = JSON.parse(String(ev.data))
      } catch {
        return
      }
      const p = StreamServerMsg.safeParse(raw)
      if (p.success) h.onMessage(p.data)
    }
    sock.onclose = (ev?: CloseEvent) => {
      this.sockets.delete(conn)
      if (closed) return
      closed = true
      h.onClose(ev?.reason || 'closed')
    }
    return conn
  }

  close(): void {
    for (const s of [...this.sockets]) s.close()
  }
}

// ---- the client over any transport ------------------------------------------------------------------------------

export interface ClientOptions {
  transport: Transport
  /** false: no stream (before pairing) */
  live?: boolean
  /** default direct; a relay client says its relay */
  via?: ClientVia
}

/** The PrincipiaClient over a transport: validates args and results; transport failures become `unavailable`. */
export function createClient(opts: ClientOptions): PrincipiaClient {
  const { transport } = opts
  const stream = createTransportStream(transport, opts.live !== false)

  async function cmd<N extends CommandName>(name: N, args: ArgsIn<N>, o: CmdOptions = {}): Promise<CmdOutcome<N>> {
    const spec = getCommand(name)
    if (!spec) throw new PrincipiaError('unknown_command', `no command ${name}`)
    if (spec.mutates && !o.idempotencyKey) throw new PrincipiaError('bad_request', `${name} changes state and needs an idempotency key`)
    let r: CmdResponse
    try {
      r = await transport.call({ cmd: name, args, wait: 0, ...(o.idempotencyKey ? { idempotencyKey: o.idempotencyKey } : {}) })
    } catch (e) {
      if (e instanceof TransportError) {
        throw new PrincipiaError('unavailable', transport.kind === 'relay' ? `Can't reach your VM right now (${e.message})` : e.message)
      }
      throw e
    }
    if (r.status === 'error') throw PrincipiaError.from(r.error)
    if (r.status === 'pending_approval') return { status: 'pending_approval', approval: r.approval }
    const result = spec.result.safeParse(r.result)
    if (!result.success) throw new PrincipiaError('internal', `${name}: the answer does not match the protocol`)
    return { status: 'ok', result: result.data as ResultOf<N> }
  }

  const close = stream.close
  stream.close = () => {
    close()
    transport.close()
  }
  return { cmd: (name, args, o) => reporter.watch(name, () => cmd(name, args, o)), stream, via: opts.via ?? { kind: 'direct' } }
}

export interface HttpClientOptions {
  /** '' = same origin (principiad serves this app) */
  baseUrl?: string
  token: string | null
  fetch?: typeof fetch
  WebSocket?: typeof WebSocket
  /** false: no /v1/stream connection (before pairing) */
  live?: boolean
}

/** principiad straight over HTTP (it serves this app, or `baseUrl`). */
export function createHttpClient(opts: HttpClientOptions): PrincipiaClient {
  const transport = new HttpTransport({
    token: opts.token,
    ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.WebSocket ? { WebSocket: opts.WebSocket } : {}),
  })
  return createClient({ transport, live: opts.live !== false, via: { kind: 'direct' } })
}

// ---- the stream -------------------------------------------------------------------------------------------------

interface StreamOptions {
  baseUrl: string
  token: string | null
  WebSocket: typeof WebSocket | undefined
}

/** The live stream straight over /v1/stream (kept for callers that only want the stream). */
export function createStream(opts: StreamOptions): StreamClient {
  const transport = new HttpTransport({ baseUrl: opts.baseUrl, token: opts.token, ...(opts.WebSocket ? { WebSocket: opts.WebSocket } : {}) })
  return createTransportStream(transport, opts.WebSocket !== undefined)
}

/**
 * One stream (events and terminals) over a transport; reconnects with backoff and replays from the last seq / ring
 * offset. Over the relay the stream rides inside the tunnel (stream.c / stream.s frames).
 */
export function createTransportStream(transport: Transport, live: boolean): StreamClient {
  const eventFns = new Set<(e: PrincipiaEvent) => void>()
  const liveFns = new Set<(l: LiveMessage) => void>()
  const resyncFns = new Set<() => void>()
  const stateFns = new Set<(s: ConnectionState) => void>()
  /** agentId -> handlers and the ring offset seen so far */
  const terms = new Map<string, { handlers: Set<TerminalHandlers>; next: number | undefined }>()
  let conn: StreamConn | null = null
  let state: ConnectionState = 'closed'
  let connId: string | null = null
  let lastSeq: number | undefined
  let closed = false
  let retry = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let pong: ReturnType<typeof setTimeout> | null = null
  let pongBy = 0

  const alive = () => {
    if (pong) clearTimeout(pong)
    pong = null
  }
  const setState = (s: ConnectionState) => {
    state = s
    for (const fn of stateFns) fn(s)
  }
  const send = (m: StreamClientMsg) => {
    if (conn && connId) conn.send(m)
  }

  function onMessage(m: StreamServerMsg) {
    switch (m.t) {
      case 'hello':
        connId = m.connId
        retry = 0
        setState('open')
        send({ t: 'sub', topics: ['*', LIVE_TOPIC], ...(lastSeq !== undefined ? { since: lastSeq } : {}) })
        if (lastSeq === undefined) lastSeq = m.seq
        for (const [agentId, t] of terms) send({ t: 'term.attach', agentId, ...(t.next !== undefined ? { from: t.next } : {}) })
        break
      case 'event':
        if (lastSeq !== undefined && m.event.seq <= lastSeq) break
        lastSeq = m.event.seq
        for (const fn of eventFns) fn(m.event)
        break
      case 'resync':
        lastSeq = m.seq
        for (const fn of resyncFns) fn()
        break
      case 'agent.live':
        for (const fn of liveFns) fn(m.live)
        break
      case 'term.data': {
        const t = terms.get(m.agentId)
        if (!t) break
        // skip what we already showed (a reattach may overlap)
        let { start, data } = m
        if (t.next !== undefined && start < t.next) {
          data = data.slice(t.next - start)
          start = t.next
        }
        if (!data) break
        t.next = start + data.length
        for (const h of t.handlers) h.onData(start, data)
        break
      }
      case 'term.exit': {
        const t = terms.get(m.agentId)
        if (t) for (const h of t.handlers) h.onExit(m.code, m.signal)
        break
      }
      case 'term.size': {
        const t = terms.get(m.agentId)
        if (t) for (const h of t.handlers) h.onSize?.(m.cols, m.rows)
        break
      }
      default:
        break
    }
  }

  function connect() {
    if (closed || !live) return
    setState('connecting')
    let mine: StreamConn | null = null
    let dead = false
    const c = transport.openStream({
      onOpen: () => {},
      onMessage: (m) => {
        alive()
        if (!dead && conn === mine) onMessage(m)
      },
      onClose: () => {
        if (dead) return
        dead = true
        alive()
        if (conn !== mine && mine !== null) return
        conn = null
        connId = null
        setState('closed')
        if (closed) return
        const delay = Math.min(30_000, 500 * 2 ** retry) * (0.5 + Math.random() / 2)
        retry++
        timer = setTimeout(() => {
          timer = null
          connect()
        }, delay)
      },
    })
    mine = c
    // a transport may fail synchronously-ish (onClose before we got here): only keep a live conn
    if (!dead) conn = c
  }

  /**
   * A laptop or phone that slept can hold a socket that is gone without a close: the chat would just stop updating.
   * Ask for a pong; none in time means a new connection. While waiting to retry, retry now.
   */
  function check(pongMs = 8_000) {
    if (closed || !live) return
    if (state === 'closed' && timer) {
      clearTimeout(timer)
      timer = null
      retry = 0
      connect()
      return
    }
    if (state !== 'open') return
    const by = Date.now() + pongMs
    if (pong && pongBy <= by) return
    alive()
    pongBy = by
    send({ t: 'ping', id: Date.now() })
    pong = setTimeout(() => {
      pong = null
      if (closed || state !== 'open') return
      const c = conn
      conn = null
      connId = null
      c?.close()
      transport.close()
      setState('closed')
      connect()
    }, pongMs)
  }
  // patient: the answer may wait behind an upload
  const heartbeat = live ? setInterval(() => state === 'open' && check(30_000), 20_000) : undefined
  const onVisible = () => globalThis.document?.visibilityState === 'visible' && check()
  globalThis.document?.addEventListener('visibilitychange', onVisible)
  const onOnline = () => check()
  globalThis.window?.addEventListener?.('online', onOnline)

  connect()

  return {
    onEvent(fn) {
      eventFns.add(fn)
      return () => void eventFns.delete(fn)
    },
    onLive(fn) {
      liveFns.add(fn)
      return () => void liveFns.delete(fn)
    },
    onResync(fn) {
      resyncFns.add(fn)
      return () => void resyncFns.delete(fn)
    },
    onState(fn) {
      stateFns.add(fn)
      return () => void stateFns.delete(fn)
    },
    state: () => state,
    connId: () => connId,
    attachTerminal(agentId, handlers) {
      let t = terms.get(agentId)
      if (!t) {
        t = { handlers: new Set(), next: undefined }
        terms.set(agentId, t)
        send({ t: 'term.attach', agentId })
      }
      t.handlers.add(handlers)
      const entry = t
      return {
        input: (data) => send({ t: 'term.input', agentId, data }),
        resize: (cols, rows) => send({ t: 'term.resize', agentId, cols, rows }),
        detach: () => {
          entry.handlers.delete(handlers)
          if (entry.handlers.size === 0) {
            terms.delete(agentId)
            send({ t: 'term.detach', agentId })
          }
        },
      }
    },
    close() {
      closed = true
      if (timer) clearTimeout(timer)
      alive()
      clearInterval(heartbeat)
      globalThis.document?.removeEventListener('visibilitychange', onVisible)
      globalThis.window?.removeEventListener?.('online', onOnline)
      const c = conn
      conn = null
      connId = null
      c?.close()
      setState('closed')
    },
  }
}
