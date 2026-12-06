/**
 * CLI-FIRST.md §13.3: sessions come back after Principia restarts or crashes.
 *
 * A session that was running when Principia quit (marked at quit, reason 'quit') or when it died (found still
 * 'running' at the next start, reason 'crash') is "interrupted". At the next start the wake queue brings them back with
 * the session's own Restart (the agent's conversation resumed, the terminal's scrollback kept above a divider), two at
 * a time and five seconds apart, so a crash with twenty sessions open does not start twenty CLIs at once. Order: the
 * founder's open panes first, then General's chats, then the newest. Sessions of a paused business are skipped, and
 * `principia serve restore pause` stops the queue (it stays stopped across restarts until `resume`).
 *
 * The queue is pure apart from its injected deps (tests drive it with a fake clock).
 */
import type { DB } from '../db'
import type { Id } from '../../shared/types'

export const WAKE_BATCH = 2
export const WAKE_GAP_MS = 5000
/** only sessions interrupted this recently come back (an old crash row stays as it is) */
export const WAKE_MAX_AGE_MS = 24 * 3600_000
/** at most this many come back after one start */
export const WAKE_MAX = 20
const PAUSE_KEY = 'wake_paused'
/** why task work is not brought back by the queue (its task is parked as interrupted; Retry resumes it once) */
export const TASK_NOTE = 'task work comes back through its task (Retry), not here'

export type InterruptReason = 'quit' | 'crash'
export type WakeState = 'pending' | 'resumed' | 'skipped' | 'failed'

export interface WakeCandidate {
  id: Id
  title: string
  companyId: Id | null
  adapter: string
  startedAt: string
  interruptedAt: string
  reason: InterruptReason
  /** the founder had it open on screen when Principia quit */
  open: boolean
  /** task work (sessions.task_id): it comes back through its task's Retry, never through the queue */
  taskId?: Id | null
}

export interface WakeEvent {
  at: string
  id: Id
  state: WakeState
  resumedAs?: Id | null
  note?: string | null
}

// ---------- hive.db ----------

/** Marks the live sessions as interrupted by a quit (before they are stopped); `open` = on screen. */
export function markInterruptedAtQuit(db: DB, ids: readonly { id: Id; open: boolean }[], now: Date = new Date()): number {
  const st = db.prepare("UPDATE sessions SET interrupted_at = ?, interrupted_reason = 'quit', interrupted_open = ?, wake_state = 'pending', wake_note = NULL, resumed_as = NULL WHERE id = ?")
  let n = 0
  db.transaction(() => {
    for (const s of ids) n += st.run(now.toISOString(), s.open ? 1 : 0, s.id).changes
  })()
  return n
}

/** Startup: rows still 'running' were cut off by a crash. Called by Store.recoverSessions before it ends them. */
export function markInterruptedByCrash(db: DB, now: Date = new Date(), only?: readonly Id[]): number {
  if (!only) return db.prepare("UPDATE sessions SET interrupted_at = ?, interrupted_reason = 'crash', interrupted_open = 0, wake_state = 'pending', wake_note = NULL, resumed_as = NULL WHERE status = 'running'").run(now.toISOString()).changes
  // CLI-FIRST.md §13.3: these only (the rest is held by the session daemon, or its daemon went away while the app ran)
  const st = db.prepare("UPDATE sessions SET interrupted_at = ?, interrupted_reason = 'crash', interrupted_open = 0, wake_state = 'pending', wake_note = NULL, resumed_as = NULL WHERE id = ? AND status = 'running'")
  let n = 0
  db.transaction(() => {
    for (const id of only) n += st.run(now.toISOString(), id).changes
  })()
  return n
}

interface Row {
  id: string
  title: string
  company_id: string | null
  adapter: string
  started_at: string
  interrupted_at: string
  interrupted_reason: string
  interrupted_open: number | null
  task_id?: string | null
}

/** Sessions waiting to come back, interrupted since `since`. */
export function pendingWake(db: DB, since: string): WakeCandidate[] {
  const rows = db
    .prepare(
      `SELECT id, title, company_id, adapter, started_at, interrupted_at, interrupted_reason, interrupted_open, task_id
       FROM sessions WHERE wake_state = 'pending' AND status = 'exited' AND interrupted_at >= ?`
    )
    .all(since) as Row[]
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    companyId: r.company_id,
    adapter: r.adapter ?? 'claude',
    startedAt: r.started_at,
    interruptedAt: r.interrupted_at,
    reason: r.interrupted_reason === 'quit' ? 'quit' : 'crash',
    open: r.interrupted_open === 1,
    taskId: r.task_id ?? null
  }))
}

export function setWakeState(db: DB, id: Id, state: WakeState, o: { resumedAs?: Id | null; note?: string | null } = {}): void {
  db.prepare('UPDATE sessions SET wake_state = ?, resumed_as = ?, wake_note = ? WHERE id = ?').run(state, o.resumedAs ?? null, o.note ?? null, id)
}

