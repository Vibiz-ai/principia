/**
 * People crypto, with node:crypto only (no native addons):
 *  - the server identity: Ed25519 (sign) + X25519 (box), generated once, stored in a 0600 file
 *  - peer envelopes exactly as packages/protocol/src/relay.ts describes them: ephemeral X25519 -> HKDF-SHA256
 *    (empty salt, info "peer-v1") -> ChaCha20-Poly1305 with a random 12-byte nonce; Ed25519 over canonicalJson of the
 *    envelope minus `sig`
 *  - relay request auth headers (relayAuthString)
 *  - random secrets and their hashes (invites, share tokens)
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
  timingSafeEqual,
  verify as edVerify,
  type KeyObject,
} from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  envelopeSigningString,
  GUEST_KEY_SALT,
  PeerEnvelope,
  relayTicketInfo,
  PeerPayload,
  relayAuthString,
  ServerIdentity,
  type PeerEnvelope as PeerEnvelopeT,
  type PeerPayload as PeerPayloadT,
  type ServerIdentity as ServerIdentityT,
} from '@principia/protocol'

export const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')
export const fromB64u = (s: string): Buffer => Buffer.from(s, 'base64url')
export const sha256 = (data: string | Uint8Array): Buffer => createHash('sha256').update(data).digest()
export const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex')

/** A raw 32-byte key pair, both halves base64url. */
export interface KeyPair {
  publicKey: string
  privateKey: string
}

function rawPair(kind: 'ed25519' | 'x25519'): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync(kind as 'ed25519')
  return { publicKey: publicKey.export({ format: 'jwk' }).x!, privateKey: privateKey.export({ format: 'jwk' }).d! }
}
export const generateSignKeyPair = (): KeyPair => rawPair('ed25519')
export const generateBoxKeyPair = (): KeyPair => rawPair('x25519')

const pubKey = (crv: 'Ed25519' | 'X25519', x: string): KeyObject => createPublicKey({ key: { kty: 'OKP', crv, x }, format: 'jwk' })
const privKey = (crv: 'Ed25519' | 'X25519', p: KeyPair): KeyObject =>
  createPrivateKey({ key: { kty: 'OKP', crv, x: p.publicKey, d: p.privateKey }, format: 'jwk' })

export function signDetached(message: string | Uint8Array, signer: KeyPair): string {
  return b64u(edSign(null, typeof message === 'string' ? Buffer.from(message) : message, privKey('Ed25519', signer)))
}

/** Never throws: a malformed key or signature is "does not verify". */
export function verifyDetached(message: string | Uint8Array, signature: string, publicKey: string): boolean {
  try {
    const sig = fromB64u(signature)
    if (sig.length !== 64 || fromB64u(publicKey).length !== 32) return false
    return edVerify(null, typeof message === 'string' ? Buffer.from(message) : message, pubKey('Ed25519', publicKey), sig)
  } catch {
    return false
  }
}

function x25519(mine: KeyPair, theirPublic: string): Buffer {
  const shared = diffieHellman({ privateKey: privKey('X25519', mine), publicKey: pubKey('X25519', theirPublic) })
  // a low-order public key gives an all-zero secret: refuse it rather than encrypt under a known key
  if (shared.every((b) => b === 0)) throw new Error('x25519: low-order public key')
  return shared
}

const peerKey = (shared: Buffer): Buffer => Buffer.from(hkdfSync('sha256', shared, new Uint8Array(0), 'peer-v1', 32))

function seal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Buffer {
  const c = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()])
}
function open(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Buffer {
  if (sealed.length < 16) throw new Error('ciphertext too short')
  const d = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  d.setAuthTag(sealed.subarray(sealed.length - 16))
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()])
}

// ---- identity -------------------------------------------------------------------------------------------------------

export interface Identity {
  name: string
  sign: KeyPair
  box: KeyPair
  relayUrl: string | null
  /** base64url(sha256(signPublicKey))[0..22] (entities.ts ServerIdentity) */
  serverId: string
}

export const serverIdOf = (signPublicKey: string): string => b64u(sha256(fromB64u(signPublicKey))).slice(0, 22)

/** The public half, as contacts see it. */
export function publicIdentity(id: Identity): ServerIdentityT {
  return { serverId: id.serverId, name: id.name, signPublicKey: id.sign.publicKey, boxPublicKey: id.box.publicKey, relayUrl: id.relayUrl }
}

/** True when a claimed identity's serverId really is the hash of its sign key. */
export function identityIsConsistent(id: ServerIdentityT): boolean {
  return ServerIdentity.safeParse(id).success && serverIdOf(id.signPublicKey) === id.serverId
}

/**
 * A short fingerprint both owners can read to each other to rule out a man in the middle (an invite code's directory
 * or a relay that swapped identities): 6 groups of 4 hex digits of sha256(sign || box).
 */
export function fingerprint(id: Pick<ServerIdentityT, 'signPublicKey' | 'boxPublicKey'>): string {
  const h = sha256(Buffer.concat([fromB64u(id.signPublicKey), fromB64u(id.boxPublicKey)])).toString('hex').slice(0, 24)
  return h.match(/.{4}/g)!.join(' ')
}

interface IdentityFile {
  v: 1
  name: string
  sign: KeyPair
  box: KeyPair
}

/**
 * Load this server's identity, generating it on first use. The file is written once with O_EXCL and mode 0600 (its
 * directory 0700); a file another user could read is tightened back to 0600 on load. `name` and `relayUrl` are not
 * part of the key material: they come from config each start.
 */
