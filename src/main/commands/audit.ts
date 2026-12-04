/**
 * CLI-FIRST.md §7: one row per call with its caller. Every call from a non-UI caller (reads too; the phone records its
 * writes only, it reads to draw its views like the window), every UI write. Args are redacted and capped at 4 KiB.
 * Kept 90 days. Undo: the inverse command recorded with the call, run later by the founder as a normal call.
 */
import { randomBytes } from 'node:crypto'
import type { Caller } from '../../shared/commands/types'
import { callerLabel } from '../../shared/commands/types'
import { GENERAL_NEVER } from '../../shared/commands/access'
import type { DB } from '../db'

export type AuditOutcome = 'ok' | 'error' | 'waiting' | 'denied' | 'expired' | 'replayed'
export interface UndoSpec {
  path: string[]
  args: unknown
}
export interface AuditEntry {
  id: string
  at: string
  personId: string
  callerKind: Caller['kind']
  callerId: string
  companyId: string | null
  command: string
  channel: string | null
  args: string | null
  requestId: string | null
  outcome: AuditOutcome
  errorCode: string | null
  durationMs: number
  approvalId: string | null
  undo: UndoSpec | null
  undoneBy: string | null
}
interface Row {
  id: string
  at: string
  person_id: string
  caller_kind: Caller['kind']
  caller_id: string
  company_id: string | null
  command: string
  channel: string | null
  args_redacted: string | null
  request_id: string | null
  outcome: AuditOutcome
  error_code: string | null
  duration_ms: number
  approval_id: string | null
  undo_json: string | null
  undone_by: string | null
}
const fromRow = (r: Row): AuditEntry => ({
  id: r.id,
  at: r.at,
  personId: r.person_id,
  callerKind: r.caller_kind,
  callerId: r.caller_id,
  companyId: r.company_id,
  command: r.command,
  channel: r.channel,
  args: r.args_redacted,
  requestId: r.request_id,
  outcome: r.outcome,
  errorCode: r.error_code,
  durationMs: r.duration_ms,
  approvalId: r.approval_id,
  undo: r.undo_json ? (JSON.parse(r.undo_json) as UndoSpec) : null,
  undoneBy: r.undone_by
})

export const AUDIT_ARGS_MAX = 4096
/**
 * Channels whose requests carry secret values (keys, tokens, codes): their args are never written, only the field
 * names (§14: secret values never leave the window). Redaction alone would miss a key the vault does not hold yet.
 */
export const SECRET_ARG_CHANNELS: ReadonlySet<string> = new Set([
  'secrets:set', 'secrets:importEnv', 'cloud:providerPut', 'cloud:pair', 'cloud:githubConnect', 'connections:connectKey',
  'dashboards:install', 'dashboards:update', 'slack:connect', 'providers:claudeSignInCode', 'gateway:save', 'onboarding:key',
  'linear:checkKey', 'linear:connect', 'linear:preview', 'company:passportConnect',
  'cloud:machineCreate', 'cloud:machineOptions', 'cloud:move'
])
/**
 * Field names that hold a secret on any channel, at any depth (`token`, `botToken`, `apiKey`, `password`, …; a bare `key` is a memory or department key name, and the channels that take a secret `key` are listed above): their
 * values are never written, whatever channel carries them. The channel list above is the first line; this catches a
 * secret on a channel nobody listed yet.
 */
export const SECRET_FIELD_RE = /^(token|tokens|secret|secrets|password|passphrase|credential|credentials)$|(token|secret|password|passphrase|apikey|privatekey|credential|credentials)$/i
export const NOT_RECORDED = '[not recorded]'

