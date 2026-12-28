/**
 * The web client through the relay, exactly like the phone: one WebSocket to the relay, an end-to-end encrypted
 * tunnel to principiad inside it (@principia/link: X25519 handshake, ChaCha20-Poly1305 frames). The relay sees
 * routing ids and ciphertext only. This is how a browser with no Tailscale reaches a private principiad; the relay
 * serves this app at `/`, so there relayUrl = location.origin.
 */
import { PrincipiaError } from '@principia/protocol'
import { fromB64u } from '@principia/link/b64u'
import { guestBoxSecret } from '@principia/link/crypto'
import { TunnelTransport } from '@principia/link/tunnel'
import type { WsFactory, WsLike } from '@principia/link/transport'
import { createClient, type PrincipiaClient, type StreamClient } from './client.ts'
import type { GuestLink, GuestRelayLink } from './guest.ts'

/** The subset of Web Storage we use (tests pass a Map-backed one). */
export type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/**
 * What this browser keeps about a relay pairing. SECURITY: this lives in localStorage, which is NOT like the
 * phone's Keychain: any script running on this origin (an XSS) or anyone with access to this browser profile can
 * read `boxSecret` and talk to principiad as this device (owner scope) until it is revoked. The relay page's strict
 * CSP (script-src 'self') is what keeps foreign scripts out. The Ed25519 signing secret is never stored: the web
 * client cannot sign presence proofs, so risky approvals still need Face ID on the phone.
 */
export interface RelaySession {
  v: 1
  /** where this browser dials the tunnel (the relay origin that served the app) */
  relayUrl: string
  serverId: string
  serverName: string
  serverSignPublicKey: string
  serverBoxPublicKey: string
  deviceId: string
  deviceName: string
  pairedAt: string
  /** this browser's X25519 secret (base64url): its static tunnel key and relay ticket */
  boxSecret: string
}

const SESSION_KEY = 'principia.relay'

