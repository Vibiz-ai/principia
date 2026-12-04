/**
 * CLI-FIRST.md §6: idempotent mutations. Key (principal, request id); the same id with the same args replays the
 * recorded envelope (meta.replayed), a running one answers in_progress, other args answer request_conflict. Kept in
 * hive.db, so a retry after an app restart still replays. Rows live 7 days.
 */
import { createHash } from 'node:crypto'
import { HiveError } from '../../shared/errors'
import type { CallResult } from '../../shared/commands/types'
import type { DB } from '../db'

export type RequestStatus = 'running' | 'done' | 'failed' | 'waiting' | 'denied' | 'expired'
export interface RequestRow {
  principal: string
  requestId: string
  command: string
  argsHash: string
  status: RequestStatus
  outcome: CallResult | null
  approvalId: string | null
  createdAt: string
  finishedAt: string | null
}
/** outcomes over this are kept as a summary (the result itself is not replayed) */
export const OUTCOME_MAX = 64 * 1024
export const REQUEST_KEEP_MS = 7 * 86400_000

/** Canonical JSON (sorted keys) so { a, b } and { b, a } are the same request. */
export function canonical(v: unknown): string {
  if (v === undefined) return 'null'
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(',')}}`
}
export const argsHash = (command: string, args: unknown): string => createHash('sha256').update(`${command}\n${canonical(args)}`).digest('hex')

interface Row {
  principal: string
  request_id: string
  command: string
  args_hash: string
  status: RequestStatus
  outcome_json: string | null
  approval_id: string | null
  created_at: string
  finished_at: string | null
}
const fromRow = (r: Row): RequestRow => ({
  principal: r.principal,
  requestId: r.request_id,
  command: r.command,
  argsHash: r.args_hash,
  status: r.status,
  outcome: r.outcome_json ? (JSON.parse(r.outcome_json) as CallResult) : null,
  approvalId: r.approval_id,
  createdAt: r.created_at,
  finishedAt: r.finished_at
})

export type BeginResult = { kind: 'new' } | { kind: 'existing'; row: RequestRow }

export class Requests {
  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now
  ) {}

  /** Claims (principal, id) for this call, or returns the row already there. Throws request_conflict on other args. */
  begin(principal: string, requestId: string, command: string, hash: string, personId = 'founder'): BeginResult {
    const at = new Date(this.now()).toISOString()
    const ins = this.db
      .prepare(
        `INSERT OR IGNORE INTO cmd_requests(principal, request_id, command, args_hash, status, person_id, created_at)
         VALUES (?,?,?,?, 'running', ?, ?)`
      )
      .run(principal, requestId, command, hash, personId, at)
    if (ins.changes) return { kind: 'new' }
    const row = this.get(principal, requestId)!
    if (row.argsHash !== hash || row.command !== command) {
      throw new HiveError('request_conflict', `Request ${requestId} was already used for a different call (${row.command}). Use a new request id.`)
    }
    return { kind: 'existing', row }
  }

  finish(principal: string, requestId: string, status: RequestStatus, outcome: CallResult, approvalId?: string | null): void {
    let json = JSON.stringify(outcome)
    if (json.length > OUTCOME_MAX && outcome.ok && 'result' in outcome) {
      json = JSON.stringify({ ...outcome, result: { summary: `The result was ${json.length} bytes; it is not kept for replay.` }, meta: { ...outcome.meta, truncated: true } })
    }
    this.db
      .prepare(
        `UPDATE cmd_requests SET status = ?, outcome_json = ?, approval_id = COALESCE(?, approval_id),
          finished_at = CASE WHEN ? IN ('running','waiting') THEN NULL ELSE ? END WHERE principal = ? AND request_id = ?`
      )
      .run(status, json, approvalId ?? null, status, new Date(this.now()).toISOString(), principal, requestId)
  }

  /**
   * A refusal before anything ran (confirm_required, limit_reached): the id is given back, so the same request id can
   * be retried (`--retry-request <id> --yes`, or after an agent finishes) instead of replaying the refusal.
   */
  release(principal: string, requestId: string): void {
    this.db.prepare("DELETE FROM cmd_requests WHERE principal = ? AND request_id = ? AND status = 'running'").run(principal, requestId)
  }

  get(principal: string, requestId: string): RequestRow | null {
    const r = this.db.prepare('SELECT * FROM cmd_requests WHERE principal = ? AND request_id = ?').get(principal, requestId) as Row | undefined
    return r ? fromRow(r) : null
  }

  /** Startup: a call still `running` was cut by the quit; say so instead of answering in_progress forever. */
  failInterrupted(): number {
    const at = new Date(this.now()).toISOString()
    const rows = this.db.prepare("SELECT principal, request_id, command FROM cmd_requests WHERE status = 'running'").all() as Row[]
    for (const r of rows) {
      const outcome: CallResult = {
        ok: false,
        error: { code: 'internal', message: 'Principia quit while this ran; it may or may not have finished. Check, then retry with a new request id.' },
        meta: { command: r.command, requestId: r.request_id, caller: r.principal, schema: '' }
      }
      this.db.prepare("UPDATE cmd_requests SET status = 'failed', outcome_json = ?, finished_at = ? WHERE principal = ? AND request_id = ?").run(JSON.stringify(outcome), at, r.principal, r.request_id)
    }
    return rows.length
  }

  prune(): number {
    return this.db.prepare("DELETE FROM cmd_requests WHERE created_at < ? AND status NOT IN ('running','waiting')").run(new Date(this.now() - REQUEST_KEEP_MS).toISOString()).changes
  }
}
