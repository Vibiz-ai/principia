/**
 * The relay (packages/relay), a small Node service (on Google Cloud Run). It does three things and sees routing ids
 * only, never content:
 *
 *  1. Tunnel   phone <-> server. The server dials OUT (no inbound ports) and keeps one WebSocket open; phones connect
 *              to the relay and are spliced to it by serverId. Frames are end-to-end encrypted between the device and
 *              the server; inside them runs the same API as principiad's HTTP/WS (TunnelInner).
 *  2. Push     stores push tokens per (serverId, deviceId) and sends content-free pushes when the server asks.
 *  3. Mailbox  store-and-forward for peer envelopes between servers (signed, encrypted, 7-day retention).
 *
 * Fallback when the relay is down: the phone talks to principiad directly over Tailscale (tailnetUrl in the QR).
 *
 * CRYPTO (all keys 32 bytes, base64url):
 *  - identity: each server has Ed25519 (sign) + X25519 (box) keys; each paired device has its own pair too.
 *  - tunnel handshake (Noise-KK-like, both static keys known from pairing):
 *      client -> {t:'hs1', e: ephC}            server -> {t:'hs2', e: ephS}
 *      ikm = X25519(ephC, ephS) || X25519(ephC, staticS) || X25519(staticC, ephS)
 *      salt = SHA-256(utf8("principia-tunnel-v1") || utf8(deviceId) || utf8(serverId) || raw32(ephC) || raw32(ephS))
 *        (the three strings as UTF-8 text with no separators; the ephemeral keys as their raw 32 bytes, not base64url)
 *      HKDF-SHA256(ikm, salt, info="c2s"|"s2c", 32) -> two ChaCha20-Poly1305 (IETF) keys
 *      nonce = 4 zero bytes || uint64 big-endian counter, per direction, starting at 0; a repeated/out-of-order
 *      counter closes the tunnel.
 *  - mailbox envelopes: ciphertext = ChaCha20-Poly1305 under HKDF-SHA256(X25519(ephemeral, recipientBox),
 *    salt = empty (zero-length), info = "peer-v1", 32 bytes),
 *    random 12-byte nonce; the whole envelope minus `sig` is signed (Ed25519) by the sender over canonicalJson().
 */
import { z } from 'zod'
import { B64u, DeviceId, PublicKey32, Signature64, Timestamp } from './ids.ts'
import { CmdRequest, CmdResponse, StreamClientMsg, StreamServerMsg } from './api.ts'

export const RELAY_PROTOCOL = 1
export const RELAY_PATHS = {
  /** WS: the server's outbound connection */
  server: '/v1/tunnel/server',
  /** WS: a phone's connection, ?serverId=…&deviceId=…; first message {t:'auth', ticket} */
  phone: '/v1/tunnel/phone',
  pushRegister: '/v1/push/register',
  pushUnregister: '/v1/push/unregister',
  pushSend: '/v1/push/send',
  /** PUT one envelope; GET pending (?after=); POST /ack */
  mailbox: '/v1/mailbox/:recipient',
  mailboxAck: '/v1/mailbox/:recipient/ack',
  /** GET: the size of the server's own VM; POST /resize: change it */
  vm: '/v1/vm',
  vmResize: '/v1/vm/resize',
  /** POST: collect the answer of an app sign-in (connectors.ts) */
  oauthClaim: '/v1/oauth/claim',
} as const

export const MAILBOX_RETENTION_DAYS = 7
export const MAILBOX_MAX_ENVELOPE_BYTES = 256 * 1024
/** per sender -> recipient pair */
export const MAILBOX_RATE_PER_HOUR = 120
export const TUNNEL_MAX_FRAME_BYTES = 1024 * 1024

