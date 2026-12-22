/**
 * People tables in principiad's one SQLite file. `SqlDb` is the small subset of node:sqlite's DatabaseSync (and
 * better-sqlite3's Database) this module uses, so the integrator passes whichever handle the server opens.
 * Every table is prefixed `people_`; PEOPLE_SCHEMA is idempotent (CREATE ... IF NOT EXISTS).
 *
 * Secrets are never stored: invites and share tokens keep only hashSecret(); peer text is stored as received
 * (untrusted) so the owner can read it in full.
 */
import type { Contact, ContactPolicy, PeerMessage, PeerPayload, Share } from '@principia/protocol'

export interface SqlStatement {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}
export interface SqlDb {
  exec(sql: string): void
  prepare(sql: string): SqlStatement
}

export const PEOPLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS people_contacts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  server_id TEXT NOT NULL,
  identity_name TEXT NOT NULL,
  sign_key TEXT NOT NULL UNIQUE,
  box_key TEXT NOT NULL,
  relay_url TEXT,
  policy TEXT NOT NULL,
  added_at TEXT NOT NULL,
  last_message_at TEXT,
  revoked_at TEXT,
  revoked_by TEXT
);
CREATE TABLE IF NOT EXISTS people_invites (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_by TEXT
);
CREATE TABLE IF NOT EXISTS people_messages (
  id TEXT PRIMARY KEY,
  contact_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  request_id TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL,
  approval_id TEXT,
  agent_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS people_messages_contact ON people_messages (contact_id, created_at);
CREATE INDEX IF NOT EXISTS people_messages_request ON people_messages (contact_id, direction, request_id);
CREATE INDEX IF NOT EXISTS people_messages_approval ON people_messages (approval_id);
CREATE INDEX IF NOT EXISTS people_messages_agent ON people_messages (agent_id);
CREATE TABLE IF NOT EXISTS people_shares (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  contact_id TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  guest_id TEXT,
  guest_box TEXT
);
CREATE TABLE IF NOT EXISTS people_seen_envelopes (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS people_rate (
  bucket TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS people_rate_bucket ON people_rate (bucket, at);
CREATE TABLE IF NOT EXISTS people_kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

/**
 * Columns added after the first release, for databases made before them (CREATE TABLE IF NOT EXISTS leaves an
 * existing table as it is). guest_id / guest_box: a share's relay routing id and the guest's static box public key.
 */
export function migratePeople(db: SqlDb): void {
  const cols = new Set((db.prepare('PRAGMA table_info(people_shares)').all() as { name: string }[]).map((c) => c.name))
  if (!cols.has('guest_id')) db.exec('ALTER TABLE people_shares ADD COLUMN guest_id TEXT')
  if (!cols.has('guest_box')) db.exec('ALTER TABLE people_shares ADD COLUMN guest_box TEXT')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS people_shares_guest ON people_shares (guest_id)')
}

type Row = Record<string, unknown>
const s = (v: unknown): string => v as string
const sn = (v: unknown): string | null => (v == null ? null : (v as string))

export function contactFromRow(r: Row): Contact {
  return {
    id: s(r.id),
    name: s(r.name),
    identity: { serverId: s(r.server_id), name: s(r.identity_name), signPublicKey: s(r.sign_key), boxPublicKey: s(r.box_key), relayUrl: sn(r.relay_url) },
    policy: JSON.parse(s(r.policy)) as ContactPolicy,
    addedAt: s(r.added_at),
    lastMessageAt: sn(r.last_message_at),
    revokedAt: sn(r.revoked_at),
  }
}

export function messageFromRow(r: Row): PeerMessage {
  return {
    id: s(r.id),
    contactId: s(r.contact_id),
    direction: s(r.direction) as PeerMessage['direction'],
    payload: JSON.parse(s(r.payload)) as PeerPayload,
    status: s(r.status) as PeerMessage['status'],
    approvalId: sn(r.approval_id),
    agentId: sn(r.agent_id),
    createdAt: s(r.created_at),
    updatedAt: s(r.updated_at),
  }
}

export function shareFromRow(r: Row, url: string | null = null): Share {
  return {
    id: s(r.id),
    agentId: s(r.agent_id),
    mode: s(r.mode) as Share['mode'],
    contactId: sn(r.contact_id),
    url,
    createdAt: s(r.created_at),
    expiresAt: s(r.expires_at),
    revokedAt: sn(r.revoked_at),
  }
}

/** Sliding-window counters kept in the same file, so limits hold across principiad restarts. */
export class RateLimiter {
  private readonly db: SqlDb
  constructor(db: SqlDb) {
    this.db = db
  }
  count(bucket: string, windowMs: number, now: number): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM people_rate WHERE bucket = ? AND at > ?').get(bucket, now - windowMs) as { n: number }
    return Number(row.n)
  }
  hit(bucket: string, now: number): void {
    this.db.prepare('INSERT INTO people_rate (bucket, at) VALUES (?, ?)').run(bucket, now)
  }
  /** Record a hit if under `max` in the window; false when the limit is reached (nothing recorded). */
  take(bucket: string, max: number, windowMs: number, now: number): boolean {
    if (this.count(bucket, windowMs, now) >= max) return false
    this.hit(bucket, now)
    return true
  }
  prune(olderThan: number): void {
    this.db.prepare('DELETE FROM people_rate WHERE at <= ?').run(olderThan)
  }
}