function dropSecrets(v: unknown, depth: number): unknown {
  if (depth > 20 || !v || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map((x) => dropSecrets(x, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    out[k] = SECRET_FIELD_RE.test(k) && x !== null && x !== undefined && x !== '' ? NOT_RECORDED : dropSecrets(x, depth + 1)
  }
  return out
}

/**
 * What the audit (and an approval card) keeps of a request: the args with every secret-named field dropped, or only
 * the field names for secret-bearing channels.
 */
export function auditArgs(channel: string | null, args: unknown): unknown {
  if (!channel || !SECRET_ARG_CHANNELS.has(channel)) return dropSecrets(args, 0)
  return args && typeof args === 'object' ? { fields: Object.keys(args as object), values: 'not recorded' } : { values: 'not recorded' }
}

/**
 * §4: General never reaches a business's keys, memory or connections. Its view of the activity log keeps those rows'
 * headline (who, what, when, outcome) without their args or undo.
 */
export function auditForGeneral(e: AuditEntry): AuditEntry {
  const noun = e.command.split(' ')[0] ?? ''
  const hidden = GENERAL_NEVER.has(noun) || noun === 'secrets' || (noun === 'search' && e.command.split(' ')[1] === 'memory') || (!!e.channel && SECRET_ARG_CHANNELS.has(e.channel))
  return hidden ? { ...e, args: null, undo: null } : e
}
export const AUDIT_KEEP_MS = 90 * 86400_000
export const newAuditId = (): string => `au_${randomBytes(8).toString('hex')}`

export interface AuditQuery {
  companyId?: string | null
  /** callerLabel prefix ("agent:co_x") or kind */
  caller?: string
  command?: string
  since?: string
  /** only rows whose caller id is one of these (an agent sees its own calls) */
  callerIds?: string[]
  limit?: number
}

/** What `watch` hears about a recorded call (§9): never its args. */
export interface AuditNotice {
  id: string
  at: string
  companyId: string | null
  command: string
  callerKind: string
  outcome: AuditOutcome
}

export class Audit {
  private listeners = new Set<(n: AuditNotice) => void>()
  /** §9: every recorded call, as it is recorded (watch turns finished writes into `command:done` lines) */
  onRecorded(fn: (n: AuditNotice) => void): () => void {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  constructor(
    private readonly db: DB,
    private readonly redact: (s: string) => string = (s) => s,
    private readonly now: () => number = Date.now
  ) {}

  record(e: {
    id?: string
    caller: Caller
    companyId: string | null
    command: string
    channel: string | null
    args: unknown
    requestId: string | null
    outcome: AuditOutcome
    errorCode?: string | null
    durationMs: number
    approvalId?: string | null
    undo?: UndoSpec | null
  }): string {
    const id = e.id ?? newAuditId()
    let args: string | null = null
    if (e.args !== undefined) {
      try {
        args = this.redact(JSON.stringify(auditArgs(e.channel, e.args)) ?? 'null')
      } catch {
        args = '[unserializable]'
      }
      if (args.length > AUDIT_ARGS_MAX) args = `${args.slice(0, AUDIT_ARGS_MAX)}…`
    }
    this.db
      .prepare(
        `INSERT INTO cmd_audit(id, at, person_id, caller_kind, caller_id, company_id, command, channel, args_redacted, request_id,
          outcome, error_code, duration_ms, approval_id, undo_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        new Date(this.now()).toISOString(),
        e.caller.personId,
        e.caller.kind,
        callerLabel(e.caller),
        e.companyId,
        e.command,
        e.channel,
        args,
        e.requestId,
        e.outcome,
        e.errorCode ?? null,
        Math.max(0, Math.round(e.durationMs)),
        e.approvalId ?? null,
        e.undo ? JSON.stringify(e.undo) : null
      )
    if (this.listeners.size) {
      const n: AuditNotice = { id, at: new Date(this.now()).toISOString(), companyId: e.companyId, command: e.command, callerKind: e.caller.kind, outcome: e.outcome }
      for (const fn of this.listeners) {
        try {
          fn(n)
        } catch {
          /* a listener never breaks the record */
        }
      }
    }
    return id
  }

  get(id: string): AuditEntry | null {
    const r = this.db.prepare('SELECT * FROM cmd_audit WHERE id = ?').get(id) as Row | undefined
    return r ? fromRow(r) : null
  }

  list(q: AuditQuery = {}): AuditEntry[] {
    const where: string[] = []
    const p: unknown[] = []
    if (q.companyId) {
      where.push('company_id = ?')
      p.push(q.companyId)
    }
    if (q.caller) {
      where.push('(caller_id LIKE ? OR caller_kind = ?)')
      p.push(`${q.caller}%`, q.caller)
    }
    if (q.command) {
      where.push('command LIKE ?')
      p.push(`${q.command}%`)
    }
    if (q.since) {
      where.push('at >= ?')
      p.push(q.since)
    }
    if (q.callerIds) {
      if (!q.callerIds.length) return []
      where.push(`caller_id IN (${q.callerIds.map(() => '?').join(',')})`)
      p.push(...q.callerIds)
    }
    const sql = `SELECT * FROM cmd_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, rowid DESC LIMIT ?`
    return (this.db.prepare(sql).all(...p, Math.min(q.limit ?? 1000, 5000)) as Row[]).map(fromRow)
  }

  markUndone(id: string, by: string): void {
    this.db.prepare('UPDATE cmd_audit SET undone_by = ? WHERE id = ?').run(by, id)
  }

  prune(): number {
    return this.db.prepare('DELETE FROM cmd_audit WHERE at < ?').run(new Date(this.now() - AUDIT_KEEP_MS).toISOString()).changes
  }
}
