import { getCommand, PairingQr, PrincipiaError, type Device } from '@principia/protocol'
import { fromB64u, toB64u } from '@principia/link/b64u'
import { generateDeviceKeys } from '@principia/link/crypto'
import { TransportError } from '@principia/link/transport'
import { TunnelTransport } from '@principia/link/tunnel'
import { newIdempotencyKey, type PrincipiaClient } from './client.ts'
import { browserWs, saveRelaySession, type KeyValueStore, type RelaySession } from './relay.ts'

const TOKEN_KEY = 'principia.token'

export function loadToken(storage: Storage | undefined = globalThis.localStorage): string | null {
  return storage?.getItem(TOKEN_KEY) ?? null
}
export function saveToken(token: string, storage: Storage | undefined = globalThis.localStorage): void {
  storage?.setItem(TOKEN_KEY, token)
}
export function clearToken(storage: Storage | undefined = globalThis.localStorage): void {
  storage?.removeItem(TOKEN_KEY)
}

function b64uDecode(s: string): string {
  const b = s.replace(/-/g, '+').replace(/_/g, '/')
  return new TextDecoder().decode(Uint8Array.from(atob(b + '='.repeat((4 - (b.length % 4)) % 4)), (c) => c.charCodeAt(0)))
}

function b64uEncode(bytes: ArrayBuffer): string {
  let s = ''
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Reads a `principia://pair?d=<base64url JSON>` pairing link (what the QR encodes). */
export function parsePairingUri(uri: string): PairingQr {
  let d: string | null = null
  try {
    d = new URL(uri.trim()).searchParams.get('d')
  } catch {
    d = null
  }
  if (!d) throw new PrincipiaError('bad_request', 'not a pairing link', { hint: 'run `principia device pair.start` on the server and paste its link' })
  let json: unknown
  try {
    json = JSON.parse(b64uDecode(d))
  } catch {
    throw new PrincipiaError('bad_request', 'the pairing link is damaged')
  }
  const qr = PairingQr.safeParse(json)
  if (!qr.success) throw new PrincipiaError('bad_request', 'the pairing link is not one this client understands')
  if (Date.parse(qr.data.expiresAt) < Date.now()) throw new PrincipiaError('conflict', 'the pairing link expired', { hint: 'start pairing again' })
  return qr.data
}

/**
 * Pairs this browser as a `web` device. A client that reaches principiad through the relay (`client.via.kind ===
 * 'relay'`, the relay serves this app) pairs through the relay: see pairBrowserViaRelay, which also stores the
 * relay session; the returned token then only says "paired". Otherwise the browser pairs straight over HTTP: it
 * makes its own Ed25519 and X25519 key pairs (WebCrypto) and sends the public halves; the private halves are not
 * extractable and are not kept, because the web client never signs: risky approvals need Face ID on the phone. The
 * device token is kept in localStorage.
 */
export async function pairBrowser(client: PrincipiaClient, uri: string, name: string): Promise<{ device: Device; token: string }> {
  if (client.via?.kind === 'relay') {
    const { device, token } = await pairBrowserViaRelay(uri, name, { relayUrl: client.via.relayUrl })
    return { device, token }
  }
  const qr = parsePairingUri(uri)
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new PrincipiaError('bad_request', 'this browser has no WebCrypto (open the page over https or localhost)')
  let sign: CryptoKeyPair
  let box: CryptoKeyPair
  try {
    sign = (await subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair
    box = (await subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair
  } catch {
    throw new PrincipiaError('bad_request', 'this browser cannot make Ed25519/X25519 keys', { hint: 'use a current Chrome, Safari or Firefox' })
  }
  const r = await client.cmd(
    'device.pair.complete',
    {
      pairingId: qr.pairingId,
      secret: qr.secret,
      name,
      platform: 'web',
      signPublicKey: b64uEncode(await subtle.exportKey('raw', sign.publicKey)),
      boxPublicKey: b64uEncode(await subtle.exportKey('raw', box.publicKey)),
    },
    { idempotencyKey: newIdempotencyKey() },
  )
  if (r.status !== 'ok') throw new PrincipiaError('conflict', 'pairing is waiting for an approval')
  return r.result
}

export interface RelayPairOptions {
  /** the relay to dial; default: the pairing link's relayUrl (the relay-served app passes location.origin) */
  relayUrl?: string
  /** where the session goes (default localStorage) */
  storage?: KeyValueStore
  WebSocket?: typeof WebSocket
  timeoutMs?: number
}

/**
 * Pairs this browser through the relay, exactly like the phone does without Tailscale: the link's one-time secret
 * gives the pairing ticket, the tunnel handshake carries this browser's new X25519 key, and device.pair.complete runs
 * inside the encrypted tunnel (platform `web`). Keys come from @noble (pure JS). The session (with the X25519 secret,
 * see RelaySession: localStorage, not Keychain-protected) is saved; the Ed25519 secret is wiped and never stored, so
 * this browser can never make a presence proof: risky approvals stay on the phone.
 */
export async function pairBrowserViaRelay(uri: string, name: string, o: RelayPairOptions = {}): Promise<{ device: Device; token: string; session: RelaySession }> {
  const qr = parsePairingUri(uri)
  if (!qr.deviceId || !qr.relayUrl) {
    throw new PrincipiaError('bad_request', 'this pairing link cannot pair through the relay', {
      hint: 'the server needs PRINCIPIA_RELAY_URL; then run `principia device pair` again',
    })
  }
  const relayUrl = (o.relayUrl || qr.relayUrl).replace(/\/+$/, '')
  const keys = generateDeviceKeys()
  const args = {
    pairingId: qr.pairingId,
    secret: qr.secret,
    name: name.slice(0, 80) || 'Browser',
    platform: 'web' as const,
    signPublicKey: toB64u(keys.sign.publicKey),
    boxPublicKey: toB64u(keys.box.publicKey),
  }
  // the browser never signs anything: drop the signing secret right away
  keys.sign.secret.fill(0)
  const tunnel = new TunnelTransport({
    relayUrl,
    serverId: qr.serverId,
    deviceId: qr.deviceId,
    boxSecret: keys.box.secret,
    serverBoxPublic: fromB64uStrict(qr.serverBoxPublicKey),
    ws: browserWs(o.WebSocket),
    pairing: { secret: qr.secret, boxPublic: keys.box.publicKey },
    ...(o.timeoutMs ? { handshakeTimeoutMs: o.timeoutMs, callTimeoutMs: o.timeoutMs } : {}),
  })
  let res
  try {
    res = await tunnel.call({ cmd: 'device.pair.complete', args, idempotencyKey: newIdempotencyKey(), wait: 0 })
  } catch (e) {
    if (e instanceof TransportError) {
      throw new PrincipiaError('unavailable', `could not reach the server through the relay (${e.message})`, {
        hint: 'check that principiad is running and says "relay tunnel up", and that the link is fresh',
      })
    }
    throw e
  } finally {
    tunnel.close()
  }
  if (res.status === 'error') throw PrincipiaError.from(res.error)
  if (res.status === 'pending_approval') throw new PrincipiaError('conflict', 'pairing is waiting for an approval')
  const parsed = getCommand('device.pair.complete')!.result.safeParse(res.result)
  if (!parsed.success) throw new PrincipiaError('internal', 'device.pair.complete: the answer does not match the protocol')
  const { device, token } = parsed.data as { device: Device; token: string }
  if (device.id !== qr.deviceId) throw new PrincipiaError('internal', 'the server paired a different device id than the link reserved')
  const session: RelaySession = {
    v: 1,
    relayUrl,
    serverId: qr.serverId,
    serverName: qr.serverName,
    serverSignPublicKey: qr.serverSignPublicKey,
    serverBoxPublicKey: qr.serverBoxPublicKey,
    deviceId: device.id,
    deviceName: device.name,
    pairedAt: device.pairedAt,
    boxSecret: toB64u(keys.box.secret),
  }
  saveRelaySession(session, o.storage)
  return { device, token, session }
}

function fromB64uStrict(s: string): Uint8Array {
  const b = fromB64u(s)
  if (b.length !== 32) throw new PrincipiaError('bad_request', 'the pairing link has a bad server key')
  return b
}
