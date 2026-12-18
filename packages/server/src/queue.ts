/**
 * The run queue's state. Paused by hand, or by a detected login-expired / usage-limit (then it resumes on its own
 * at resumeAt). While paused nothing new starts; running agents continue.
 */
import type { QueueState } from '@principia/protocol'
import type { Core } from './core.ts'
import { iso } from './util.ts'

type Reason = NonNullable<QueueState['reason']>
interface Stored {
  paused: boolean
  reason: Reason | null
  resumeAt: string | null
}

export class Queue {
  private readonly core: Core
  private resumeListeners = new Set<(reason: Reason | null) => void>()
  constructor(core: Core) {
    this.core = core
  }

  private stored(): Stored {
    const raw = this.core.db.meta('queue')
    return raw ? (JSON.parse(raw) as Stored) : { paused: false, reason: null, resumeAt: null }
  }

  status(): QueueState {
    const s = this.stored()
    const count = (status: string) =>
      Number(this.core.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM runs WHERE status = :status AND routine_id IS NOT NULL', { status })?.n ?? 0)
    return { paused: s.paused, reason: s.reason, resumeAt: s.resumeAt, running: count('running'), queued: count('queued'), cap: this.core.config.queueCap }
  }

  isPaused(): boolean {
    return this.stored().paused
  }

  pause(reason: Reason, resumeAt: number | null = null): QueueState {
    const cur = this.stored()
    // a manual pause is not overridden by an automatic one; a later reset time wins
    if (cur.paused && cur.reason === 'manual' && reason !== 'manual') return this.status()
    const resume = resumeAt === null ? null : iso(resumeAt)
    const next: Stored = { paused: true, reason, resumeAt: cur.paused && cur.reason === reason && cur.resumeAt && resume && cur.resumeAt > resume ? cur.resumeAt : resume }
    this.core.db.setMeta('queue', JSON.stringify(next))
    const st = this.status()
    this.core.bus.publish({ type: 'queue.updated', queue: st })
    this.core.log.warn('queue paused', { reason, resumeAt: next.resumeAt })
    return st
  }

  resume(): QueueState {
    const cur = this.stored()
    this.core.db.setMeta('queue', JSON.stringify({ paused: false, reason: null, resumeAt: null } satisfies Stored))
    const st = this.status()
    this.core.bus.publish({ type: 'queue.updated', queue: st })
    if (cur.paused) for (const fn of this.resumeListeners) fn(cur.reason)
    return st
  }

  onResume(fn: (reason: Reason | null) => void): void {
    this.resumeListeners.add(fn)
  }

  /** resume on its own once the reset time passed */
  tick(now: number): void {
    const s = this.stored()
    if (s.paused && s.resumeAt && Date.parse(s.resumeAt) <= now) {
      this.core.log.info('queue resumes after reset', { reason: s.reason })
      this.resume()
    }
  }

  publish(): void {
    this.core.bus.publish({ type: 'queue.updated', queue: this.status() })
  }
}
