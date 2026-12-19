import { z } from 'zod'

/**
 * No Node-only imports in this package: the Expo app and the web client import it too.
 *
 * Ids are `<prefix>_<base32 body>`: a 10-char time part (ms, Crockford base32, sorts by creation) and a 16-char random
 * part. The prefix names the entity so a stray id in a log or a CLI arg says what it is.
 */
export const ID_PREFIXES = {
  project: 'prj',
  worktree: 'wt',
  agent: 'agt',
  run: 'run',
  routine: 'rtn',
  approval: 'apv',
  inbox: 'inb',
  device: 'dev',
  pairing: 'pair',
  contact: 'ctc',
  invite: 'inv',
  peerMessage: 'pmsg',
  share: 'shr',
  audit: 'aud',
  backup: 'bkp',
  request: 'req',
  event: 'evt',
  login: 'lgn',
  later: 'ltr',
} as const
export type IdKind = keyof typeof ID_PREFIXES

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const BODY_RE = '[0-9A-HJKMNP-TV-Z]{26}'

function encodeTime(ms: number): string {
  let out = ''
  let t = ms
  for (let i = 0; i < 10; i++) {
    out = CROCKFORD[t % 32] + out
    t = Math.floor(t / 32)
  }
  return out
}

function encodeRandom(n: number): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(n))
  let out = ''
  for (let i = 0; i < n; i++) out += CROCKFORD[bytes[i]! % 32]
  return out
}

/** A new id of this kind: `agt_01J…`. */
export function newId(kind: IdKind, now: number = Date.now()): string {
  return `${ID_PREFIXES[kind]}_${encodeTime(now)}${encodeRandom(16)}`
}

/** The zod schema of an id of this kind. */
export function idOf(kind: IdKind) {
  return z.string().regex(new RegExp(`^${ID_PREFIXES[kind]}_${BODY_RE}$`), `expected a ${kind} id (${ID_PREFIXES[kind]}_…)`)
}

export const ProjectId = idOf('project')
export const WorktreeId = idOf('worktree')
export const AgentId = idOf('agent')
export const RunId = idOf('run')
export const RoutineId = idOf('routine')
export const ApprovalId = idOf('approval')
export const InboxItemId = idOf('inbox')
export const DeviceId = idOf('device')
export const PairingId = idOf('pairing')
export const ContactId = idOf('contact')
export const InviteId = idOf('invite')
export const PeerMessageId = idOf('peerMessage')
export const ShareId = idOf('share')
export const AuditEventId = idOf('audit')
export const BackupId = idOf('backup')
export const LoginId = idOf('login')
export const LaterId = idOf('later')

/** ISO-8601 UTC timestamp, e.g. 2026-12-18T09:00:00.000Z. */
export const Timestamp = z.iso.datetime()

/** Base64url without padding (keys, signatures, ciphertext). */
export const B64u = z.string().regex(/^[A-Za-z0-9_-]*$/, 'expected base64url without padding')

/** A 32-byte public key (Ed25519 or X25519) in base64url: 43 chars. */
export const PublicKey32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'expected a 32-byte key in base64url')

/** An Ed25519 signature (64 bytes) in base64url: 86 chars. */
export const Signature64 = z.string().regex(/^[A-Za-z0-9_-]{86}$/, 'expected a 64-byte signature in base64url')

/**
 * The idempotency key every mutating call carries. Clients generate it once per user intent (a tap, a CLI
 * invocation) and reuse it on every retry of that intent.
 */
export const IdempotencyKey = z.string().min(8).max(128).regex(/^[A-Za-z0-9._:-]+$/)
