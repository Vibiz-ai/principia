/**
 * The crypto of packages/protocol/src/relay.ts, implemented with node:crypto (no native addons):
 *  - Ed25519 / X25519 keys as raw 32-byte base64url strings
 *  - relay request auth (`relayAuthString`)
 *  - the tunnel handshake (hs1/hs2, three X25519 results, HKDF-SHA256, ChaCha20-Poly1305 with counter nonces)
 *  - peer envelopes (ephemeral X25519 -> HKDF "peer-v1" -> ChaCha20-Poly1305, Ed25519 over canonicalJson)
 *
 * The relay itself only needs `verify` and the auth helpers: it never holds a tunnel key or an envelope key. The rest is
 * here so the tests can prove end-to-end encryption through a running relay, and so principiad can reuse it.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as edSign,
  verify as edVerify,
  type KeyObject,
} from 'node:crypto'
import {
  envelopeSigningString,
  helloSigningString as protocolHelloSigningString,
  relayAuthString,
  relayTicketInfo,
  RELAY_TICKET_SALT,
  type PeerEnvelope,
} from '@principia/protocol'

// ---- base64url -------------------------------------------------------------------------------------------------

export function b64u(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}
export function fromB64u(s: string): Buffer {
  return Buffer.from(s, 'base64url')
}

// ---- keys ------------------------------------------------------------------------------------------------------

export interface KeyPair {
  /** raw 32-byte public key, base64url */
  publicKey: string
  /** raw 32-byte private key (seed), base64url */
  privateKey: string
}

function rawPair(kind: 'ed25519' | 'x25519'): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync(kind as 'ed25519')
  const pub = publicKey.export({ format: 'jwk' })
  const priv = privateKey.export({ format: 'jwk' })
  return { publicKey: pub.x!, privateKey: priv.d! }
}
export const generateSignKeyPair = (): KeyPair => rawPair('ed25519')
export const generateBoxKeyPair = (): KeyPair => rawPair('x25519')

function pubKey(crv: 'Ed25519' | 'X25519', x: string): KeyObject {
  return createPublicKey({ key: { kty: 'OKP', crv, x }, format: 'jwk' })
}
function privKey(crv: 'Ed25519' | 'X25519', pair: KeyPair): KeyObject {
  return createPrivateKey({ key: { kty: 'OKP', crv, x: pair.publicKey, d: pair.privateKey }, format: 'jwk' })
}

export function signDetached(message: string | Uint8Array, signer: KeyPair): string {
  return b64u(edSign(null, typeof message === 'string' ? Buffer.from(message) : message, privKey('Ed25519', signer)))
}

/** Never throws: a malformed key or signature is just "does not verify". */
export function verifyDetached(message: string | Uint8Array, signature: string, publicKey: string): boolean {
  try {
    const sig = fromB64u(signature)
    if (sig.length !== 64 || fromB64u(publicKey).length !== 32) return false
    return edVerify(null, typeof message === 'string' ? Buffer.from(message) : message, pubKey('Ed25519', publicKey), sig)
  } catch {
    return false
  }
}

export function x25519(mine: KeyPair, theirPublic: string): Buffer {
  return diffieHellman({ privateKey: privKey('X25519', mine), publicKey: pubKey('X25519', theirPublic) })
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function hkdf(ikm: Uint8Array, salt: Uint8Array, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, 32))
}

function seal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Buffer {
  const c = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()])
}
/** Throws on a bad tag. */
function open(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Buffer {
  if (sealed.length < 16) throw new Error('ciphertext too short')
  const d = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  d.setAuthTag(sealed.subarray(sealed.length - 16))
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()])
}

// ---- relay request auth ------------------------------------------------------------------------------------------

export interface RelayAuth {
  key: string
  at: string
  sig: string
}

/** Headers for one signed relay HTTP request (or the values for a WS hello). */
export function signRelayRequest(signer: KeyPair, method: string, path: string, body: string, at = new Date().toISOString()): RelayAuth {
  return { key: signer.publicKey, at, sig: signDetached(relayAuthString(method, path, at, sha256Hex(body)), signer) }
}

/** A server's id is base64url(sha256(its Ed25519 sign key))[0..22]: a key can only ever claim its own id. */
export function serverIdOfKey(signPublicKey: string): string {
  return createHash('sha256').update(fromB64u(signPublicKey)).digest('base64url').slice(0, 22)
}

/**
 * A device's relay ticket (protocol relay.ts): HKDF over X25519(device box, server box). Either end computes it from
 * its own box secret and the other's public key; the relay only ever sees sha256hex(ticket) and the ticket itself.
 */
export function relayTicket(myBox: KeyPair, theirBoxPublic: string, serverId: string, deviceId: string): string {
  return b64u(Buffer.from(hkdfSync('sha256', x25519(myBox, theirBoxPublic), Buffer.from(RELAY_TICKET_SALT), relayTicketInfo(serverId, deviceId), 32)))
}

/** The server's tunnel `hello` signature string (protocol relay.ts helloSigningString over sha256(serverId)). */
export function helloSigningString(serverId: string, at: string): string {
  return protocolHelloSigningString(at, sha256Hex(serverId))
}

