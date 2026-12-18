/**
 * Approvals: tool permissions (PermissionRequest hooks), agent commands that need the owner, peer requests and
 * risky actions (presence: Face ID). Decisions are idempotent: deciding the same way again returns the approval,
 * deciding the other way is a conflict. A decided approval resolves its inbox item.
 */
import { type Approval, type ApprovalKind, newId, type PresenceProof, PrincipiaError } from '@principia/protocol'
import type { Core } from './core.ts'
import type { Devices } from './devices.ts'
import type { Inbox } from './inbox.ts'
import { toApproval } from './rows.ts'
import { decodeCursor, encodeCursor, iso } from './util.ts'

export interface NewApproval {
  kind: ApprovalKind
  risky: boolean
  agentId?: string | null
  contactId?: string | null
  cmd?: string | null
  /** already redacted */
  args?: unknown
  title: string
  detail: string
  idempotencyKey?: string | null
  ttlMs: number
  /** internal: what to run when approved (caller + full args); never returned */
  call?: unknown
  /** the caller adds its own inbox item for it (People: peer requests) */
  skipInbox?: boolean
}

type Listener = (a: Approval, call: unknown) => void

export class Approvals {
  private readonly core: Core
  private readonly inbox: Inbox
  private readonly devices: Devices
  private listeners = new Set<Listener>()
  private waiters = new Map<string, Set<(a: Approval) => void>>()

  constructor(core: Core, inbox: Inbox, devices: Devices) {
    this.core = core
    this.inbox = inbox
    this.devices = devices
  }

  create(n: NewApproval): Approval {
    const { db, bus, clock, redactor } = this.core
    return db.tx(() => {
      const now = clock.now()
      const id = newId('approval', now)
      db.run(
        `INSERT INTO approvals(id, kind, risky, status, agent_id, contact_id, cmd, args, title, detail, idempotency_key,
           requested_at, expires_at, call)
         VALUES (:id, :kind, :risky, 'pending', :agentId, :contactId, :cmd, :args, :title, :detail, :key, :at, :exp, :call)`,
        {
          id,
          kind: n.kind,
          risky: n.risky ? 1 : 0,
          agentId: n.agentId ?? null,
          contactId: n.contactId ?? null,
          cmd: n.cmd ?? null,
          args: n.args === undefined ? null : JSON.stringify(n.args),
          title: redactor.string(n.title).slice(0, 200),
          // peer requests: the untrusted text is kept whole (never cut); env values are still redacted
          detail: redactor.string(n.detail),
          key: n.idempotencyKey ?? null,
          at: iso(now),
          exp: iso(now + n.ttlMs),
          call: n.call === undefined ? null : JSON.stringify(n.call),
        },
      )
      const a = this.get(id)
      if (!n.skipInbox) this.inbox.create({
        kind: n.kind === 'peer_request' ? 'peer_request' : 'approval',
        title: a.title,
        body: a.detail,
        agentId: a.agentId,
        approvalId: a.id,
        contactId: a.contactId,
      })
      bus.publish({ type: 'approval.created', approval: a })
      return a
    })
  }

  get(id: string): Approval {
    const r = this.core.db.get('SELECT * FROM approvals WHERE id = :id', { id })
    if (!r) throw new PrincipiaError('not_found', `no approval ${id}`)
    return toApproval(r)
  }

  call(id: string): unknown {
    const r = this.core.db.get<{ call: string | null }>('SELECT call FROM approvals WHERE id = :id', { id })
    return r?.call ? JSON.parse(r.call) : null
  }

  list(o: { status?: Approval['status'][] | undefined; limit: number; cursor?: string | undefined }): { items: Approval[]; next: string | null } {
    const after = decodeCursor(o.cursor)
    const statuses = o.status && o.status.length ? JSON.stringify(o.status) : null
    const rows = this.core.db.all(
      `SELECT * FROM approvals WHERE (:statuses IS NULL OR status IN (SELECT value FROM json_each(:statuses)))
         AND (:after IS NULL OR id < :after) ORDER BY id DESC LIMIT :limit`,
      { statuses, after, limit: o.limit + 1 },
    )
    const items = rows.slice(0, o.limit).map(toApproval)
    return { items, next: rows.length > o.limit ? encodeCursor(items.at(-1)!.id) : null }
  }

  decide(id: string, decision: 'approve' | 'deny', o: { note?: string | undefined; presence?: PresenceProof | undefined; deviceId: string | null }): Approval {
    const cur = this.get(id)
    const want = decision === 'approve' ? 'approved' : 'denied'
    if (cur.status !== 'pending') {
      if (cur.status === want) return cur
      if (cur.status === 'expired') throw new PrincipiaError('approval_expired', 'this approval expired before it was decided')
      throw new PrincipiaError('conflict', `approval already ${cur.status}`)
    }
    const now = this.core.clock.now()
    if (Date.parse(cur.expiresAt) <= now) {
      this.finish(cur.id, 'expired', null, null)
      throw new PrincipiaError('approval_expired', 'this approval expired before it was decided')
    }
    let decidedBy = o.deviceId
    if (cur.risky && decision === 'approve') decidedBy = this.devices.verifyPresence(o.presence, id, decision).id
    return this.finish(cur.id, want, decidedBy, o.note ?? null)
  }

  /** Cancel a pending approval (its agent ended, the hook gave up). */
  cancel(id: string, note: string): void {
    const cur = this.get(id)
    if (cur.status === 'pending') this.finish(id, 'canceled', null, note)
  }

  private finish(id: string, status: Approval['status'], decidedBy: string | null, note: string | null): Approval {
    const { db, bus, clock } = this.core
    const a = db.tx(() => {
      db.run(`UPDATE approvals SET status = :status, decided_at = :now, decided_by = :by, note = :note WHERE id = :id AND status = 'pending'`, {
        id,
        status,
        now: iso(clock.now()),
        by: decidedBy,
        note,
      })
      this.inbox.resolveWhere({ approvalId: id })
      const out = this.get(id)
      bus.publish({ type: 'approval.updated', approval: out })
      return out
    })
    const call = this.call(id)
    for (const fn of this.listeners) {
      try {
        fn(a, call)
      } catch (e) {
        this.core.log.error('approval listener failed', { approvalId: id, error: e })
      }
    }
    const ws = this.waiters.get(id)
    if (ws) {
      this.waiters.delete(id)
      for (const w of ws) w(a)
    }
    return a
  }

  /** Called once an approval leaves pending (approved, denied, expired, canceled). */
  onDecided(fn: Listener): void {
    this.listeners.add(fn)
  }

  /** Resolves when the approval is no longer pending, or with the pending approval after timeoutMs. */
  wait(id: string, timeoutMs: number): Promise<Approval> {
    const cur = this.get(id)
    if (cur.status !== 'pending' || timeoutMs <= 0) return Promise.resolve(cur)
    return new Promise((resolve) => {
      const set = this.waiters.get(id) ?? new Set()
      this.waiters.set(id, set)
      const done = (a: Approval) => {
        clearTimeout(timer)
        set.delete(done)
        resolve(a)
      }
      const timer = setTimeout(() => {
        set.delete(done)
        resolve(this.get(id))
      }, timeoutMs)
      set.add(done)
    })
  }

  expire(now: number): void {
    const rows = this.core.db.all<{ id: string }>(`SELECT id FROM approvals WHERE status = 'pending' AND expires_at <= :now`, { now: iso(now) })
    for (const r of rows) this.finish(r.id, 'expired', null, null)
  }
}