export function loadOrCreateIdentity(path: string, opts: { name: string; relayUrl: string | null }): Identity {
  let file: IdentityFile
  try {
    const mode = statSync(path).mode & 0o777
    if (mode & 0o077) chmodSync(path, 0o600)
    file = JSON.parse(readFileSync(path, 'utf8')) as IdentityFile
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    file = { v: 1, name: opts.name, sign: generateSignKeyPair(), box: generateBoxKeyPair() }
    writeFileSync(path, JSON.stringify(file), { mode: 0o600, flag: 'wx' })
  }
  if (file.v !== 1 || !file.sign?.publicKey || !file.box?.publicKey) throw new Error(`identity file ${path} is not a v1 identity`)
  return { name: opts.name, sign: file.sign, box: file.box, relayUrl: opts.relayUrl, serverId: serverIdOf(file.sign.publicKey) }
}

// ---- envelopes ------------------------------------------------------------------------------------------------------

/** Encrypt a PeerPayload to the recipient's box key and sign the envelope with our sign key. */
export function sealEnvelope(from: Identity, to: Pick<ServerIdentityT, 'signPublicKey' | 'boxPublicKey'>, payload: PeerPayloadT, at: Date = new Date()): PeerEnvelopeT {
  const eph = generateBoxKeyPair()
  const nonce = randomBytes(12)
  const ct = seal(peerKey(x25519(eph, to.boxPublicKey)), nonce, Buffer.from(JSON.stringify(PeerPayload.parse(payload))))
  const unsigned = {
    v: 1 as const,
    id: b64u(randomBytes(18)),
    from: from.sign.publicKey,
    to: to.signPublicKey,
    at: at.toISOString(),
    eph: eph.publicKey,
    nonce: b64u(nonce),
    ct: b64u(ct),
  }
  return { ...unsigned, sig: signDetached(envelopeSigningString(unsigned), from.sign) }
}

export class EnvelopeError extends Error {
  readonly reason: 'shape' | 'not_for_us' | 'signature' | 'stale' | 'decrypt' | 'payload'
  constructor(reason: EnvelopeError['reason'], message: string) {
    super(message)
    this.name = 'EnvelopeError'
    this.reason = reason
  }
}

/** How old an envelope may be (relay retention is 7 days, plus slack) and how far in the future (clock skew). */
export const ENVELOPE_MAX_AGE_MS = 8 * 24 * 3600_000
export const ENVELOPE_MAX_SKEW_MS = 5 * 60_000

/**
 * Check shape, recipient, signature and age, then decrypt and parse the payload. Throws EnvelopeError. The result is
 * authentic (it came from `envelope.from`) but its text is still UNTRUSTED.
 */
export function openEnvelope(raw: unknown, me: Identity, now: number = Date.now()): { envelope: PeerEnvelopeT; payload: PeerPayloadT } {
  const parsed = PeerEnvelope.safeParse(raw)
  if (!parsed.success) throw new EnvelopeError('shape', 'malformed envelope')
  const env = parsed.data
  if (env.to !== me.sign.publicKey) throw new EnvelopeError('not_for_us', 'envelope is addressed to another identity')
  if (!verifyDetached(envelopeSigningString(env), env.sig, env.from)) throw new EnvelopeError('signature', 'envelope signature does not verify')
  const at = Date.parse(env.at)
  if (!(at > now - ENVELOPE_MAX_AGE_MS && at < now + ENVELOPE_MAX_SKEW_MS)) throw new EnvelopeError('stale', 'envelope is too old or from the future')
  let plain: Buffer
  try {
    plain = open(peerKey(x25519(me.box, env.eph)), fromB64u(env.nonce), fromB64u(env.ct))
  } catch {
    throw new EnvelopeError('decrypt', 'envelope does not decrypt')
  }
  let json: unknown
  try {
    json = JSON.parse(plain.toString('utf8'))
  } catch {
    throw new EnvelopeError('payload', 'payload is not JSON')
  }
  const payload = PeerPayload.safeParse(json)
  if (!payload.success) throw new EnvelopeError('payload', 'payload is not a PeerPayload')
  return { envelope: env, payload: payload.data }
}

// ---- relay auth -----------------------------------------------------------------------------------------------------

/** The three relay auth headers for one request (relay.ts RELAY_AUTH_HEADERS). `path` is the request target. */
export function relayAuth(signer: KeyPair, method: string, path: string, body: string, at: string = new Date().toISOString()) {
  return { key: signer.publicKey, at, sig: signDetached(relayAuthString(method, path, at, sha256Hex(body)), signer) }
}

// ---- secrets --------------------------------------------------------------------------------------------------------

/**
 * The public half of a guest link's static tunnel key (protocol GUEST_KEY_SALT): the secret half is derived from the
 * share token, so only the link holds it; principiad keeps this public key only.
 */
export function guestBoxPublicKey(p: { serverId: string; guestId: string; token: string }): string {
  const secret = Buffer.from(hkdfSync('sha256', Buffer.from(p.token, 'utf8'), Buffer.from(GUEST_KEY_SALT), relayTicketInfo(p.serverId, p.guestId), 32))
  const priv = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), secret]), format: 'der', type: 'pkcs8' })
  return createPublicKey(priv).export({ format: 'jwk' }).x!
}

export const randomToken = (bytes = 32): string => b64u(randomBytes(bytes))

/** Secrets are stored only as this hash (domain-separated). */
export const hashSecret = (domain: string, secret: string): string => sha256Hex(`principia-${domain}-v1\n${secret}`)

export function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}