// ---- tunnel (Noise-KK-like, see relay.ts) ---------------------------------------------------------------------------

export interface TunnelKeys {
  send: Buffer
  recv: Buffer
}

/**
 * Derive both directions' keys. `role` says which side we are; the result's `send`/`recv` are ours.
 * ikm = X25519(ephC, ephS) || X25519(ephC, staticS) || X25519(staticC, ephS), computed from each side's own secrets.
 */
export function deriveTunnelKeys(p: {
  role: 'client' | 'server'
  deviceId: string
  serverId: string
  ephC: string
  ephS: string
  /** our ephemeral pair */
  myEph: KeyPair
  /** our static X25519 pair */
  myStatic: KeyPair
  /** the other side's static X25519 public key (known from pairing) */
  theirStatic: string
}): TunnelKeys {
  const ikm =
    p.role === 'client'
      ? Buffer.concat([x25519(p.myEph, p.ephS), x25519(p.myEph, p.theirStatic), x25519(p.myStatic, p.ephS)])
      : Buffer.concat([x25519(p.myEph, p.ephC), x25519(p.myStatic, p.ephC), x25519(p.myEph, p.theirStatic)])
  const salt = createHash('sha256')
    .update('principia-tunnel-v1')
    .update(p.deviceId)
    .update(p.serverId)
    .update(fromB64u(p.ephC))
    .update(fromB64u(p.ephS))
    .digest()
  const c2s = hkdf(ikm, salt, 'c2s')
  const s2c = hkdf(ikm, salt, 's2c')
  return p.role === 'client' ? { send: c2s, recv: s2c } : { send: s2c, recv: c2s }
}

function counterNonce(n: bigint): Buffer {
  const nonce = Buffer.alloc(12)
  nonce.writeBigUInt64BE(n, 4)
  return nonce
}

/**
 * One direction pair of an established tunnel. Frames on the wire are `uint64 BE counter || ciphertext||tag`
 * (base64url in the relay's `data`). A counter that is not exactly the next one is an error: the caller closes.
 */
export class TunnelCipher {
  private sendCtr = 0n
  private recvCtr = 0n
  private readonly keys: TunnelKeys
  constructor(keys: TunnelKeys) {
    this.keys = keys
  }

  encrypt(plaintext: string | Uint8Array): string {
    const ctr = this.sendCtr++
    const body = seal(this.keys.send, counterNonce(ctr), typeof plaintext === 'string' ? Buffer.from(plaintext) : plaintext)
    const head = Buffer.alloc(8)
    head.writeBigUInt64BE(ctr)
    return b64u(Buffer.concat([head, body]))
  }

  /** Throws on a repeated, skipped or forged frame. */
  decrypt(data: string): Buffer {
    const buf = fromB64u(data)
    if (buf.length < 8 + 16) throw new Error('tunnel frame too short')
    const ctr = buf.readBigUInt64BE(0)
    if (ctr !== this.recvCtr) throw new Error(`tunnel counter ${ctr} out of order (expected ${this.recvCtr})`)
    const out = open(this.keys.recv, counterNonce(ctr), buf.subarray(8))
    this.recvCtr++
    return out
  }
}

// ---- peer envelopes ---------------------------------------------------------------------------------------------

export interface PeerIdentityKeys {
  sign: KeyPair
  box: KeyPair
}

/** Encrypt `payload` (PeerPayload JSON) to the recipient and sign the envelope. */
export function sealEnvelope(p: {
  from: PeerIdentityKeys
  toSign: string
  toBox: string
  payload: unknown
  id?: string
  at?: string
}): PeerEnvelope {
  const eph = generateBoxKeyPair()
  const key = hkdf(x25519(eph, p.toBox), new Uint8Array(0), 'peer-v1')
  const nonce = randomBytes(12)
  const ct = seal(key, nonce, Buffer.from(JSON.stringify(p.payload)))
  const unsigned = {
    v: 1 as const,
    id: p.id ?? b64u(randomBytes(18)),
    from: p.from.sign.publicKey,
    to: p.toSign,
    at: p.at ?? new Date().toISOString(),
    eph: eph.publicKey,
    nonce: b64u(nonce),
    ct: b64u(ct),
  }
  return { ...unsigned, sig: signDetached(envelopeSigningString(unsigned), p.from.sign) }
}

export function verifyEnvelope(env: PeerEnvelope): boolean {
  return verifyDetached(envelopeSigningString(env), env.sig, env.from)
}

/** Recipient side: check the signature, then decrypt. Throws on either failure. */
export function openEnvelope(env: PeerEnvelope, me: PeerIdentityKeys): unknown {
  if (!verifyEnvelope(env)) throw new Error('bad envelope signature')
  if (env.to !== me.sign.publicKey) throw new Error('envelope is not for this identity')
  const key = hkdf(x25519(me.box, env.eph), new Uint8Array(0), 'peer-v1')
  return JSON.parse(open(key, fromB64u(env.nonce), fromB64u(env.ct)).toString('utf8'))
}
