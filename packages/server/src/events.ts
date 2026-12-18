/**
 * The event log: every event gets a server-wide monotonic seq (SQLite AUTOINCREMENT, so seqs never repeat even after
 * pruning). Clients that reconnect replay from `since`; a gap older than what is kept answers `resync`.
 */
import type { EventBody, PrincipiaEvent } from '@principia/protocol'
import type { Db } from './db.ts'
import { type Clock, iso } from './util.ts'

export const KEEP_EVENTS = 10_000
export const KEEP_EVENTS_MS = 24 * 3600_000

export class EventBus {
  private subs = new Set<(e: PrincipiaEvent) => void>()
  private readonly db: Db
  private readonly clock: Clock
  constructor(db: Db, clock: Clock) {
    this.db = db
    this.clock = clock
  }

  publish(body: EventBody): PrincipiaEvent {
    const at = iso(this.clock.now())
    const { lastInsertRowid } = this.db.run('INSERT INTO events(at, body) VALUES (:at, :body)', { at, body: JSON.stringify(body) })
    const ev: PrincipiaEvent = { seq: lastInsertRowid, at, body }
    for (const fn of this.subs) {
      try {
        fn(ev)
      } catch {
        // a subscriber's failure never stops publishing
      }
    }
    return ev
  }

  subscribe(fn: (e: PrincipiaEvent) => void): () => void {
    this.subs.add(fn)
    return () => this.subs.delete(fn)
  }

  lastSeq(): number {
    const r = this.db.get<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM events')
    const kept = r?.seq ?? 0
    const seqRow = this.db.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'events'")
    return Math.max(kept, seqRow?.seq ?? 0)
  }

  /** Events after `since`, or 'resync' when some of them were pruned already. */
  since(since: number, limit = KEEP_EVENTS): PrincipiaEvent[] | 'resync' {
    const last = this.lastSeq()
    if (since >= last) return []
    const first = this.db.get<{ seq: number | null }>('SELECT MIN(seq) AS seq FROM events')?.seq ?? null
    if (first === null || since + 1 < first) return 'resync'
    return this.db
      .all<{ seq: number; at: string; body: string }>('SELECT seq, at, body FROM events WHERE seq > :since ORDER BY seq LIMIT :limit', { since, limit })
      .map((r) => ({ seq: r.seq, at: r.at, body: JSON.parse(r.body) as EventBody }))
  }

  prune(): void {
    const cutoff = iso(this.clock.now() - KEEP_EVENTS_MS)
    this.db.run('DELETE FROM events WHERE at < :cutoff', { cutoff })
    this.db.run('DELETE FROM events WHERE seq <= (SELECT MAX(seq) FROM events) - :keep', { keep: KEEP_EVENTS })
  }
}