/**
 * Relay auth: every server HTTP request and the server's tunnel hello are signed by the server's Ed25519 key over
 * `principia-relay-v1\n<method>\n<target>\n<at>\n<sha256 hex of body>`; `at` must be within 60s of the relay's clock.
 * <target> is the request target as sent: the URL pathname plus `?query` when there is one (no scheme, host or
 * fragment), so query parameters are signed too. Headers: X-Principia-Key (public key), X-Principia-At, X-Principia-Sig.
 * A serverId is not registered anywhere: it IS the hash of its sign key (`serverIdOfKey`, base64url(sha256(key))
 * cut to 22 chars), so whoever signs with that key owns that id and nobody can claim another server's id.
 *
 * Phones prove a RELAY TICKET before the relay gives them a slot on a server (their sign key is behind Face ID, so
 * they do not sign to the relay). The ticket is a static secret both ends derive from the pairing keys:
 *   ticket = base64url(HKDF-SHA256(ikm = X25519(deviceBox, serverBox), salt = utf8(RELAY_TICKET_SALT),
 *                                  info = utf8(serverId + "\n" + deviceId), 32))
 * principiad sends the relay {t:'devices'} with sha256hex(utf8(ticket)) for every paired, unrevoked device (on
 * welcome and whenever a device changes); a phone's first message is {t:'auth', ticket}. A phone with no valid
 * ticket never reaches the server, and a revoked device's open conns are closed when the list changes. The tunnel
 * handshake still proves the device to principiad (the ticket only gates relay slots).
 * Peer invite codes have no relay directory yet: only link invites work.
 */
export const RELAY_TICKET_SALT = 'principia-relay-ticket-v1'
/** how long the relay waits for a phone's `auth` before closing it */
export const RELAY_PHONE_AUTH_MS = 5_000
/** HKDF info for a device's relay ticket */
export function relayTicketInfo(serverId: string, deviceId: string): string {
  return `${serverId}\n${deviceId}`
}

/**
 * Pairing through the relay (no Tailscale on the phone). device.pair.start reserves the device id and puts it in the
 * QR; until the pairing is used or expires principiad lists that id with the hash of a pairing ticket derived from
 * the QR's one-time secret:
 *   pairTicket = base64url(HKDF-SHA256(ikm = utf8(secret), salt = utf8(PAIR_TICKET_SALT), info = serverId\ndeviceId, 32))
 * The phone's hs1 then carries its new static box key (`s`); that tunnel can only run device.pair.complete for that
 * pairing, with that key. After pairing the phone reconnects with its normal relay ticket.
 */
export const PAIR_TICKET_SALT = 'principia-pair-ticket-v1'

/**
 * Guest links through the relay (a Watch / Work-here share on a server with no public address). share.create gives
 * the share a fresh routing id shaped like a device id (`guestId`) and a link whose secrets are all in the fragment,
 * which browsers never send (so the relay that serves the page never sees them):
 *   <relayUrl>/guest#t=<share token>&s=<serverId>&g=<guestId>&k=<server box public key>
 * The guest's static tunnel key is derived from the token, so the guest is a device whose key only the link holds:
 *   guestBoxSecret = HKDF-SHA256(ikm = utf8(token), salt = utf8(GUEST_KEY_SALT), info = serverId\nguestId, 32)
 * principiad keeps only its public half, lists the guest on the relay with the normal relay ticket of that key (the
 * relay sees a ticket hash, never the token), and runs that tunnel's commands and stream as the guest of that one
 * share. A revoked or expired share leaves the relay's list (its open conns close) and fails every call.
 */
export const GUEST_KEY_SALT = 'principia-guest-key-v1'
export const GUEST_LINK_PATH = '/guest'
export const RELAY_AUTH_HEADERS = { key: 'x-principia-key', at: 'x-principia-at', sig: 'x-principia-sig' } as const
export function relayAuthString(method: string, path: string, at: string, bodySha256Hex: string): string {
  return `principia-relay-v1\n${method.toUpperCase()}\n${path}\n${at}\n${bodySha256Hex}`
}

