/**
 * Server identity (Ed25519 sign + X25519 box), device pairing by QR (5 minutes, one use, one-time secret), device
 * tokens (only their sha256 is stored), revocation, and presence proofs (a device's Face ID gated signature over one
 * approval decision).
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto'
import {
  type Device,
  type DevicePlatform,
  newId,
  type PairingQr,
  type PresenceProof,
  presenceSigningString,
  PrincipiaError,
  type ServerIdentity,
} from '@principia/protocol'
import type { Core } from './core.ts'
import { toDevice } from './rows.ts'
import { b64u, iso, randomToken, safeEqual, sha256Hex } from './util.ts'
import { hkdfSync } from 'node:crypto'
import { PAIR_TICKET_SALT, relayTicketInfo } from '@principia/protocol'

/** A pairing's relay ticket (protocol PAIR_TICKET_SALT), from the QR's one-time secret. */
export function pairTicketFor(p: { serverId: string; deviceId: string; secret: string }): string {
  return Buffer.from(hkdfSync('sha256', Buffer.from(p.secret, 'utf8'), Buffer.from(PAIR_TICKET_SALT), relayTicketInfo(p.serverId, p.deviceId), 32)).toString('base64url')
}

export const PAIRING_TTL_MS = 5 * 60_000
/** a presence proof is accepted this long around the server's clock */
export const PRESENCE_SKEW_MS = 5 * 60_000

interface StoredIdentity {
  signPrivatePkcs8: string
  boxPrivatePkcs8: string
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** raw 32-byte public key (base64url) of an Ed25519/X25519 KeyObject */
function rawPublic(k: KeyObject): string {
  const der = createPublicKey(k).export({ format: 'der', type: 'spki' })
  return b64u(der.subarray(der.length - 32))
}

export function ed25519PublicFromRaw(raw: string): KeyObject {
  const bytes = Buffer.from(raw, 'base64url')
  if (bytes.length !== 32) throw new PrincipiaError('bad_signature', 'public key must be 32 bytes')
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: 'der', type: 'spki' })
}

export class Devices {
  private readonly core: Core
  private identityCache: ServerIdentity | null = null
  constructor(core: Core) {
    this.core = core
  }

  /** This server's identity, created on first use. serverId = base64url(sha256(signPublicKey))[0..22]. */
  identity(): ServerIdentity {
    if (this.identityCache) return this.identityCache
    const { db } = this.core
    let stored = db.meta('identity')
    if (!stored) {
      const sign = generateKeyPairSync('ed25519')
      const box = generateKeyPairSync('x25519')
      const s: StoredIdentity = {
        signPrivatePkcs8: sign.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
        boxPrivatePkcs8: box.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
      }
      stored = JSON.stringify(s)
      db.setMeta('identity', stored)
    }
    const s = JSON.parse(stored) as StoredIdentity
    const signPriv = createPrivateKey({ key: Buffer.from(s.signPrivatePkcs8, 'base64url'), format: 'der', type: 'pkcs8' })
    const boxPriv = createPrivateKey({ key: Buffer.from(s.boxPrivatePkcs8, 'base64url'), format: 'der', type: 'pkcs8' })
    const signPublicKey = rawPublic(signPriv)
    this.identityCache = {
      serverId: Buffer.from(sha256Hex(Buffer.from(signPublicKey, 'base64url')), 'hex').toString('base64url').slice(0, 22),
      name: this.core.config.serverName,
      signPublicKey,
      boxPublicKey: rawPublic(boxPriv),
      relayUrl: this.core.config.relayUrl,
    }
    return this.identityCache
  }

