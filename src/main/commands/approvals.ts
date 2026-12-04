/**
 * CLI-FIRST.md §5: ask-first approvals. An irreversible command from anyone but the founder returns "waiting for you";
 * a card (an Ask, kind 'command') appears in Needs you on the Mac and the phone. Approve runs the stored call once,
 * under the original caller and request id; deny or no answer by the timeout runs nothing and says so.
 */
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { HiveError } from '../../shared/errors'
import { parseDurationS } from '../../shared/commands/argv'
import type { ApprovalKind, Caller, CallResult } from '../../shared/commands/types'
import type { DB } from '../db'

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'failed'
export interface ApprovalRow {
  id: string
  requestId: string
  principal: string
  personId: string
  caller: Caller
  companyId: string | null
  command: string
  args: unknown
  argsRedacted: string
  kind: ApprovalKind
  summary: string
  status: ApprovalStatus
  askId: string | null
  outcome: CallResult | null
  createdAt: string
  expiresAt: string
  decidedAt: string | null
  decidedBy: string | null
  decidedVia: string | null
  /** the caller's depth, owner (session / step) and token when it asked (§8.2: approving never resets the depth) */
  depth: number | null
  ownerId: string | null
  tokenId: string | null
}
/** What callers and lists see: never the raw args. */
export type ApprovalView = Omit<ApprovalRow, 'args' | 'tokenId'>

/**
 * Approvals whose card must show the whole of what goes out in the founder's name (a public post, a customer email,
 * money): the founder approves the content itself, so it is never cut to a preview.
 */
export const FULL_CONTENT_KINDS: ReadonlySet<ApprovalKind> = new Set<ApprovalKind>(['public_post', 'customer_email', 'money'])
/**
 * Cards whose body is the whole request, never a preview: the full-content kinds, and a paired terminal's confirm
 * (§3.3: the founder sees the exact command and every argument before the one tap).
 */
export const FULL_DETAIL_KINDS: ReadonlySet<ApprovalKind> = new Set<ApprovalKind>([...FULL_CONTENT_KINDS, 'terminal'])
/** How much of a full-detail card's redacted request is kept and shown (a longer request gets no card: dispatch refuses it). */
export const FULL_ARGS_MAX = 64 * 1024
/** Other cards keep a preview of this size. */
export const PREVIEW_ARGS_MAX = 4000

/** An approval's kind from hive.db (null when there is no such approval or no table). */
export function approvalKindOf(db: DB, id: string): ApprovalKind | null {
  try {
    const r = db.prepare('SELECT kind FROM cmd_approvals WHERE id = ?').get(id) as { kind: ApprovalKind } | undefined
    return r?.kind ?? null
  } catch {
    return null
  }
}
export const CARD_PREVIEW_CHARS = 300

/**
 * The card's body (the Ask's detail, on the Mac and the phone). Full-content kinds: every field of the request, text
 * fields as written (so a 3000-character post reads as the post); others: a short preview of the redacted args.
 */
