/**
 * CLI-FIRST.md §3.2: per-session tokens. One per owner (s_… session, st_… step), minted at spawn, given in the env
 * (never argv). Only the SHA-256 is stored. A token dies when its owner ends, after 12 h unused, after 7 days at most;
 * its caller is resolved from the owner once and frozen; a child token never carries a wider caller than its parent's
 * nor a lower depth.
 */
import { createHash, randomBytes } from 'node:crypto'
import { HiveError } from '../../shared/errors'
import type { Caller, PersonId } from '../../shared/commands/types'
import { COMMAND_SCHEMA_STRING } from '../../shared/commands/version'
import type { DB } from '../db'
import { currentCall } from './context'
import { narrowChild, resolveOwnerCaller } from './callers'

export const TOKEN_PREFIX = 'pct_'
export const TOKEN_IDLE_MS = 12 * 3600_000
export const TOKEN_MAX_MS = 7 * 86400_000
/** last_used_at is written at most this often per token */
const USE_WRITE_MS = 60_000

export interface TokenInfo {
  id: string
  ownerId: string | null
  caller: Caller
  depth: number
  parentId: string | null
  personId: PersonId
  expiresAt: string
}

interface Row {
  id: string
  hash: string
  owner_id: string | null
  caller_json: string | null
  person_id: string
  depth: number
  parent_id: string | null
  issued_at: string
  expires_at: string
  last_used_at: string | null
  revoked_at: string | null
  label?: string | null
  sliding_ms?: number | null
}

/** §12.4: a paired terminal's founder token lives 30 days from its last use (sliding), with no 12 h idle cap. */
export const DEVICE_SLIDING_MS = 30 * 86400_000
export interface CliDevice {
  id: string
  label: string
  issuedAt: string
  lastUsedAt: string | null
  expiresAt: string
  revokedAt: string | null
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567'
function base32(buf: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const b of buf) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}
export const hashToken = (t: string): string => createHash('sha256').update(t).digest('hex')

export interface TokensOptions {
  now?: () => number
  /** resolve an owner's caller (default: from hive.db) */
  resolve?: (ownerId: string) => Caller | null
}

export class Tokens {
  private readonly now: () => number
  private readonly resolve: (ownerId: string) => Caller | null
  /** the live token of each owner (plaintext exists only here and in the owner's env) */
  private live = new Map<string, { token: string; id: string }>()
  private lastWrite = new Map<string, number>()

  constructor(
    private readonly db: DB,
    o: TokensOptions = {}
  ) {
    this.now = o.now ?? Date.now
    this.resolve = o.resolve ?? ((owner) => resolveOwnerCaller(db, owner))
  }

  /**
   * The token for an owner: the same one while it lives (a session's spawn env is built more than once). Parent and
   * depth come from the call that started it (context), else from the row's stamp (§8.2), else the founder (depth 1).
   */
  mintForOwner(ownerId: string, personId: PersonId = 'founder'): { token: string; id: string } {
    const cur = this.live.get(ownerId)
    if (cur && this.row(cur.id)?.revoked_at == null) return cur
    const ctx = currentCall()
    let parentId: string | null = null
    let depth = 1
    if (ctx?.tokenId) {
      parentId = ctx.tokenId
      depth = ctx.depth + 1
    } else {
      const st = this.stampOf(ownerId)
      if (st?.startedBy) {
        const parent = this.liveTokenOfOwner(st.startedBy)
        parentId = parent?.id ?? null
        depth = (st.depth ?? parent?.depth ?? 0) + 1
      }
    }
    return this.insert(ownerId, null, personId, depth, parentId)
  }

  /** A token with a caller fixed now (tests, the founder's paired CLI in the business phase). */
  mintWithCaller(caller: Caller, opts: { ownerId?: string | null; depth?: number; parentId?: string | null; ttlMs?: number } = {}): { token: string; id: string } {
    return this.insert(opts.ownerId ?? null, caller, caller.personId, opts.depth ?? 1, opts.parentId ?? null, opts.ttlMs)
  }