  /**
   * This server's key pairs as raw 32-byte keys (base64url), the form People's crypto uses. One identity per server:
   * pairing, the relay tunnel and peer envelopes all use these keys.
   */
  keyPairs(): { sign: { publicKey: string; privateKey: string }; box: { publicKey: string; privateKey: string } } {
    const id = this.identity()
    const s = JSON.parse(this.core.db.meta('identity')!) as StoredIdentity
    const d = (pkcs8: string): string => {
      const jwk = createPrivateKey({ key: Buffer.from(pkcs8, 'base64url'), format: 'der', type: 'pkcs8' }).export({ format: 'jwk' }) as { d?: string }
      return jwk.d!
    }
    return { sign: { publicKey: id.signPublicKey, privateKey: d(s.signPrivatePkcs8) }, box: { publicKey: id.boxPublicKey, privateKey: d(s.boxPrivatePkcs8) } }
  }

  pairStart(name: string | undefined): { pairingId: string; qr: PairingQr; uri: string } {
    const { db, clock, config } = this.core
    const id = this.identity()
    const pairingId = newId('pairing', clock.now())
    const deviceId = newId('device', clock.now())
    const secret = randomToken(32)
    const expiresAt = iso(clock.now() + PAIRING_TTL_MS)
    // the relay lists this pairing's ticket hash until it is used or expires, so a phone can pair without Tailscale
    const ticketHash = sha256Hex(pairTicketFor({ serverId: id.serverId, deviceId, secret }))
    db.run(
      'INSERT INTO pairings(id, secret_hash, name, expires_at, device_id, ticket_hash) VALUES (:id, :h, :name, :expiresAt, :deviceId, :ticketHash)',
      { id: pairingId, h: sha256Hex(secret), name: name ?? null, expiresAt, deviceId, ticketHash },
    )
    const qr: PairingQr = {
      v: 1,
      serverId: id.serverId,
      serverName: id.name,
      serverSignPublicKey: id.signPublicKey,
      serverBoxPublicKey: id.boxPublicKey,
      relayUrl: config.relayUrl,
      tailnetUrl: config.tailnetUrl,
      pairingId,
      deviceId,
      secret,
      expiresAt,
    }
    for (const l of this.pairingListeners) l()
    return { pairingId, qr, uri: `principia://pair?d=${Buffer.from(JSON.stringify(qr)).toString('base64url')}` }
  }

  private readonly pairingListeners = new Set<() => void>()
  /** called whenever a pairing starts (the relay tunnel re-sends its allow list) */
  onPairingStarted(l: () => void): () => void {
    this.pairingListeners.add(l)
    return () => this.pairingListeners.delete(l)
  }

  /** pairings a phone may still use through the relay: reserved device id and the sha256 hex of its pairing ticket */
  pendingRelayPairings(): Array<{ pairingId: string; deviceId: string; ticketHash: string }> {
    return this.core.db
      .all<{ id: string; device_id: string; ticket_hash: string }>(
        'SELECT id, device_id, ticket_hash FROM pairings WHERE used_at IS NULL AND expires_at > :now AND device_id IS NOT NULL AND ticket_hash IS NOT NULL',
        { now: iso(this.core.clock.now()) },
      )
      .map((r) => ({ pairingId: r.id, deviceId: r.device_id, ticketHash: r.ticket_hash }))
  }

  /** the live (unused, unexpired) pairing that reserved this device id, or null */
  pendingPairingFor(deviceId: string): { pairingId: string } | null {
    return this.pendingRelayPairings().find((p) => p.deviceId === deviceId) ?? null
  }

