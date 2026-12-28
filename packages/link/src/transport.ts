/**
 * How the app reaches principiad. Two transports speak the same API (protocol api.ts):
 *  - direct  HTTP POST /v1/cmd + WS /v1/stream over Tailscale (the QR's tailnetUrl), with the device token
 *  - relay   the E2E-encrypted tunnel through the relay (protocol relay.ts), authenticated by the device's box key
 * The relay is tried first; direct is the fallback (FailoverTransport).
 */
import type { CmdRequest, CmdResponse, StreamClientMsg, StreamServerMsg } from '@principia/protocol'

/** The minimal WebSocket surface both React Native and Node/browsers provide. */
export interface WsLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code?: number; reason?: string }) => void) | null
  onerror: ((ev: unknown) => void) | null
}
export type WsFactory = (url: string) => WsLike

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>

/** The connection is gone or never came up (as opposed to the server answering with an error). */
export class TransportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TransportError'
  }
}

export interface StreamConn {
  send(msg: StreamClientMsg): void
  close(): void
}

export interface StreamHandlers {
  onOpen(): void
  onMessage(msg: StreamServerMsg): void
  onClose(reason: string): void
}

export interface Transport {
  readonly kind: 'relay' | 'direct'
  /** commands on their way now, when it counts them: a pong may wait behind an upload */
  readonly inflight?: number
  call(req: CmdRequest): Promise<CmdResponse>
  openStream(h: StreamHandlers): StreamConn
  close(): void
}

/**
 * Tries each transport in order; the first one that answers stays current until it fails. Calls run side by side and
 * fail together: only the first failure of a transport moves on, or five calls would flip it back and forth and each
 * close the connection the others just opened.
 */
export class FailoverTransport implements Transport {
  private readonly factories: Array<() => Transport>
  private current: Transport | null = null
  private index = 0
  private calls = 0
  /** the open stream and the transport it runs on */
  private stream: { on: Transport; lost: (reason: string) => void } | null = null
  constructor(factories: Array<() => Transport>) {
    if (factories.length === 0) throw new Error('no transports')
    this.factories = factories
  }
  get kind(): 'relay' | 'direct' {
    return this.active().kind
  }
  get inflight(): number {
    return this.calls
  }
  private active(): Transport {
    if (!this.current) this.current = this.factories[this.index]!()
    return this.current
  }
  /** `from` failed: the next transport takes over, unless another call already moved on. */
  private advance(from: Transport, reason: string): void {
    if (this.current !== from) return
    this.current = null
    this.index = (this.index + 1) % this.factories.length
    const s = this.stream?.on === from ? this.stream : null
    from.close()
    // closing it ourselves is silent, and a stream that is not told would wait for news forever
    s?.lost(reason)
  }
  async call(req: CmdRequest): Promise<CmdResponse> {
    this.calls++
    try {
      return await this.tryAll(req)
    } finally {
      this.calls--
    }
  }
  private async tryAll(req: CmdRequest): Promise<CmdResponse> {
    let lastError: unknown
    for (let tried = 0; tried < this.factories.length; tried++) {
      const t = this.active()
      try {
        return await t.call(req)
      } catch (e) {
        if (!(e instanceof TransportError)) throw e
        lastError = e
        this.advance(t, e.message)
      }
    }
    throw lastError
  }
  openStream(h: StreamHandlers): StreamConn {
    const t = this.active()
    let over = false
    const lost = (reason: string) => {
      if (over) return
      over = true
      if (this.stream === mine) this.stream = null
      // a stream that dies moves the next attempt (the caller reconnects) to the other transport
      this.advance(t, reason)
      h.onClose(reason)
    }
    const mine = { on: t, lost }
    this.stream = mine
    const conn = t.openStream({ onOpen: () => !over && h.onOpen(), onMessage: (m) => !over && h.onMessage(m), onClose: lost })
    return {
      send: (m) => conn.send(m),
      close: () => {
        over = true
        if (this.stream === mine) this.stream = null
        conn.close()
      },
    }
  }
  /** Drops the connection; the next call or stream starts again from the first transport. */
  close(): void {
    const t = this.current
    this.current = null
    this.index = 0
    this.stream = null
    t?.close()
  }
}

export function messageText(data: unknown): string {
  if (typeof data === 'string') return data
  throw new TransportError('binary frames are not part of the protocol')
}
