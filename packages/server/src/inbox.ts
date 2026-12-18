/** The inbox: the source of truth for what needs the owner. Push is only a nudge. */
import { type InboxItem, type InboxKind, newId, PrincipiaError } from '@principia/protocol'
import type { Core } from './core.ts'
import { toInbox } from './rows.ts'
import { decodeCursor, encodeCursor, iso } from './util.ts'

export interface NewInboxItem {
  kind: InboxKind
  title: string
  body: string
  agentId?: string | null
  approvalId?: string | null
  contactId?: string | null
  routineId?: string | null
}

export class Inbox {
  private readonly core: Core
  constructor(core: Core) {
    this.core = core
  }

  create(n: NewInboxItem): InboxItem {
    const { db, bus, clock, redactor } = this.core
    const item: InboxItem = {
      id: newId('inbox', clock.now()),
      kind: n.kind,
      title: redactor.string(n.title).slice(0, 200),
      body: redactor.string(n.body),
      agentId: n.agentId ?? null,
      approvalId: n.approvalId ?? null,
      contactId: n.contactId ?? null,
      routineId: n.routineId ?? null,
      createdAt: iso(clock.now()),
      readAt: null,
      resolvedAt: null,
    }
    db.run(
      `INSERT INTO inbox(id, kind, title, body, agent_id, approval_id, contact_id, routine_id, created_at)
       VALUES (:id, :kind, :title, :body, :agentId, :approvalId, :contactId, :routineId, :createdAt)`,
      { id: item.id, kind: item.kind, title: item.title, body: item.body, agentId: item.agentId, approvalId: item.approvalId, contactId: item.contactId, routineId: item.routineId, createdAt: item.createdAt },
    )
    bus.publish({ type: 'inbox.created', item })
    return item
  }

  get(id: string): InboxItem {
    const r = this.core.db.get('SELECT * FROM inbox WHERE id = :id', { id })
    if (!r) throw new PrincipiaError('not_found', `no inbox item ${id}`)
    return toInbox(r)
  }

  /** an unresolved item of this kind for this agent/routine exists (avoid repeating the same alert) */
  hasOpen(kind: InboxKind, ref: { agentId?: string; routineId?: string } = {}): boolean {
    return (
      this.core.db.get(
        `SELECT 1 FROM inbox WHERE kind = :kind AND resolved_at IS NULL
           AND (:agentId IS NULL OR agent_id = :agentId) AND (:routineId IS NULL OR routine_id = :routineId) LIMIT 1`,
        { kind, agentId: ref.agentId ?? null, routineId: ref.routineId ?? null },
      ) !== undefined
    )
  }

  list(o: { unresolvedOnly: boolean; limit: number; cursor?: string | undefined }): { items: InboxItem[]; next: string | null } {
    const after = decodeCursor(o.cursor)
    const rows = this.core.db.all(
      `SELECT * FROM inbox WHERE (:unresolved = 0 OR resolved_at IS NULL) AND (:after IS NULL OR id < :after)
       ORDER BY id DESC LIMIT :limit`,
      { unresolved: o.unresolvedOnly ? 1 : 0, after, limit: o.limit + 1 },
    )
    const items = rows.slice(0, o.limit).map(toInbox)
    return { items, next: rows.length > o.limit ? encodeCursor(items.at(-1)!.id) : null }
  }

  markRead(ids: string[]): number {
    const now = iso(this.core.clock.now())
    let n = 0
    for (const id of ids) {
      const c = this.core.db.run('UPDATE inbox SET read_at = :now WHERE id = :id AND read_at IS NULL', { id, now }).changes
      if (c) this.publishUpdated(id)
      n += c
    }
    return n
  }

  resolve(id: string, opts: { force?: boolean } = {}): InboxItem {
    const item = this.get(id)
    if (item.resolvedAt) return item
    if (item.approvalId && !opts.force) {
      const a = this.core.db.get<{ status: string }>('SELECT status FROM approvals WHERE id = :id', { id: item.approvalId })
      if (a?.status === 'pending') throw new PrincipiaError('conflict', 'this item resolves when its approval is decided', { hint: 'use approval.decide' })
    }
    this.core.db.run('UPDATE inbox SET resolved_at = :now WHERE id = :id', { id, now: iso(this.core.clock.now()) })
    return this.publishUpdated(id)
  }

  resolveWhere(where: { approvalId?: string; agentId?: string; kind?: InboxKind }): void {
    const rows = this.core.db.all<{ id: string }>(
      `SELECT id FROM inbox WHERE resolved_at IS NULL AND (:approvalId IS NULL OR approval_id = :approvalId)
         AND (:agentId IS NULL OR agent_id = :agentId) AND (:kind IS NULL OR kind = :kind)`,
      { approvalId: where.approvalId ?? null, agentId: where.agentId ?? null, kind: where.kind ?? null },
    )
    for (const r of rows) this.resolve(r.id, { force: true })
  }

  unresolvedCount(): number {
    return Number(this.core.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM inbox WHERE resolved_at IS NULL')?.n ?? 0)
  }

  private publishUpdated(id: string): InboxItem {
    const item = this.get(id)
    this.core.bus.publish({ type: 'inbox.updated', item })
    return item
  }
}
