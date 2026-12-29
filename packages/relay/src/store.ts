/**
 * Relay storage: one small SQL schema that runs on Postgres (prod, DATABASE_URL) and SQLite (tests, local runs).
 * Queries use `$1…` placeholders; the SQLite adapter rewrites them to `?1…`. Times are epoch milliseconds.
 *
 * Tables
 *  - push_tokens  one token per (serverId, deviceId) + the last collapse key, for burst collapsing
 *  - vm_jobs      the last size change of each server's VM (one row per server)
 *  - mailbox      peer envelopes; ack clears the envelope body at once, the row (for rate counting) goes at expiry
 */
import type { PeerEnvelope, PushRegister } from '@principia/protocol'

export interface SqlAdapter {
  readonly dialect: 'postgres' | 'sqlite'
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  close(): Promise<void>
}

const SCHEMA = {
  postgres: [
    `CREATE TABLE IF NOT EXISTS relay_push_tokens (server_id TEXT NOT NULL, device_id TEXT NOT NULL, provider TEXT NOT NULL,
      token TEXT NOT NULL, updated_at BIGINT NOT NULL, last_collapse TEXT, last_sent_at BIGINT, PRIMARY KEY (server_id, device_id))`,
    `CREATE TABLE IF NOT EXISTS relay_mailbox (seq BIGSERIAL PRIMARY KEY, recipient TEXT NOT NULL, sender TEXT NOT NULL,
      env_id TEXT NOT NULL, envelope TEXT, received_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, acked_at BIGINT,
      UNIQUE (recipient, env_id))`,
    `CREATE TABLE IF NOT EXISTS relay_vm_jobs (server_id TEXT PRIMARY KEY, from_type TEXT NOT NULL, to_type TEXT NOT NULL,
      state TEXT NOT NULL, error TEXT, updated_at BIGINT NOT NULL)`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS relay_push_tokens (server_id TEXT NOT NULL, device_id TEXT NOT NULL, provider TEXT NOT NULL,
      token TEXT NOT NULL, updated_at INTEGER NOT NULL, last_collapse TEXT, last_sent_at INTEGER, PRIMARY KEY (server_id, device_id))`,
    `CREATE TABLE IF NOT EXISTS relay_mailbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, sender TEXT NOT NULL,
      env_id TEXT NOT NULL, envelope TEXT, received_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, acked_at INTEGER,
      UNIQUE (recipient, env_id))`,
    `CREATE TABLE IF NOT EXISTS relay_vm_jobs (server_id TEXT PRIMARY KEY, from_type TEXT NOT NULL, to_type TEXT NOT NULL,
      state TEXT NOT NULL, error TEXT, updated_at INTEGER NOT NULL)`,
  ],
} as const
const INDEXES = [
  `CREATE INDEX IF NOT EXISTS relay_mailbox_pending ON relay_mailbox (recipient, seq)`,
  `CREATE INDEX IF NOT EXISTS relay_mailbox_rate ON relay_mailbox (sender, recipient, received_at)`,
  `CREATE INDEX IF NOT EXISTS relay_mailbox_expiry ON relay_mailbox (expires_at)`,
]

export interface PushTarget {
  provider: PushRegister['provider']
  token: string
  lastCollapse: string | null
  lastSentAt: number | null
}

export interface VmJob {
  serverId: string
  fromType: string
  toType: string
  state: 'running' | 'done' | 'failed'
  error: string | null
}

export type PutResult = { stored: true; seq: number; expiresAt: number } | { stored: false; duplicateOf: number; expiresAt: number }

const num = (v: unknown): number => (typeof v === 'string' ? Number(v) : (v as number))

export class RelayStore {
  readonly db: SqlAdapter
  constructor(db: SqlAdapter) {
    this.db = db
  }

  async migrate(): Promise<void> {
    for (const s of [...SCHEMA[this.db.dialect], ...INDEXES]) await this.db.query(s)
  }

  // ---- push ----

  async putPushToken(r: PushRegister, now: number): Promise<void> {
    await this.db.query(
      `INSERT INTO relay_push_tokens (server_id, device_id, provider, token, updated_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (server_id, device_id) DO UPDATE SET provider = excluded.provider, token = excluded.token, updated_at = excluded.updated_at`,
      [r.serverId, r.deviceId, r.provider, r.token, now],
    )
  }

  async deletePushToken(serverId: string, deviceId: string): Promise<boolean> {
    const rows = await this.db.query(`DELETE FROM relay_push_tokens WHERE server_id = $1 AND device_id = $2 RETURNING device_id`, [serverId, deviceId])
    return rows.length > 0
  }

  async getPushTarget(serverId: string, deviceId: string): Promise<PushTarget | null> {
    const rows = await this.db.query<{ provider: PushTarget['provider']; token: string; last_collapse: string | null; last_sent_at: unknown }>(
      `SELECT provider, token, last_collapse, last_sent_at FROM relay_push_tokens WHERE server_id = $1 AND device_id = $2`,
      [serverId, deviceId],
    )
    const r = rows[0]
    if (!r) return null
    return { provider: r.provider, token: r.token, lastCollapse: r.last_collapse, lastSentAt: r.last_sent_at == null ? null : num(r.last_sent_at) }
  }

  async markPushed(serverId: string, deviceId: string, collapse: string | null, now: number): Promise<void> {
    await this.db.query(`UPDATE relay_push_tokens SET last_collapse = $3, last_sent_at = $4 WHERE server_id = $1 AND device_id = $2`, [
      serverId,
      deviceId,
      collapse,
      now,
    ])
  }

  // ---- mailbox ----

  /** Envelopes from `sender` to `recipient` received since `since` (acked ones count too). */
  async countRecent(sender: string, recipient: string, since: number): Promise<number> {
    const rows = await this.db.query<{ n: unknown }>(
      `SELECT COUNT(*) AS n FROM relay_mailbox WHERE sender = $1 AND recipient = $2 AND received_at > $3`,
      [sender, recipient, since],
    )
    return num(rows[0]!.n)
  }

  /** Store one envelope; the same (recipient, id) twice is a no-op that reports the first copy. */
  async putEnvelope(env: PeerEnvelope, now: number, expiresAt: number): Promise<PutResult> {
    const ins = await this.db.query<{ seq: unknown }>(
      `INSERT INTO relay_mailbox (recipient, sender, env_id, envelope, received_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (recipient, env_id) DO NOTHING RETURNING seq`,
      [env.to, env.from, env.id, JSON.stringify(env), now, expiresAt],
    )
    if (ins[0]) return { stored: true, seq: num(ins[0].seq), expiresAt }
    const old = await this.db.query<{ seq: unknown; expires_at: unknown }>(`SELECT seq, expires_at FROM relay_mailbox WHERE recipient = $1 AND env_id = $2`, [
      env.to,
      env.id,
    ])
    return { stored: false, duplicateOf: num(old[0]!.seq), expiresAt: num(old[0]!.expires_at) }
  }

  async pending(recipient: string, after: number, limit: number, now: number): Promise<{ seq: number; envelope: PeerEnvelope }[]> {
    const rows = await this.db.query<{ seq: unknown; envelope: string }>(
      `SELECT seq, envelope FROM relay_mailbox WHERE recipient = $1 AND seq > $2 AND acked_at IS NULL AND expires_at > $3
       ORDER BY seq LIMIT $4`,
      [recipient, after, now, limit],
    )
    return rows.map((r) => ({ seq: num(r.seq), envelope: JSON.parse(r.envelope) as PeerEnvelope }))
  }

  /** Ack drops the envelope body now; returns how many were pending. */
  async ack(recipient: string, seqs: number[], now: number): Promise<number> {
    const ph = seqs.map((_, i) => `$${i + 3}`).join(', ')
    const rows = await this.db.query(
      `UPDATE relay_mailbox SET acked_at = $2, envelope = NULL WHERE recipient = $1 AND acked_at IS NULL AND seq IN (${ph}) RETURNING seq`,
      [recipient, now, ...seqs],
    )
    return rows.length
  }

  // ---- VM size ----

  /** false: one is already running */
  async startVmJob(j: { serverId: string; fromType: string; toType: string }, now: number): Promise<boolean> {
    const rows = await this.db.query(
      `INSERT INTO relay_vm_jobs (server_id, from_type, to_type, state, error, updated_at) VALUES ($1, $2, $3, 'running', NULL, $4)
       ON CONFLICT (server_id) DO UPDATE SET from_type = excluded.from_type, to_type = excluded.to_type, state = 'running', error = NULL, updated_at = excluded.updated_at
       WHERE relay_vm_jobs.state <> 'running' RETURNING server_id`,
      [j.serverId, j.fromType, j.toType, now],
    )
    return rows.length > 0
  }

  async endVmJob(serverId: string, error: string | null, now: number): Promise<void> {
    await this.db.query(`UPDATE relay_vm_jobs SET state = $2, error = $3, updated_at = $4 WHERE server_id = $1`, [serverId, error ? 'failed' : 'done', error, now])
  }

  async vmJob(serverId: string): Promise<VmJob | null> {
    return (await this.vmJobs('server_id = $1', [serverId]))[0] ?? null
  }

  runningVmJobs(): Promise<VmJob[]> {
    return this.vmJobs(`state = 'running'`, [])
  }

  private async vmJobs(where: string, params: unknown[]): Promise<VmJob[]> {
    const rows = await this.db.query<{ server_id: string; from_type: string; to_type: string; state: VmJob['state']; error: string | null }>(
      `SELECT server_id, from_type, to_type, state, error FROM relay_vm_jobs WHERE ${where}`,
      params,
    )
    return rows.map((r) => ({ serverId: r.server_id, fromType: r.from_type, toType: r.to_type, state: r.state, error: r.error }))
  }

  /** Delete everything past retention. */
  async purge(now: number): Promise<number> {
    const rows = await this.db.query(`DELETE FROM relay_mailbox WHERE expires_at <= $1 RETURNING seq`, [now])
    return rows.length
  }
}

// ---- adapters ----------------------------------------------------------------------------------------------------

/** SQLite via node:sqlite (built into Node 22.18+). `path` ':memory:' for tests. */
export async function sqliteAdapter(path = ':memory:'): Promise<SqlAdapter> {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  return {
    dialect: 'sqlite',
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const stmt = db.prepare(sql.replace(/\$(\d+)/g, '?$1'))
      const args = params as (string | number | null)[]
      return (/^\s*(SELECT|WITH)|RETURNING/i.test(sql) ? stmt.all(...args) : (stmt.run(...args), [])) as T[]
    },
    async close() {
      db.close()
    },
  }
}

/** Postgres via `pg` (DATABASE_URL). A small pool: the relay is light, and in function hosting each instance has its own. */
export async function postgresAdapter(connectionString: string, max = 4): Promise<SqlAdapter> {
  const { default: pg } = await import('pg')
  const pool = new pg.Pool({ connectionString, max })
  return {
    dialect: 'postgres',
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const r = await pool.query(sql, params)
      return r.rows as T[]
    },
    async close() {
      await pool.end()
    },
  }
}

/** DATABASE_URL -> Postgres; otherwise SQLite at RELAY_SQLITE_PATH (default in memory). Migrated. */
export async function storeFromEnv(env: Record<string, string | undefined> = process.env): Promise<RelayStore> {
  const adapter = env.DATABASE_URL ? await postgresAdapter(env.DATABASE_URL) : await sqliteAdapter(env.RELAY_SQLITE_PATH ?? ':memory:')
  const store = new RelayStore(adapter)
  await store.migrate()
  return store
}