/** The request target relayAuthString signs: pathname plus `?query` when non-empty. */
export function relayAuthTarget(url: URL | string): string {
  const u = typeof url === 'string' ? new URL(url, 'http://relay.invalid') : url
  return u.pathname + u.search
}

/**
 * What the server's tunnel `hello` signature covers: relayAuthString('WS', RELAY_PATHS.server, at, <bodyHashHex>)
 * where bodyHashHex is the SHA-256 hex of the serverId's UTF-8 bytes (the caller computes the hash; protocol stays
 * free of crypto imports).
 */
export function helloSigningString(at: string, serverIdSha256Hex: string): string {
  return relayAuthString('WS', RELAY_PATHS.server, at, serverIdSha256Hex)
}

// ---- tunnel framing (between relay and each end; JSON text frames) ------------------------------------------------

/** Server -> relay (its own outbound socket). */
export const RelayServerMsg = z.discriminatedUnion('t', [
  z.object({ t: z.literal('hello'), v: z.literal(RELAY_PROTOCOL), serverId: z.string(), key: PublicKey32, at: Timestamp, sig: Signature64 }),
  /** to one phone connection */
  z.object({ t: z.literal('frame'), conn: z.string(), data: B64u }),
  z.object({ t: z.literal('close'), conn: z.string(), reason: z.string().optional() }),
  z.object({ t: z.literal('ping') }),
  /** the full list of phones allowed a slot (replaces the previous list): sha256 hex of each device's relay ticket */
  z.object({
    t: z.literal('devices'),
    tickets: z.array(z.object({ deviceId: DeviceId, hash: z.string().regex(/^[0-9a-f]{64}$/) })).max(1000),
  }),
])
export type RelayServerMsg = z.infer<typeof RelayServerMsg>

/** Relay -> server. */
export const RelayToServerMsg = z.discriminatedUnion('t', [
  /**
   * rev: the relay deployment that holds this socket (Cloud Run's revision). GET /v1/health answers the current one
   * as {ok, v, rev}; a server whose socket sits on an older rev than health reports redials, so a redeploy never
   * leaves it on a draining instance that new phones cannot reach.
   */
  z.object({ t: z.literal('welcome'), v: z.literal(RELAY_PROTOCOL), rev: z.string().max(200).optional() }),
  /** a phone connected; deviceId is what it claimed (the handshake proves it) */
  z.object({ t: z.literal('open'), conn: z.string(), deviceId: DeviceId }),
  z.object({ t: z.literal('frame'), conn: z.string(), data: B64u }),
  z.object({ t: z.literal('close'), conn: z.string(), reason: z.string().optional() }),
  z.object({ t: z.literal('pong') }),
])
export type RelayToServerMsg = z.infer<typeof RelayToServerMsg>

/**
 * Phone <-> relay: the phone's first message is `auth` (its relay ticket); then only opaque frames (the relay closes
 * the socket when the server is offline). The relay answers a good `auth` with `ready`.
 */
export const RelayPhoneMsg = z.discriminatedUnion('t', [
  z.object({ t: z.literal('auth'), ticket: B64u }),
  z.object({ t: z.literal('ready') }),
  z.object({ t: z.literal('frame'), data: B64u }),
  z.object({ t: z.literal('offline') }),
  z.object({ t: z.literal('ping') }),
  z.object({ t: z.literal('pong') }),
])
export type RelayPhoneMsg = z.infer<typeof RelayPhoneMsg>

/** The handshake, as the first plaintext frames (data = base64url of the JSON). */
export const TunnelHandshake = z.discriminatedUnion('t', [
  /** `s`: only when pairing through the relay, the phone's new static box key (see PAIR_TICKET_SALT) */
  z.object({ t: z.literal('hs1'), v: z.literal(1), deviceId: DeviceId, e: PublicKey32, s: PublicKey32.optional() }),
  z.object({ t: z.literal('hs2'), v: z.literal(1), e: PublicKey32 }),
])
export type TunnelHandshake = z.infer<typeof TunnelHandshake>

