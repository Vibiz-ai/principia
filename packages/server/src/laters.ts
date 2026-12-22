/**
 * Messages for later (agent.later): at its time a message is delivered exactly like agent.send (typed in when the
 * agent waits, queued while it works, the agent resumed when it ended). What cannot be delivered becomes an inbox item
 * that says why.
 *
 *  - durable: pending messages live in the `laters` table; on start the ones whose time passed while principiad was
 *    down fire once, and one in `sending` when it died is marked failed (it may or may not have gone in)
 *  - on time: a timer is armed for the soonest one; every scheduler tick also looks (the timer is only a shortcut)
 *  - once: a message is claimed (pending -> sending) in one UPDATE before it is delivered
 *  - a session daemon that is not up yet is waited for a few minutes before the message counts as undeliverable
 */
import { type Later, newId, PrincipiaError } from '@principia/protocol'
import type { Agents } from './agents.ts'
import type { Core } from './core.ts'
import type { Inbox } from './inbox.ts'
import { toLater } from './rows.ts'
import { iso } from './util.ts'

/** how long past its time a message keeps waiting for the session daemon (unavailable) before it fails */
export const LATER_RETRY_GRACE_MS = 10 * 60_000
/** a time this far in the past is refused (a clock far off on the client); a little in the past just fires now */
const PAST_TOLERANCE_MS = 5 * 60_000
/** how often a message waiting for the session daemon is tried again */
const RETRY_EVERY_MS = 15_000
/** setTimeout's ceiling (~24.8 days); a later one is re-armed when this fires */
const MAX_TIMER_MS = 2 ** 31 - 1

export class Laters {
  private readonly core: Core
  private readonly agents: Agents
  private readonly inbox: Inbox
  private timer: NodeJS.Timeout | null = null
  private firing: Promise<void> | null = null
  private stopped = false

  constructor(core: Core, deps: { agents: Agents; inbox: Inbox }) {
    this.core = core
    this.agents = deps.agents
    this.inbox = deps.inbox
  }

  get(id: string): Later {
    const r = this.core.db.get('SELECT * FROM laters WHERE id = :id', { id })
    if (!r) throw new PrincipiaError('not_found', `no message for later ${id}`)
    return toLater(r)
  }

  create(agentId: string, at: string, text: string): Later {
    const agent = this.agents.get(agentId)
    const now = this.core.clock.now()
    const when = Date.parse(at)
    if (when < now - PAST_TOLERANCE_MS) throw new PrincipiaError('invalid_args', `that time (${at}) has passed`, { hint: 'pick a time from now on' })
    if (agent.sandboxed) throw new PrincipiaError('forbidden', 'a sandboxed agent (a coworker’s request) takes no messages for later')
    const id = newId('later', now)
    this.core.db.run(
      `INSERT INTO laters(id, agent_id, text, at, status, created_at) VALUES (:id, :agentId, :text, :at, 'pending', :now)`,
      { id, agentId, text, at: iso(when), now: iso(now) },
    )
    const out = this.publish(id)
    this.arm()
    return out
  }

  list(o: { agentId?: string | undefined; pendingOnly: boolean; limit: number }): Later[] {
    return this.core.db
      .all(
        `SELECT * FROM laters WHERE (:agentId IS NULL OR agent_id = :agentId) AND (:pending = 0 OR status IN ('pending','sending'))
         ORDER BY CASE WHEN status IN ('pending','sending') THEN 0 ELSE 1 END, at LIMIT :limit`,
        { agentId: o.agentId ?? null, pending: o.pendingOnly ? 1 : 0, limit: o.limit },
      )
      .map(toLater)
  }

  cancel(id: string): Later {
    const cur = this.get(id)
    if (cur.status === 'canceled') return cur
    if (cur.status !== 'pending') throw new PrincipiaError('conflict', `this message was already ${cur.status === 'sending' ? 'being sent' : cur.status}`)
    const changed = this.core.db.run(`UPDATE laters SET status = 'canceled', done_at = :now WHERE id = :id AND status = 'pending'`, {
      id,
      now: iso(this.core.clock.now()),
    }).changes
    if (!changed) return this.cancel(id)
    const out = this.publish(id)
    this.arm()
    return out
  }

