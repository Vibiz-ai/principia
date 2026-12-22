/**
 * The phone's crypto, all pure JS (@noble) so it runs the same in Hermes and in the Node tests:
 *  - device keys: Ed25519 (presence proofs) + X25519 (the tunnel's static key)
 *  - the relay tunnel handshake and frame cipher (protocol relay.ts)
 */
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { GUEST_KEY_SALT, PAIR_TICKET_SALT, RELAY_TICKET_SALT, relayTicketInfo } from '@principia/protocol'
import { fromB64u, toB64u, utf8 } from './b64u.ts'

export interface KeyPair {
  secret: Uint8Array
  publicKey: Uint8Array
}

export interface DeviceKeys {
  sign: KeyPair
  box: KeyPair
}

export function generateSignKeyPair(): KeyPair {
  const secret = ed25519.utils.randomSecretKey()
  return { secret, publicKey: ed25519.getPublicKey(secret) }
}

export function generateBoxKeyPair(): KeyPair {
  const secret = x25519.utils.randomSecretKey()
  return { secret, publicKey: x25519.getPublicKey(secret) }
}

export function generateDeviceKeys(): DeviceKeys {
  return { sign: generateSignKeyPair(), box: generateBoxKeyPair() }
}

export function signPublicKeyOf(secret: Uint8Array): Uint8Array {
  return ed25519.getPublicKey(secret)
}

export function boxPublicKeyOf(secret: Uint8Array): Uint8Array {
  return x25519.getPublicKey(secret)
}

/** Ed25519 signature over the UTF-8 bytes of `message`, base64url (86 chars). */
export function signText(message: string, signSecret: Uint8Array): string {
  return toB64u(ed25519.sign(utf8(message), signSecret))
}

export function verifyText(message: string, signatureB64u: string, signPublicB64u: string): boolean {
  try {
    return ed25519.verify(fromB64u(signatureB64u), utf8(message), fromB64u(signPublicB64u))
  } catch {
    return false
  }
}

// ---- tunnel ---------------------------------------------------------------------------------------------------

/**
 * This device's relay ticket (protocol relay.ts): HKDF-SHA256(X25519(deviceBox, serverBox), salt RELAY_TICKET_SALT,
 * info "serverId\ndeviceId"), base64url. The phone's first relay message proves it; principiad derives the same.
 */
export function relayTicket(p: { serverId: string; deviceId: string; boxSecret: Uint8Array; serverBoxPublic: Uint8Array }): string {
  const ikm = x25519.getSharedSecret(p.boxSecret, p.serverBoxPublic)
  return toB64u(hkdf(sha256, ikm, utf8(RELAY_TICKET_SALT), utf8(relayTicketInfo(p.serverId, p.deviceId)), 32))
}

/** A pairing's relay ticket, from the QR's one-time secret (protocol PAIR_TICKET_SALT): pairing without Tailscale. */
export function pairTicket(p: { serverId: string; deviceId: string; secret: string }): string {
  return toB64u(hkdf(sha256, utf8(p.secret), utf8(PAIR_TICKET_SALT), utf8(relayTicketInfo(p.serverId, p.deviceId)), 32))
}

/**
 * A guest link's static tunnel key (protocol GUEST_KEY_SALT), derived from the share token: whoever holds the link
 * holds the key. Its relay ticket is the normal relayTicket() of this key.
 */
export function guestBoxSecret(p: { serverId: string; guestId: string; token: string }): Uint8Array {
  return hkdf(sha256, utf8(p.token), utf8(GUEST_KEY_SALT), utf8(relayTicketInfo(p.serverId, p.guestId)), 32)
}

export interface TunnelKeys {
  c2s: Uint8Array
  s2c: Uint8Array
}

/**
 * salt = SHA-256("principia-tunnel-v1" || deviceId || serverId || ephC || ephS), strings as UTF-8 and the two
 * ephemeral keys as their raw 32 bytes. (The contract does not say which encoding the keys use; see open issues.)
 */
export function tunnelSalt(deviceId: string, serverId: string, ephC: Uint8Array, ephS: Uint8Array): Uint8Array {
  return sha256(concatBytes(utf8('principia-tunnel-v1'), utf8(deviceId), utf8(serverId), ephC, ephS))
}

function deriveTunnelKeys(ikm: Uint8Array, salt: Uint8Array): TunnelKeys {
  return {
    c2s: hkdf(sha256, ikm, salt, utf8('c2s'), 32),
    s2c: hkdf(sha256, ikm, salt, utf8('s2c'), 32),
  }
}

/** The client (phone) side: ikm = X25519(ephC, ephS) || X25519(ephC, staticS) || X25519(staticC, ephS). */
export function clientTunnelKeys(p: {
  deviceId: string
  serverId: string
  eph: KeyPair
  serverEphPublic: Uint8Array
  staticSecret: Uint8Array
  serverStaticPublic: Uint8Array
}): TunnelKeys {
  const ikm = concatBytes(
    x25519.getSharedSecret(p.eph.secret, p.serverEphPublic),
    x25519.getSharedSecret(p.eph.secret, p.serverStaticPublic),
    x25519.getSharedSecret(p.staticSecret, p.serverEphPublic),
  )
  return deriveTunnelKeys(ikm, tunnelSalt(p.deviceId, p.serverId, p.eph.publicKey, p.serverEphPublic))
}

/** The server side of the same derivation (used by the tests; principiad implements its own). */
export function serverTunnelKeys(p: {
  deviceId: string
  serverId: string
  eph: KeyPair
  clientEphPublic: Uint8Array
  staticSecret: Uint8Array
  clientStaticPublic: Uint8Array
}): TunnelKeys {
  const ikm = concatBytes(
    x25519.getSharedSecret(p.eph.secret, p.clientEphPublic),
    x25519.getSharedSecret(p.staticSecret, p.clientEphPublic),
    x25519.getSharedSecret(p.eph.secret, p.clientStaticPublic),
  )
  return deriveTunnelKeys(ikm, tunnelSalt(p.deviceId, p.serverId, p.clientEphPublic, p.eph.publicKey))
}

/** nonce = 4 zero bytes || uint64 big-endian counter. */
export function counterNonce(counter: number): Uint8Array {
  const n = new Uint8Array(12)
  let c = counter
  for (let i = 11; i >= 4; i--) {
    n[i] = c % 256
    c = Math.floor(c / 256)
  }
  return n
}

/**
 * One direction of the tunnel. The counter is implicit (both ends count frames), so a repeated, dropped or reordered
 * frame fails to decrypt and the caller closes the tunnel, as the contract requires.
 */
export class FrameCipher {
  private counter = 0
  private readonly key: Uint8Array
  constructor(key: Uint8Array) {
    this.key = key
  }
  seal(plaintext: Uint8Array): Uint8Array {
    const out = chacha20poly1305(this.key, counterNonce(this.counter)).encrypt(plaintext)
    this.counter++
    return out
  }
  open(ciphertext: Uint8Array): Uint8Array {
    const out = chacha20poly1305(this.key, counterNonce(this.counter)).decrypt(ciphertext)
    this.counter++
    return out
  }
}