/** What runs inside the encrypted tunnel: principiad's API, multiplexed. */
export const TunnelInner = z.discriminatedUnion('t', [
  /** auth for this tunnel is the device's static key in the handshake; no bearer token inside */
  z.object({ t: z.literal('cmd'), id: z.number().int(), req: CmdRequest }),
  z.object({ t: z.literal('cmd.res'), id: z.number().int(), res: CmdResponse }),
  z.object({ t: z.literal('stream.c'), msg: StreamClientMsg }),
  z.object({ t: z.literal('stream.s'), msg: StreamServerMsg }),
])
export type TunnelInner = z.infer<typeof TunnelInner>

// ---- push ------------------------------------------------------------------------------------------------------

export const PushRegister = z.object({
  serverId: z.string(),
  deviceId: DeviceId,
  provider: z.enum(['apns', 'fcm', 'expo']),
  token: z.string().min(1).max(4096),
})
export type PushRegister = z.infer<typeof PushRegister>

/**
 * Content-free: the relay shows a fixed text ("Principia: something needs you") and the badge. The phone opens the
 * inbox, which is the truth. No titles, names or ids ever go to Apple/Google.
 */
export const PushSend = z.object({
  serverId: z.string(),
  deviceId: DeviceId,
  badge: z.number().int().min(0).max(9999).optional(),
  /** collapse key so a burst of items becomes one notification */
  collapse: z.string().max(64).optional(),
})
export type PushSend = z.infer<typeof PushSend>

export const PushUnregister = z.object({ serverId: z.string(), deviceId: DeviceId })
export type PushUnregister = z.infer<typeof PushUnregister>
export const PushRegisterResult = z.object({ ok: z.literal(true) })
export const PushUnregisterResult = z.object({ ok: z.literal(true), removed: z.boolean() })
/** sent: false with reason 'collapsed' (same collapse key within 60 s) or 'unregistered' (the provider dropped the token) */
export const PushSendResult = z.object({ ok: z.literal(true), sent: z.boolean(), reason: z.enum(['collapsed', 'unregistered']).optional() })

// ---- peer mailbox --------------------------------------------------------------------------------------------------

/** A signed, encrypted message between two servers' identities. Recipient = its sign public key. */
export const PeerEnvelope = z.object({
  v: z.literal(1),
  /** unique per envelope (dedupe on the receiving side) */
  id: z.string().min(16).max(64),
  from: PublicKey32,
  to: PublicKey32,
  at: Timestamp,
  /** sender's ephemeral X25519 key for this envelope */
  eph: PublicKey32,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  /** encrypted PeerPayload JSON (entities.ts) */
  ct: B64u,
  /** Ed25519 by `from` over canonicalJson(envelope without sig) */
  sig: Signature64,
})
export type PeerEnvelope = z.infer<typeof PeerEnvelope>

export const MailboxPutResult = z.object({ ok: z.literal(true), storedUntil: Timestamp })
export const MailboxGetResult = z.object({ envelopes: z.array(z.object({ seq: z.number().int(), envelope: PeerEnvelope })), next: z.number().int().nullable() })
export const MailboxAck = z.object({ seqs: z.array(z.number().int()).min(1).max(1000) })
export const MailboxAckResult = z.object({ ok: z.literal(true), acked: z.number().int().min(0) })

/** JSON with keys sorted recursively and no whitespace: the bytes that get signed. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}

/** The bytes a sender signs for an envelope. */
export function envelopeSigningString(env: Omit<PeerEnvelope, 'sig'> | PeerEnvelope): string {
  const { sig: _sig, ...rest } = env as PeerEnvelope
  return canonicalJson(rest)
}

/** The bytes a device signs (Face ID gated key) to prove presence for one approval decision. */
export function presenceSigningString(approvalId: string, decision: 'approve' | 'deny', at: string): string {
  return `principia-presence-v1\n${approvalId}\n${decision}\n${at}`
}