  pairComplete(a: { pairingId: string; secret: string; name: string; platform: DevicePlatform; signPublicKey: string; boxPublicKey: string }): { device: Device; token: string } {
    const { db, clock, bus } = this.core
    return db.tx(() => {
      const p = db.get<{ secret_hash: string; expires_at: string; used_at: string | null; device_id: string | null }>('SELECT * FROM pairings WHERE id = :id', { id: a.pairingId })
      // one answer for every failure: no oracle for which part was wrong
      const fail = () => new PrincipiaError('unauthorized', 'pairing code is invalid, used or expired', { hint: 'start pairing again on the server' })
      if (!p || p.used_at || Date.parse(p.expires_at) < clock.now() || !safeEqual(p.secret_hash, sha256Hex(a.secret))) throw fail()
      ed25519PublicFromRaw(a.signPublicKey)
      const token = randomToken(32)
      const now = iso(clock.now())
      const id = p.device_id ?? newId('device', clock.now())
      db.run('UPDATE pairings SET used_at = :now WHERE id = :id', { id: a.pairingId, now })
      db.run(
        `INSERT INTO devices(id, name, platform, sign_public_key, box_public_key, token_hash, paired_at, last_seen_at)
         VALUES (:id, :name, :platform, :sign, :box, :h, :now, :now)`,
        { id, name: a.name, platform: a.platform, sign: a.signPublicKey, box: a.boxPublicKey, h: sha256Hex(token), now },
      )
      const device = this.get(id)
      bus.publish({ type: 'device.updated', device })
      return { device, token }
    })
  }

  get(id: string): Device {
    const r = this.core.db.get('SELECT * FROM devices WHERE id = :id', { id })
    if (!r) throw new PrincipiaError('not_found', `no device ${id}`)
    return toDevice(r)
  }

  list(includeRevoked: boolean): Device[] {
    return this.core.db.all('SELECT * FROM devices WHERE (:all = 1 OR revoked_at IS NULL) ORDER BY id', { all: includeRevoked ? 1 : 0 }).map(toDevice)
  }

  revoke(id: string): Device {
    const d = this.get(id)
    if (d.revokedAt) return d
    this.core.db.run('UPDATE devices SET revoked_at = :now, push_registered = 0 WHERE id = :id', { id, now: iso(this.core.clock.now()) })
    const device = this.get(id)
    this.core.bus.publish({ type: 'device.updated', device })
    return device
  }

  /** device by bearer token: the device, 'revoked', or null (unknown token) */
  byToken(token: string): Device | 'revoked' | null {
    const r = this.core.db.get('SELECT * FROM devices WHERE token_hash = :h', { h: sha256Hex(token) })
    if (!r) return null
    const d = toDevice(r)
    if (d.revokedAt) return 'revoked'
    const now = this.core.clock.now()
    if (!d.lastSeenAt || now - Date.parse(d.lastSeenAt) > 60_000) this.core.db.run('UPDATE devices SET last_seen_at = :now WHERE id = :id', { id: d.id, now: iso(now) })
    return d
  }

  /** Checks a presence proof for one approval decision. Throws presence_required / bad_signature / revoked. */
  verifyPresence(proof: PresenceProof | undefined, approvalId: string, decision: 'approve' | 'deny'): Device {
    if (!proof) throw new PrincipiaError('presence_required', 'this approval needs Face ID on a paired phone', { hint: 'approve it from the phone app' })
    let device: Device
    try {
      device = this.get(proof.deviceId)
    } catch {
      throw new PrincipiaError('bad_signature', 'presence proof from an unknown device')
    }
    if (device.revokedAt) throw new PrincipiaError('revoked', 'the device that signed this proof is revoked')
    // presence means Face ID / a fingerprint on a phone: a browser has neither, whatever key it holds
    if (device.platform !== 'ios' && device.platform !== 'android') throw new PrincipiaError('presence_required', 'risky approvals need Face ID on a paired phone', { hint: 'approve it from the phone app' })
    const at = Date.parse(proof.at)
    if (!Number.isFinite(at) || Math.abs(at - this.core.clock.now()) > PRESENCE_SKEW_MS) throw new PrincipiaError('bad_signature', 'presence proof is too old or from the future')
    const ok = verify(null, Buffer.from(presenceSigningString(approvalId, decision, proof.at)), ed25519PublicFromRaw(device.signPublicKey), Buffer.from(proof.signature, 'base64url'))
    if (!ok) throw new PrincipiaError('bad_signature', 'presence proof signature does not verify')
    return device
  }
}