  /**
   * §12.4: the founder's token for a paired terminal: caller founder/cli, no owner (so the peer check refuses it inside
   * any session), named by `label`, alive 30 days from its last use.
   */
  mintDevice(label: string, personId: PersonId = 'founder', slidingMs = DEVICE_SLIDING_MS): { token: string; id: string } {
    const caller: Caller = { kind: 'founder', via: 'cli', personId }
    const t = this.insert(null, caller, personId, 0, null, slidingMs)
    this.db.prepare('UPDATE cmd_tokens SET label = ?, sliding_ms = ? WHERE id = ?').run(label.slice(0, 120), slidingMs, t.id)
    return t
  }

  /** The paired terminals (live first, then the ones that ended in the last 30 days). */
  devices(): CliDevice[] {
    const rows = this.db.prepare('SELECT * FROM cmd_tokens WHERE sliding_ms IS NOT NULL ORDER BY revoked_at IS NOT NULL, issued_at DESC').all() as Row[]
    const now = this.now()
    return rows.map((r) => ({
      id: r.id,
      label: r.label ?? 'Terminal',
      issuedAt: r.issued_at,
      lastUsedAt: r.last_used_at,
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at ?? (Date.parse(r.expires_at) <= now ? r.expires_at : null)
    }))
  }

  /** Signs a paired terminal out; false when it is no paired terminal (a session token is not revoked from here). */
  revokeDevice(id: string): boolean {
    const r = this.row(id)
    if (!r || r.sliding_ms == null) return false
    this.revoke(id)
    return true
  }