const defaultStore = (): KeyValueStore | undefined => {
  // the Mac app keeps the pairing in the Keychain (safeStorage), not in localStorage
  const app = (globalThis as { principiaDesktop?: { store: KeyValueStore } }).principiaDesktop
  if (app) return app.store
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

export function loadRelaySession(storage: KeyValueStore | undefined = defaultStore()): RelaySession | null {
  const raw = storage?.getItem(SESSION_KEY)
  if (!raw) return null
  try {
    const s = JSON.parse(raw) as Partial<RelaySession>
    const strings = ['relayUrl', 'serverId', 'serverBoxPublicKey', 'deviceId', 'boxSecret'] as const
    if (s.v !== 1 || strings.some((k) => typeof s[k] !== 'string' || !s[k])) return null
    if (fromB64u(s.boxSecret!).length !== 32 || fromB64u(s.serverBoxPublicKey!).length !== 32) return null
    return s as RelaySession
  } catch {
    return null
  }
}

export function saveRelaySession(s: RelaySession, storage: KeyValueStore | undefined = defaultStore()): void {
  storage?.setItem(SESSION_KEY, JSON.stringify(s))
}

export function clearRelaySession(storage: KeyValueStore | undefined = defaultStore()): void {
  storage?.removeItem(SESSION_KEY)
}

/** Who served this page: the relay (no principiad on this origin) or principiad itself. */
export type AppHost = 'relay' | 'principiad'

/**
 * Asks this origin's /v1/health: the relay answers `{ok, v}`, principiad `{ok, protocol}`. Anything else (the
 * `vite dev` proxy with principiad down, a network error) counts as principiad, which is how the app always worked.
 */
export async function detectHost(o: { fetch?: typeof fetch; origin?: string } = {}): Promise<AppHost> {
  const f = o.fetch ?? globalThis.fetch.bind(globalThis)
  try {
    const res = await f(`${o.origin ?? ''}/v1/health`, { headers: { accept: 'application/json' } })
    const body = (await res.json()) as Record<string, unknown>
    return body && body.ok === true && typeof body.v === 'number' && !('protocol' in body) ? 'relay' : 'principiad'
  } catch {
    return 'principiad'
  }
}

/** The browser's WebSocket in the shape the tunnel wants. */
export function browserWs(WS: typeof WebSocket = globalThis.WebSocket): WsFactory {
  return (url) => new WS(url) as unknown as WsLike
}

export interface RelayClientOptions {
  WebSocket?: typeof WebSocket
  /** false: no event stream */
  live?: boolean
  callTimeoutMs?: number
}

/** The paired browser's client: every command and the event stream inside the encrypted tunnel. */
export function createRelayClient(s: RelaySession, o: RelayClientOptions = {}): PrincipiaClient {
  const transport = new TunnelTransport({
    relayUrl: s.relayUrl,
    serverId: s.serverId,
    deviceId: s.deviceId,
    boxSecret: fromB64u(s.boxSecret),
    serverBoxPublic: fromB64u(s.serverBoxPublicKey),
    ws: browserWs(o.WebSocket),
    ...(o.callTimeoutMs ? { callTimeoutMs: o.callTimeoutMs } : {}),
  })
  return createClient({ transport, live: o.live !== false, via: { kind: 'relay', relayUrl: s.relayUrl } })
}

const closedStream: StreamClient = {
  onEvent: () => () => {},
  onLive: () => () => {},
  onResync: () => () => {},
  onState: () => () => {},
  state: () => 'closed',
  connId: () => null,
  attachTerminal: () => ({ input: () => {}, resize: () => {}, detach: () => {} }),
  close: () => {},
}

/**
 * The client to hand the Connect screen before a relay-served browser is paired: it runs nothing, it only tells
 * `pairBrowser` to pair through this relay.
 */
export function createUnpairedRelayClient(relayUrl: string): PrincipiaClient {
  return {
    via: { kind: 'relay', relayUrl },
    stream: closedStream,
    cmd: async () => {
      throw new PrincipiaError('unauthorized', 'this browser is not paired yet', { hint: 'paste a pairing link from `principia device pair`' })
    },
  }
}

/** the relay or principiad turned the guest's tunnel away: its share is gone (revoked or expired), not the network */
const GUEST_REFUSED = /no valid relay ticket|no longer allowed|^unknown device$|^(revoked|unauthorized)$/

/**
 * A guest link's client through the relay (protocol GUEST_KEY_SALT): the tunnel key comes from the link's token, so
 * nothing is stored and the relay sees only the routing id and a ticket. principiad runs it as that share's guest.
 * A tunnel the relay or principiad refuses reads as `revoked`, as the direct path answers for a dead link.
 */
export function createGuestRelayClient(link: GuestLink & { relay: GuestRelayLink }, relayUrl: string, o: RelayClientOptions = {}): PrincipiaClient {
  const { serverId, guestId, serverBoxPublicKey } = link.relay
  const transport = new TunnelTransport({
    relayUrl,
    serverId,
    deviceId: guestId,
    boxSecret: guestBoxSecret({ serverId, guestId, token: link.token }),
    serverBoxPublic: fromB64u(serverBoxPublicKey),
    ws: browserWs(o.WebSocket),
    ...(o.callTimeoutMs ? { callTimeoutMs: o.callTimeoutMs } : {}),
  })
  const inner = createClient({ transport, live: o.live !== false, via: { kind: 'relay', relayUrl } })
  return {
    ...inner,
    cmd: async (name, args, opts) => {
      try {
        return await inner.cmd(name, args, opts)
      } catch (e) {
        const m = e instanceof PrincipiaError && e.code === 'unavailable' ? /\((.*)\)$/.exec(e.message) : null
        if (m && GUEST_REFUSED.test(m[1]!)) throw new PrincipiaError('revoked', 'this link was revoked or has expired')
        throw e
      }
    },
  }
}
