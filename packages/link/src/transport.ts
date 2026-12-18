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
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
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
  call(req: CmdRequest): Promise<CmdResponse>
  openStream(h: StreamHandlers): StreamConn
  close(): void
}

/** Tries each transport in order; the first one that answers stays current until it fails. */
export class FailoverTransport implements Transport {
  private readonly factories: Array<() => Transport>
  private current: Transport | null = null
  private index = 0
  constructor(factories: Array<() => Transport>) {
    if (factories.length === 0) throw new Error('no transports')
    this.factories = factories
  }
  get kind(): 'relay' | 'direct' {
    return this.active().kind
  }
  private active(): Transport {
    if (!this.current) this.current = this.factories[this.index]!()
    return this.current
  }
  private advance(): void {
    this.current?.close()
    this.current = null
    this.index = (this.index + 1) % this.factories.length
  }
  async call(req: CmdRequest): Promise<CmdResponse> {
    let lastError: unknown
    for (let tried = 0; tried < this.factories.length; tried++) {
      try {
        return await this.active().call(req)
      } catch (e) {
        if (!(e instanceof TransportError)) throw e
        lastError = e
        this.advance()
      }
    }
    throw lastError
  }
  openStream(h: StreamHandlers): StreamConn {
    // a stream that dies moves the next attempt (the caller reconnects) to the other transport
    return this.active().openStream({
      ...h,
      onClose: (reason) => {
        this.advance()
        h.onClose(reason)
      },
    })
  }
  close(): void {
    this.current?.close()
    this.current = null
  }
}

export function messageText(data: unknown): string {
  if (typeof data === 'string') return data
  throw new TransportError('binary frames are not part of the protocol')
}