/**
 * A session restarted or handed off by hand (`principia chat restart`, the window, the phone) while it waited: the
 * queue must not bring it back a second time. No-op unless it is still pending.
 */
export function supersedeWake(db: DB, id: Id, by: Id | null): number {
  return db.prepare("UPDATE sessions SET wake_state = 'skipped', resumed_as = ?, wake_note = 'restarted by hand' WHERE id = ? AND wake_state = 'pending'").run(by, id).changes
}

/**
 * Just before the queue restarts a session: is it still waiting? Not when it is gone, running, no longer pending
 * (restarted by hand, dropped), or when another live session already holds its agent conversation (two processes must
 * never resume the same one). null = go ahead; otherwise why not.
 */
export function wakeBlocked(db: DB, id: Id): string | null {
  const r = db.prepare('SELECT status, wake_state, agent_session_id, task_id FROM sessions WHERE id = ?').get(id) as { status: string; wake_state: string | null; agent_session_id: string | null; task_id: string | null } | undefined
  if (!r) return 'it was removed'
  if (r.task_id) return TASK_NOTE
  if (r.wake_state !== 'pending') return 'it was already brought back'
  if (r.status !== 'exited') return 'it is running'
  if (r.agent_session_id) {
    const live = db.prepare("SELECT id FROM sessions WHERE agent_session_id = ? AND status = 'running' AND id <> ? LIMIT 1").get(r.agent_session_id, id) as { id: string } | undefined
    if (live) return `its conversation is already open in ${live.id}`
  }
  return null
}

/** Nothing interrupted before now comes back (after a restore: those rows are from the backup's time). */
export function dropPendingWake(db: DB, note: string): number {
  return db.prepare("UPDATE sessions SET wake_state = 'skipped', wake_note = ? WHERE wake_state = 'pending'").run(note).changes
}

export const wakePaused = (db: DB): boolean => (db.prepare('SELECT value FROM meta WHERE key = ?').get(PAUSE_KEY) as { value: string } | undefined)?.value === '1'
export function setWakePaused(db: DB, paused: boolean): void {
  if (paused) db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(PAUSE_KEY, '1')
  else db.prepare('DELETE FROM meta WHERE key = ?').run(PAUSE_KEY)
}

// ---------- the order (pure) ----------

/** Open panes first, then General's chats, then the newest interrupted; at most `max`. */
export function wakeOrder(cands: readonly WakeCandidate[], generalId: Id, max = WAKE_MAX): WakeCandidate[] {
  const rank = (c: WakeCandidate): number => (c.open ? 0 : c.companyId === generalId || !c.companyId ? 1 : 2)
  return [...cands]
    .sort((a, b) => rank(a) - rank(b) || (a.interruptedAt < b.interruptedAt ? 1 : a.interruptedAt > b.interruptedAt ? -1 : a.startedAt < b.startedAt ? 1 : -1))
    .slice(0, max)
}

// ---------- the queue ----------

export interface WakeDeps {
  db: DB
  generalId: Id
  /** the session's Restart; returns the new session's id */
  restart(id: Id): Id | Promise<Id>
  /** after a successful restart the interrupted row goes (as the window's Restart does) */
  remove?(id: Id): void
  companyPaused(companyId: Id | null): boolean
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  log?: { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void }
  batch?: number
  gapMs?: number
}

export interface WakeStatus {
  paused: boolean
  running: boolean
  pending: { id: Id; title: string; reason: InterruptReason; companyId: Id | null }[]
  done: WakeEvent[]
  batch: number
  gapMs: number
}

export class WakeQueue {
  private queue: WakeCandidate[] = []
  private timer: unknown = null
  private busy = false
  private readonly events: WakeEvent[] = []
  private started = false