export function cardDetail(a: Pick<ApprovalView, 'kind' | 'argsRedacted'> & { command?: string }): string {
  if (!FULL_DETAIL_KINDS.has(a.kind)) return a.argsRedacted.slice(0, CARD_PREVIEW_CHARS)
  const body = fullDetail(a.argsRedacted)
  return a.kind === 'terminal' && a.command ? `principia ${a.command}\n${body}` : body
}
function fullDetail(argsRedacted: string): string {
  const a = { argsRedacted }
  let v: unknown
  try {
    v = JSON.parse(a.argsRedacted)
  } catch {
    // cut by the size cap: say so rather than show a part as if it were the whole
    return `${a.argsRedacted}\n\n[This request is too long to show here in full. Read it with: principia approval show]`
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return JSON.stringify(v, null, 2)
  return Object.entries(v as Record<string, unknown>)
    .filter(([, x]) => x !== undefined && x !== null)
    .map(([k, x]) => (typeof x === 'string' ? `${k}: ${x}` : `${k}: ${JSON.stringify(x, null, 2)}`))
    .join('\n')
}

export const APPROVAL_DEFAULT_MS = 30 * 60_000
export const APPROVAL_MIN_MS = 60_000
export const APPROVAL_MAX_MS = 24 * 3600_000

/** The card on the Mac and the phone (an Ask). */
export interface AskSink {
  open(a: ApprovalView): string | null
  close(askId: string, outcome: 'approved' | 'denied' | 'expired' | 'failed'): void
}

interface Row {
  id: string
  request_id: string
  principal: string
  person_id: string
  caller_json: string
  company_id: string | null
  command: string
  args_json: string
  args_redacted: string
  kind: ApprovalKind
  summary: string
  status: ApprovalStatus
  ask_id: string | null
  outcome_json: string | null
  created_at: string
  expires_at: string
  decided_at: string | null
  decided_by: string | null
  decided_via: string | null
  depth?: number | null
  owner_id?: string | null
  token_id?: string | null
}
const fromRow = (r: Row): ApprovalRow => ({
  id: r.id,
  requestId: r.request_id,
  principal: r.principal,
  personId: r.person_id,
  caller: JSON.parse(r.caller_json) as Caller,
  companyId: r.company_id,
  command: r.command,
  args: JSON.parse(r.args_json) as unknown,
  argsRedacted: r.args_redacted,
  kind: r.kind,
  summary: r.summary,
  status: r.status,
  askId: r.ask_id,
  outcome: r.outcome_json ? (JSON.parse(r.outcome_json) as CallResult) : null,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  decidedAt: r.decided_at,
  decidedBy: r.decided_by,
  decidedVia: r.decided_via,
  depth: r.depth ?? null,
  ownerId: r.owner_id ?? null,
  tokenId: r.token_id ?? null
})
export function viewOf(a: ApprovalRow): ApprovalView {
  const { args: _args, tokenId: _tok, ...v } = a
  void _args
  void _tok
  return v
}

export function clampTimeout(raw: number | string | undefined): number {
  // an envelope from any client may carry "1m": parse it the same way the CLI does, never fall back silently
  const seconds = raw === undefined || raw === null ? null : parseDurationS(raw)
  if (seconds === null) return APPROVAL_DEFAULT_MS
  return Math.min(APPROVAL_MAX_MS, Math.max(APPROVAL_MIN_MS, Math.round(seconds * 1000)))
}

/** Runs an approved call once (set by the command layer). */
export type ApprovedRunner = (a: ApprovalRow) => Promise<CallResult>

export class Approvals extends EventEmitter {
  private runner: ApprovedRunner | null = null
  private sink: AskSink | null = null
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now
  ) {
    super()
    this.setMaxListeners(200)
  }

  setRunner(r: ApprovedRunner): void {
    this.runner = r
  }
  setSink(s: AskSink | null): void {
    this.sink = s
  }

  create(i: {
    requestId: string
    principal: string
    caller: Caller
    companyId: string | null
    command: string
    args: unknown
    argsRedacted: string
    kind: ApprovalKind
    summary: string
    timeoutMs?: number
    depth?: number
    ownerId?: string | null
    tokenId?: string | null
  }): ApprovalRow {
    const id = `ap_${randomBytes(8).toString('hex')}`
    const now = this.now()
    this.db
      .prepare(
        `INSERT INTO cmd_approvals(id, request_id, principal, person_id, caller_json, company_id, command, args_json, args_redacted,
          kind, summary, status, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?, 'pending', ?, ?)`
      )
      .run(
        id,
        i.requestId,
        i.principal,
        i.caller.personId,
        JSON.stringify(i.caller),
        i.companyId,
        i.command,
        JSON.stringify(i.args ?? null),
        // a full-detail card keeps all of what it asks about (§5): the founder approves the whole of it
        i.argsRedacted.slice(0, FULL_DETAIL_KINDS.has(i.kind) ? FULL_ARGS_MAX : PREVIEW_ARGS_MAX),
        i.kind,
        i.summary.slice(0, 300),
        new Date(now).toISOString(),
        new Date(now + (i.timeoutMs ?? APPROVAL_DEFAULT_MS)).toISOString()
      )
    this.db.prepare('UPDATE cmd_approvals SET depth = ?, owner_id = ?, token_id = ? WHERE id = ?').run(i.depth ?? null, i.ownerId ?? null, i.tokenId ?? null, id)
    let row = this.get(id)!
    try {
      const askId = this.sink?.open(viewOf(row)) ?? null
      if (askId) {
        this.db.prepare('UPDATE cmd_approvals SET ask_id = ? WHERE id = ?').run(askId, id)
        row = this.get(id)!
      }
    } catch {
      /* the approval stands without a card: `approval list` and the phone still show it */
    }
    this.emit('changed', viewOf(row))
    return row
  }

  get(id: string): ApprovalRow | null {
    const r = this.db.prepare('SELECT * FROM cmd_approvals WHERE id = ?').get(id) as Row | undefined
    return r ? fromRow(r) : null
  }

  list(q: { status?: ApprovalStatus | 'all'; principals?: string[]; companyId?: string | null; limit?: number } = {}): ApprovalRow[] {
    const where: string[] = []
    const p: unknown[] = []
    if (q.status !== 'all') {
      where.push('status = ?')
      p.push(q.status ?? 'pending')
    }
    if (q.principals) {
      if (!q.principals.length) return []
      where.push(`principal IN (${q.principals.map(() => '?').join(',')})`)
      p.push(...q.principals)
    }
    if (q.companyId) {
      where.push('company_id = ?')
      p.push(q.companyId)
    }
    const sql = `SELECT * FROM cmd_approvals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`
    return (this.db.prepare(sql).all(...p, Math.min(q.limit ?? 500, 2000)) as Row[]).map(fromRow)
  }

  /**
   * The founder's decision. Approve -> the stored call runs once now (its outcome is kept on the approval and the
   * request); deny -> nothing runs. A decided or expired approval answers conflict.
   */
  async decide(id: string, decision: 'approve' | 'deny', via: string, by = 'founder'): Promise<ApprovalRow> {
    this.sweep()
    const a = this.get(id)
    if (!a) throw new HiveError('not_found', 'Approval not found')
    if (a.status !== 'pending') throw new HiveError('conflict', `This approval is already ${a.status}`)
    const at = new Date(this.now()).toISOString()
    const status: ApprovalStatus = decision === 'approve' ? 'approved' : 'denied'
    // claim it first: a double click never runs the call twice
    const claimed = this.db
      .prepare("UPDATE cmd_approvals SET status = ?, decided_at = ?, decided_by = ?, decided_via = ? WHERE id = ? AND status = 'pending'")
      .run(status, at, by, via, id).changes
    if (!claimed) throw new HiveError('conflict', 'This approval was just decided')
    if (decision === 'approve') {
      let outcome: CallResult
      if (!this.runner) throw new HiveError('internal', 'Approvals cannot run commands yet')
      try {
        outcome = await this.runner({ ...a, status: 'approved' })
      } catch (e) {
        const err = HiveError.from(e)
        outcome = { ok: false, error: { code: err.code, message: err.message }, meta: { command: a.command, requestId: a.requestId, caller: a.principal, schema: '' } }
      }
      this.db.prepare('UPDATE cmd_approvals SET outcome_json = ?, status = ? WHERE id = ?').run(JSON.stringify(outcome), outcome.ok ? 'approved' : 'failed', id)
    }
    const row = this.get(id)!
    if (a.askId) this.closeAsk(a.askId, row.status)
    this.emit('changed', viewOf(row))
    this.emit(`decided:${id}`, row)
    return row
  }

  /** Pending past their expiry -> expired; nothing runs. Returns the ones that expired now. */
  sweep(): ApprovalRow[] {
    const at = new Date(this.now()).toISOString()
    const due = (this.db.prepare("SELECT * FROM cmd_approvals WHERE status = 'pending' AND expires_at <= ?").all(at) as Row[]).map(fromRow)
    const out: ApprovalRow[] = []
    for (const a of due) {
      const n = this.db.prepare("UPDATE cmd_approvals SET status = 'expired', decided_at = ?, decided_via = 'timeout' WHERE id = ? AND status = 'pending'").run(at, a.id).changes
      if (!n) continue
      const row = this.get(a.id)!
      if (a.askId) this.closeAsk(a.askId, 'expired')
      this.emit('changed', viewOf(row))
      this.emit(`decided:${a.id}`, row)
      out.push(row)
    }
    return out
  }

  /** Resolves when the approval is decided or expires, or after `ms` with the row as it is. */
  waitFor(id: string, ms: number): Promise<ApprovalRow | null> {
    const cur = this.get(id)
    if (!cur || cur.status !== 'pending') return Promise.resolve(cur)
    return new Promise((resolve) => {
      const done = (row: ApprovalRow | null): void => {
        clearTimeout(t)
        this.off(`decided:${id}`, on)
        resolve(row)
      }
      const on = (row: ApprovalRow): void => done(row)
      const t = setTimeout(() => done(this.get(id)), Math.max(0, ms))
      this.on(`decided:${id}`, on)
    })
  }

  start(everyMs = 15_000): void {
    if (this.timer) return
    this.timer = setInterval(() => this.sweep(), everyMs)
    this.timer.unref?.()
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private closeAsk(askId: string, status: ApprovalStatus): void {
    try {
      this.sink?.close(askId, status === 'approved' ? 'approved' : status === 'denied' ? 'denied' : status === 'expired' ? 'expired' : 'failed')
    } catch {
      /* the card closes on its own when the app restarts */
    }
  }
}