  private insert(ownerId: string | null, caller: Caller | null, personId: PersonId, depth: number, parentId: string | null, ttlMs = TOKEN_MAX_MS): { token: string; id: string } {
    const token = TOKEN_PREFIX + base32(randomBytes(32))
    const id = `tok_${base32(randomBytes(8))}`
    const now = this.now()
    this.db
      .prepare(
        `INSERT INTO cmd_tokens(id, hash, owner_id, caller_json, person_id, depth, parent_id, issued_at, expires_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      )
      .run(id, hashToken(token), ownerId, caller ? JSON.stringify(caller) : null, personId, depth, parentId, new Date(now).toISOString(), new Date(now + ttlMs).toISOString())
    const out = { token, id }
    if (ownerId) this.live.set(ownerId, out)
    return out
  }

  /** Checks a presented token. Throws token_expired (revoked, expired, idle) or forbidden (wider than its parent). */
  verify(token: string): TokenInfo {
    if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) throw new HiveError('token_expired', 'No valid Principia token')
    const r = this.db.prepare('SELECT * FROM cmd_tokens WHERE hash = ?').get(hashToken(token)) as Row | undefined
    if (!r || r.revoked_at) throw new HiveError('token_expired', 'This Principia token has ended (its session ended or it was revoked)')
    const now = this.now()
    if (Date.parse(r.expires_at) <= now) {
      this.revoke(r.id)
      throw new HiveError('token_expired', 'This Principia token expired')
    }
    const last = Date.parse(r.last_used_at ?? r.issued_at)
    const sliding = r.sliding_ms ?? null
    if (!sliding && now - last > TOKEN_IDLE_MS) {
      this.revoke(r.id)
      throw new HiveError('token_expired', 'This Principia token expired after 12 hours unused')
    }
    let caller: Caller | null = r.caller_json ? (JSON.parse(r.caller_json) as Caller) : null
    if (!caller) {
      const own = r.owner_id ? this.resolve(r.owner_id) : null
      if (!own) throw new HiveError('token_expired', 'This Principia token has no live owner')
      const parent = r.parent_id ? this.callerOf(r.parent_id) : null
      caller = narrowChild(parent, { ...own, personId: r.person_id } as Caller)
      if (!caller) {
        this.revoke(r.id)
        throw new HiveError('forbidden', 'This token would reach more than the one that started it')
      }
      // frozen: resolved once, never changed
      this.db.prepare('UPDATE cmd_tokens SET caller_json = ? WHERE id = ? AND caller_json IS NULL').run(JSON.stringify(caller), r.id)
    }
    let wrote = false
    if (now - (this.lastWrite.get(r.id) ?? 0) > USE_WRITE_MS) {
      wrote = true
      this.lastWrite.set(r.id, now)
      this.db.prepare('UPDATE cmd_tokens SET last_used_at = ? WHERE id = ?').run(new Date(now).toISOString(), r.id)
      // §12.4: a paired terminal's token lives on while it is used (30 days from the last use)
      if (sliding) this.db.prepare('UPDATE cmd_tokens SET expires_at = ? WHERE id = ? AND revoked_at IS NULL').run(new Date(now + sliding).toISOString(), r.id)
    }
    const expiresAt = sliding && wrote ? new Date(now + sliding).toISOString() : r.expires_at
    return { id: r.id, ownerId: r.owner_id, caller, depth: r.depth, parentId: r.parent_id, personId: r.person_id, expiresAt }
  }

  /** Is this token still good (not revoked, not expired)? For long-lived calls (watch) that checked it once at the start. */
  isLive(id: string): boolean {
    const r = this.row(id)
    return !!r && !r.revoked_at && Date.parse(r.expires_at) > this.now()
  }

  /** The owner ended (session exit/kill/remove, step end, run cancel): its tokens die. */
  revokeOwner(ownerId: string): number {
    this.live.delete(ownerId)
    return this.db.prepare('UPDATE cmd_tokens SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL').run(new Date(this.now()).toISOString(), ownerId).changes
  }
  revoke(id: string): void {
    this.db.prepare('UPDATE cmd_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(new Date(this.now()).toISOString(), id)
    for (const [owner, t] of this.live) if (t.id === id) this.live.delete(owner)
  }
  /** Startup: tokens of owners from an earlier run cannot be live (their processes were reaped). */
  revokeAllOwned(keepOwners: ReadonlySet<string> = new Set()): number {
    this.live.clear()
    // CLI-FIRST.md §13.3: a session the session daemon kept running keeps its token (it is in that process's env)
    if (!keepOwners.size) return this.db.prepare('UPDATE cmd_tokens SET revoked_at = ? WHERE owner_id IS NOT NULL AND revoked_at IS NULL').run(new Date(this.now()).toISOString()).changes
    const rows = this.db.prepare('SELECT id, owner_id FROM cmd_tokens WHERE owner_id IS NOT NULL AND revoked_at IS NULL').all() as { id: string; owner_id: string }[]
    const st = this.db.prepare('UPDATE cmd_tokens SET revoked_at = ? WHERE id = ?')
    const at = new Date(this.now()).toISOString()
    let n = 0
    for (const r of rows) if (!keepOwners.has(r.owner_id)) n += st.run(at, r.id).changes
    return n
  }
  /** Drop rows that ended more than 30 days ago. */
  prune(): void {
    const cut = new Date(this.now() - 30 * 86400_000).toISOString()
    this.db.prepare('DELETE FROM cmd_tokens WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?').run(cut, cut)
  }

  /** The env an owner's processes get (§3.2). */
  envFor(ownerId: string, socketPath: string): Record<string, string> {
    const { token } = this.mintForOwner(ownerId)
    return { PRINCIPIA_TOKEN: token, PRINCIPIA_SOCKET: socketPath, PRINCIPIA_SCHEMA: COMMAND_SCHEMA_STRING }
  }

  private row(id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM cmd_tokens WHERE id = ?').get(id) as Row | undefined
  }
  private callerOf(id: string): Caller | null {
    const r = this.row(id)
    if (!r) return null
    if (r.caller_json) return JSON.parse(r.caller_json) as Caller
    return r.owner_id ? this.resolve(r.owner_id) : null
  }
  private liveTokenOfOwner(ownerId: string): { id: string; depth: number } | undefined {
    return this.db.prepare('SELECT id, depth FROM cmd_tokens WHERE owner_id = ? ORDER BY issued_at DESC LIMIT 1').get(ownerId) as { id: string; depth: number } | undefined
  }
  private stampOf(ownerId: string): { startedBy: string | null; depth: number | null } | null {
    try {
      if (ownerId.startsWith('s_')) {
        const r = this.db.prepare('SELECT cmd_started_by AS b, cmd_depth AS d FROM sessions WHERE id = ?').get(ownerId) as { b: string | null; d: number | null } | undefined
        return r ? { startedBy: r.b, depth: r.d } : null
      }
      const runId = ownerId.startsWith('st_') ? (this.db.prepare('SELECT run_id FROM run_steps WHERE id = ?').get(ownerId) as { run_id: string } | undefined)?.run_id : ownerId
      if (!runId) return null
      const r = this.db.prepare('SELECT cmd_started_by AS b, cmd_depth AS d FROM runs WHERE id = ?').get(runId) as { b: string | null; d: number | null } | undefined
      return r ? { startedBy: r.b, depth: r.d } : null
    } catch {
      return null
    }
  }
}