  constructor(private readonly d: WakeDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)()
  }
  private get batch(): number {
    return this.d.batch ?? WAKE_BATCH
  }
  private get gap(): number {
    return this.d.gapMs ?? WAKE_GAP_MS
  }

  /** Startup: load what waits and begin (unless paused). */
  start(): void {
    this.started = true
    const since = new Date(this.now() - WAKE_MAX_AGE_MS).toISOString()
    const all = pendingWake(this.d.db, since)
    // task work is left to its task: the wake queue restarting it would orphan the task's run and let a Retry resume
    // the same conversation in a second process
    const order = wakeOrder(all.filter((c) => !c.taskId), this.d.generalId)
    const kept = new Set(order.map((c) => c.id))
    for (const c of all) if (!kept.has(c.id)) this.record(c.id, 'skipped', { note: c.taskId ? TASK_NOTE : `more than ${WAKE_MAX} sessions were interrupted` })
    this.queue = order
    if (this.queue.length) this.d.log?.info('wake: sessions to bring back', { count: this.queue.length, paused: this.paused() })
    this.schedule(0)
  }

  /**
   * CLI-FIRST.md §13.3: more sessions were interrupted while Principia runs (the session daemon went away): they join
   * the queue, still two at a time and five seconds apart. No-op before start (resumeSessions off).
   */
  more(): void {
    if (!this.started) return
    const since = new Date(this.now() - WAKE_MAX_AGE_MS).toISOString()
    const queued = new Set(this.queue.map((c) => c.id))
    const done = new Set(this.events.map((e) => e.id))
    const add = wakeOrder(pendingWake(this.d.db, since).filter((c) => !c.taskId && !queued.has(c.id) && !done.has(c.id)), this.d.generalId)
    if (!add.length) return
    this.queue.push(...add)
    this.d.log?.info('wake: sessions to bring back', { count: add.length, paused: this.paused() })
    this.schedule(0)
  }

  /** Quit: nothing more is brought back by this run (what is pending stays pending for the next start). */
  stop(): void {
    this.started = false
    if (this.timer !== null) (this.d.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout)))(this.timer)
    this.timer = null
    this.queue = []
  }

  paused(): boolean {
    try {
      return wakePaused(this.d.db)
    } catch {
      return false
    }
  }
  pause(): WakeStatus {
    setWakePaused(this.d.db, true)
    if (this.timer !== null) (this.d.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout)))(this.timer)
    this.timer = null
    this.d.log?.info('wake: paused', { pending: this.queue.length })
    return this.status()
  }
  resume(): WakeStatus {
    setWakePaused(this.d.db, false)
    this.d.log?.info('wake: resumed', { pending: this.queue.length })
    if (this.started) this.schedule(0)
    return this.status()
  }

  status(): WakeStatus {
    return {
      paused: this.paused(),
      running: this.busy,
      pending: this.queue.map((c) => ({ id: c.id, title: c.title, reason: c.reason, companyId: c.companyId })),
      done: [...this.events],
      batch: this.batch,
      gapMs: this.gap
    }
  }

  /** Resolves when the queue is empty or paused (tests). */
  async drain(): Promise<void> {
    while (this.queue.length && !this.paused()) await this.step()
  }

  private schedule(ms: number): void {
    if (this.timer !== null || !this.queue.length || this.paused()) return
    const set = this.d.setTimer ?? ((fn: () => void, t: number) => setTimeout(fn, t).unref?.() ?? null)
    this.timer = set(() => {
      this.timer = null
      void this.step().then(() => this.schedule(this.gap))
    }, ms)
  }

  /** One batch: up to `batch` sessions restarted together. */
  async step(): Promise<void> {
    if (this.busy || this.paused()) return
    this.busy = true
    try {
      const picked: WakeCandidate[] = []
      while (picked.length < this.batch && this.queue.length) {
        const c = this.queue.shift()!
        // re-read now: since the queue was loaded it may have been restarted by hand, handed off or removed
        let blocked: string | null
        try {
          blocked = wakeBlocked(this.d.db, c.id)
        } catch {
          blocked = null
        }
        if (blocked) {
          this.skipQuietly(c.id, blocked)
          continue
        }
        if (this.d.companyPaused(c.companyId)) {
          this.record(c.id, 'skipped', { note: 'its business is paused' })
          continue
        }
        picked.push(c)
      }
      await Promise.all(
        picked.map(async (c) => {
          try {
            const to = await this.d.restart(c.id)
            this.record(c.id, 'resumed', { resumedAs: to })
            try {
              this.d.remove?.(c.id)
            } catch {
              /* the old row stays; the new session runs */
            }
          } catch (e) {
            this.record(c.id, 'failed', { note: e instanceof Error ? e.message : String(e) })
          }
        })
      )
    } finally {
      this.busy = false
    }
  }

  /** Skipped because the row moved on: logged and shown, the row itself is left as it is now. */
  private skipQuietly(id: Id, note: string): void {
    const ev: WakeEvent = { at: new Date(this.now()).toISOString(), id, state: 'skipped', note }
    this.events.push(ev)
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200)
    this.d.log?.info('wake: skipped', { ...ev })
  }

  private record(id: Id, state: WakeState, o: { resumedAs?: Id | null; note?: string | null } = {}): void {
    const ev: WakeEvent = { at: new Date(this.now()).toISOString(), id, state, ...(o.resumedAs ? { resumedAs: o.resumedAs } : {}), ...(o.note ? { note: o.note } : {}) }
    this.events.push(ev)
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200)
    try {
      setWakeState(this.d.db, id, state, o)
    } catch {
      /* the row may be gone already (removed after its restart) */
    }
    const log = state === 'failed' ? this.d.log?.warn : this.d.log?.info
    log?.call(this.d.log, `wake: ${state}`, { ...ev })
  }
}
