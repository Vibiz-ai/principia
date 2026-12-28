/** principiad straight over Tailscale: POST /v1/cmd and WS /v1/stream with the device token. */
import { API_PATHS, CmdResponse, HEADERS, PROTOCOL_VERSION, StreamServerMsg, type CmdRequest } from '@principia/protocol'
import { messageText, TransportError, type FetchLike, type StreamConn, type StreamHandlers, type Transport, type WsFactory } from './transport.ts'

export interface DirectOptions {
  baseUrl: string
  /** null only while pairing (device.pair.complete is public) */
  token: string | null
  fetch: FetchLike
  ws: WsFactory
  timeoutMs?: number
  /** how long the VM has to show it is there at all; with Tailscale off, nothing else would say so for a minute */
  reachMs?: number
}

export function streamUrl(baseUrl: string): string {
  const u = baseUrl.replace(/\/+$/, '')
  return u.replace(/^http(s?):/, 'ws$1:') + API_PATHS.stream
}

export class DirectTransport implements Transport {
  readonly kind = 'direct' as const
  private readonly o: DirectOptions
  private readonly sockets = new Set<{ close(): void }>()
  private reached = false
  constructor(o: DirectOptions) {
    this.o = o
  }

  /** A quick look before the first command: a long one may take its time, a dead route may not. */
  private async reach(): Promise<void> {
    if (this.reached || !this.o.reachMs) return
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), this.o.reachMs)
    try {
      await this.o.fetch(this.o.baseUrl.replace(/\/+$/, '') + API_PATHS.health, { method: 'GET', headers: {}, signal: ctl.signal })
      this.reached = true
    } catch (e) {
      throw new TransportError(`cannot reach the VM: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      clearTimeout(timer)
    }
  }

  async call(req: CmdRequest): Promise<CmdResponse> {
    await this.reach()
    const headers: Record<string, string> = { 'content-type': 'application/json', [HEADERS.protocol]: PROTOCOL_VERSION }
    if (this.o.token) headers[HEADERS.authorization] = `Bearer ${this.o.token}`
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), this.o.timeoutMs ?? 30_000 + req.wait * 1000)
    let status: number
    let text: string
    try {
      const res = await this.o.fetch(this.o.baseUrl.replace(/\/+$/, '') + API_PATHS.cmd, {
        method: 'POST',
        headers,
        body: JSON.stringify(req),
        signal: ctl.signal,
      })
      status = res.status
      text = await res.text()
    } catch (e) {
      throw new TransportError(`cannot reach the VM: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      clearTimeout(timer)
    }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      // a proxy or a dead server answered, not principiad
      throw new TransportError(`unexpected answer (HTTP ${status})`)
    }
    const parsed = CmdResponse.safeParse(body)
    if (!parsed.success) throw new TransportError(`unexpected answer (HTTP ${status})`)
    return parsed.data
  }

  openStream(h: StreamHandlers): StreamConn {
    const ws = this.o.ws(streamUrl(this.o.baseUrl))
    let closed = false
    const timer = this.o.reachMs ? setTimeout(() => lost('the VM did not answer'), this.o.reachMs) : undefined
    const lost = (reason: string) => {
      clearTimeout(timer)
      this.sockets.delete(conn)
      if (closed) return
      closed = true
      try {
        ws.close()
      } catch {}
      h.onClose(reason)
    }
    const conn = {
      send: (msg: Parameters<StreamConn['send']>[0]) => ws.send(JSON.stringify(msg)),
      close: () => {
        if (closed) return
        closed = true
        clearTimeout(timer)
        this.sockets.delete(conn)
        ws.close()
      },
    }
    this.sockets.add(conn)
    ws.onopen = () => {
      if (closed) return ws.close()
      clearTimeout(timer)
      ws.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, ...(this.o.token ? { token: this.o.token } : {}) }))
      h.onOpen()
    }
    ws.onmessage = (ev) => {
      let msg: StreamServerMsg
      try {
        msg = StreamServerMsg.parse(JSON.parse(messageText(ev.data)))
      } catch {
        return // an unknown message from a newer server: ignore it
      }
      h.onMessage(msg)
    }
    ws.onclose = (ev) => lost(ev.reason || 'closed')
    ws.onerror = () => {}
    return conn
  }

  close(): void {
    for (const s of [...this.sockets]) s.close()
  }
}