  /** On start: a message caught mid-delivery is marked failed; the ones whose time passed fire once; the timer is armed. */
  async start(): Promise<void> {
    this.stopped = false
    const caught = this.core.db.all<{ id: string }>(`SELECT id FROM laters WHERE status = 'sending'`)
    for (const { id } of caught) {
      this.finish(id, { status: 'failed', error: 'the server restarted while it was being sent; it may or may not have reached the agent' })
    }
    await this.tick(this.core.clock.now())
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** Delivers every pending message whose time has come (one pass at a time), then arms the timer for the next. */
  async tick(now: number): Promise<void> {
    if (this.firing) return this.firing
    const run = async (): Promise<void> => {
      const due = this.core.db.all<{ id: string }>(`SELECT id FROM laters WHERE status = 'pending' AND at <= :now ORDER BY at, id`, { now: iso(now) })
      for (const { id } of due) await this.fire(id, now)
    }
    const p = run()
    this.firing = p
    try {
      await p
    } finally {
      if (this.firing === p) this.firing = null
    }
    this.arm()
  }

  private async fire(id: string, now: number): Promise<void> {
    const claimed = this.core.db.run(`UPDATE laters SET status = 'sending' WHERE id = :id AND status = 'pending'`, { id }).changes
    if (!claimed) return
    const l = this.get(id)
    try {
      const r = await this.agents.send(l.agentId, l.text, null)
      this.finish(id, { status: 'sent', delivery: r.delivery })
    } catch (e) {
      const err = PrincipiaError.from(e)
      // the session daemon is not up yet (a restart): wait for it a little before giving up
      if (err.code === 'unavailable' && now < Date.parse(l.at) + LATER_RETRY_GRACE_MS) {
        this.core.db.run(`UPDATE laters SET status = 'pending', error = :error WHERE id = :id AND status = 'sending'`, { id, error: err.message })
        return
      }
      this.core.log.warn('a message for later could not be delivered', { laterId: id, agentId: l.agentId, error: err.message })
      this.finish(id, { status: 'failed', error: err.message })
    }
  }

  private finish(id: string, p: { status: 'sent'; delivery: Later['delivery'] } | { status: 'failed'; error: string }): void {
    this.core.db.run(`UPDATE laters SET status = :status, delivery = :delivery, error = :error, done_at = :now WHERE id = :id`, {
      id,
      status: p.status,
      delivery: p.status === 'sent' ? p.delivery : null,
      error: p.status === 'failed' ? p.error : null,
      now: iso(this.core.clock.now()),
    })
    const l = this.publish(id)
    if (p.status === 'failed') {
      const name = this.agentName(l.agentId)
      const preview = l.text.length > 300 ? `${l.text.slice(0, 300)}…` : l.text
      this.inbox.create({
        kind: 'info',
        title: `Message for later to ${name} was not sent`,
        body: `Why: ${p.error}\n\nThe message (due ${l.at}):\n${preview}`,
        agentId: l.agentId,
      })
    }
  }

  private agentName(agentId: string): string {
    try {
      return this.agents.get(agentId).name
    } catch {
      return agentId
    }
  }

  /** a timer for the soonest pending message (ticks catch anything it misses) */
  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.stopped) return
    const next = this.core.db.get<{ at: string; error: string | null }>(`SELECT at, error FROM laters WHERE status = 'pending' ORDER BY at LIMIT 1`)
    if (!next) return
    // one waiting for the session daemon is tried again in a while, not in a loop
    const delay = Math.min(MAX_TIMER_MS, Math.max(next.error ? RETRY_EVERY_MS : 0, Date.parse(next.at) - this.core.clock.now()))
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick(this.core.clock.now()).catch((e) => this.core.log.error('later tick failed', { error: e }))
    }, delay)
    this.timer.unref()
  }

  private publish(id: string): Later {
    const l = this.get(id)
    this.core.bus.publish({ type: 'later.updated', later: l })
    return l
  }
}
