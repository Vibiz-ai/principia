/**
 * The web client's only door to principiad: `POST /v1/cmd` and the `/v1/stream` WebSocket, typed by
 * @principia/protocol. Screens depend on the `PrincipiaClient` interface, so tests swap in a mock.
 */
import {
  API_PATHS,
  CmdResponse,
  HEADERS,
  PROTOCOL_VERSION,
  PrincipiaError,
  StreamServerMsg,
  getCommand,
  type Approval,
  type ArgsIn,
  type CommandName,
  type PrincipiaEvent,
  type ResultOf,
  type StreamClientMsg,
} from '@principia/protocol'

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
  /** the server no longer has the events we missed: refetch lists */
  onResync(fn: () => void): () => void
  onState(fn: (s: ConnectionState) => void): () => void
  state(): ConnectionState
  /** this browser's stream connection id (the terminal writer identity), null until the server's hello */
  connId(): string | null
  attachTerminal(agentId: string, handlers: TerminalHandlers): TerminalHandle
  close(): void
}

export interface PrincipiaClient {
  cmd<N extends CommandName>(name: N, args: ArgsIn<N>, opts?: CmdOptions): Promise<CmdOutcome<N>>
  stream: StreamClient
}

/** A fresh idempotency key (matches the protocol's IdempotencyKey). */
export function newIdempotencyKey(): string {
  return `web:${globalThis.crypto.randomUUID()}`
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

export function createHttpClient(opts: HttpClientOptions): PrincipiaClient {
  const baseUrl = opts.baseUrl ?? ''
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis)
  const stream = createStream({ baseUrl, token: opts.token, WebSocket: opts.live === false ? undefined : (opts.WebSocket ?? globalThis.WebSocket) })

  async function cmd<N extends CommandName>(name: N, args: ArgsIn<N>, o: CmdOptions = {}): Promise<CmdOutcome<N>> {
    const spec = getCommand(name)
    if (!spec) throw new PrincipiaError('unknown_command', `no command ${name}`)
    if (spec.mutates && !o.idempotencyKey) throw new PrincipiaError('bad_request', `${name} changes state and needs an idempotency key`)
    const headers: Record<string, string> = { 'content-type': 'application/json', [HEADERS.protocol]: PROTOCOL_VERSION }
    if (opts.token) headers[HEADERS.authorization] = `Bearer ${opts.token}`
    let res: Response
    try {
      res = await doFetch(`${baseUrl}${API_PATHS.cmd}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cmd: name, args, ...(o.idempotencyKey ? { idempotencyKey: o.idempotencyKey } : {}) }),
      })
    } catch (e) {
      throw new PrincipiaError('unavailable', `principiad is not reachable (${e instanceof Error ? e.message : String(e)})`)
    }
    let body: unknown
    try {
      body = await res.json()
    } catch {
      throw new PrincipiaError(res.status >= 500 ? 'unavailable' : 'internal', `bad answer from principiad (HTTP ${res.status})`)
    }
    const parsed = CmdResponse.safeParse(body)
    if (!parsed.success) throw new PrincipiaError('internal', `principiad answered something this client does not understand (HTTP ${res.status})`)
    const r = parsed.data
    if (r.status === 'error') throw PrincipiaError.from(r.error)
    if (r.status === 'pending_approval') return { status: 'pending_approval', approval: r.approval }
    const result = spec.result.safeParse(r.result)
    if (!result.success) throw new PrincipiaError('internal', `${name}: the answer does not match the protocol`)
    return { status: 'ok', result: result.data as ResultOf<N> }
  }

  return { cmd, stream }
}

interface StreamOptions {
  baseUrl: string
  token: string | null
  WebSocket: typeof WebSocket | undefined
}

/** One WebSocket for events and terminals; reconnects with backoff and replays from the last seq / ring offset. */
export function createStream(opts: StreamOptions): StreamClient {
  const eventFns = new Set<(e: PrincipiaEvent) => void>()
  const resyncFns = new Set<() => void>()
  const stateFns = new Set<(s: ConnectionState) => void>()
  /** agentId -> handlers and the ring offset seen so far */
  const terms = new Map<string, { handlers: Set<TerminalHandlers>; next: number | undefined }>()
  let ws: WebSocket | null = null
  let state: ConnectionState = 'closed'
  let connId: string | null = null
  let lastSeq: number | undefined
  let closed = false
  let retry = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  const setState = (s: ConnectionState) => {
    state = s
    for (const fn of stateFns) fn(s)
  }
  const send = (m: StreamClientMsg) => {
    if (ws && ws.readyState === 1 && connId) ws.send(JSON.stringify(m))
  }

  function url(): string {
    if (opts.baseUrl) return opts.baseUrl.replace(/^http/, 'ws') + API_PATHS.stream
    const loc = globalThis.location
    return `${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}${API_PATHS.stream}`
  }

  function connect() {
    if (closed || !opts.WebSocket) return
    setState('connecting')
    const sock = new opts.WebSocket(url())
    ws = sock
    sock.onopen = () => {
      sock.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, ...(opts.token ? { token: opts.token } : {}) } satisfies StreamClientMsg))
    }
    sock.onmessage = (ev) => {
      let raw: unknown
      try {
        raw = JSON.parse(String(ev.data))
      } catch {
        return
      }
      const p = StreamServerMsg.safeParse(raw)
      if (!p.success) return
      const m = p.data
      switch (m.t) {
        case 'hello':
          connId = m.connId
          retry = 0
          setState('open')
          send({ t: 'sub', topics: ['*'], ...(lastSeq !== undefined ? { since: lastSeq } : {}) })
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
    sock.onclose = () => {
      if (ws !== sock) return
      ws = null
      connId = null
      setState('closed')
      if (closed) return
      const delay = Math.min(30_000, 500 * 2 ** retry) * (0.5 + Math.random() / 2)
      retry++
      timer = setTimeout(connect, delay)
    }
  }

  connect()

  return {
    onEvent(fn) {
      eventFns.add(fn)
      return () => void eventFns.delete(fn)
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
      ws?.close()
      ws = null
      setState('closed')
    },
  }
}
