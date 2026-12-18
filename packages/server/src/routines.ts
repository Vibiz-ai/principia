/**
 * Routines and the run queue.
 *
 *  - cron in the routine's own IANA zone (cron.ts: DST gaps fire at the next valid minute, repeats fire once)
 *  - exactly once: one run per (routineId, slot) (a unique index; a second insert is ignored)
 *  - missed slots (the server was down): run_once collapses them into one run; skip records one skipped run and an
 *    inbox item
 *  - overlap: skip (default) records a skipped run; queue lets at most one run wait for the running one
 *  - a global concurrency cap; each slot's run waits a random jitter (0..jitterMaxS) so 27 jobs due at 09:00 do not
 *    all start at once
 */
import { AgentLimits, newId, PrincipiaError, type Routine, type RoutineTrigger, type Run } from '@principia/protocol'
import type { Agents } from './agents.ts'
import type { Core } from './core.ts'
import { nextFire, parseCron } from './cron.ts'
import type { Inbox } from './inbox.ts'
import type { Projects } from './projects.ts'
import type { Queue } from './queue.ts'
import { toRoutine, toRun } from './rows.ts'
import { decodeCursor, encodeCursor, iso, json } from './util.ts'

export interface RoutineInput {
  projectId: string
  name: string
  prompt: string
  trigger: RoutineTrigger
  cli: Routine['cli']
  model?: string | null | undefined
  missedPolicy: Routine['missedPolicy']
  overlapPolicy: Routine['overlapPolicy']
  worktree: boolean
  limits?: Partial<AgentLimits> | undefined
  enabled: boolean
  importedFrom?: Routine['importedFrom'] | undefined
  /** v1 importer: the last time v1 fired it */
  lastRunAt?: string | null | undefined
}

/** how many past slots one tick walks at most (an every-minute job after a month offline) */
const MAX_SLOTS_PER_TICK = 50_000

export class Routines {
  private readonly core: Core
  private readonly agents: Agents
  private readonly projects: Projects
  private readonly queue: Queue
  private readonly inbox: Inbox
  private dispatching = false

  constructor(core: Core, deps: { agents: Agents; projects: Projects; queue: Queue; inbox: Inbox }) {
    this.core = core
    this.agents = deps.agents
    this.projects = deps.projects
    this.queue = deps.queue
    this.inbox = deps.inbox
    this.agents.onEnded(() => void this.dispatch(this.core.clock.now()))
    this.queue.onResume(() => void this.dispatch(this.core.clock.now()))
  }

  // ---- CRUD ----------------------------------------------------------------------------------------------------

  get(id: string): Routine {
    const r = this.core.db.get('SELECT * FROM routines WHERE id = :id AND deleted_at IS NULL', { id })
    if (!r) throw new PrincipiaError('not_found', `no routine ${id}`)
    return toRoutine(r)
  }

  list(o: { projectId?: string | undefined; enabled?: boolean | undefined }): Routine[] {
    return this.core.db
      .all('SELECT * FROM routines WHERE deleted_at IS NULL AND (:p IS NULL OR project_id = :p) AND (:e IS NULL OR enabled = :e) ORDER BY name', {
        p: o.projectId ?? null,
        e: o.enabled === undefined ? null : o.enabled ? 1 : 0,
      })
      .map(toRoutine)
  }

  /** the first slot after `after`, or an error when the cron never fires */
  private next(trigger: RoutineTrigger, after: number): number {
    const n = nextFire(parseCron(trigger.cron), trigger.tz, after)
    if (n === null) throw new PrincipiaError('invalid_args', `cron "${trigger.cron}" never fires`)
    return n
  }

  create(i: RoutineInput): Routine {
    const { db, clock } = this.core
    this.projects.assertActive(i.projectId)
    if (i.importedFrom) {
      const dup = db.get<{ id: string }>(`SELECT id FROM routines WHERE deleted_at IS NULL AND json_extract(imported_from, '$.v1ScheduleId') = :v1`, { v1: i.importedFrom.v1ScheduleId })
      if (dup) throw new PrincipiaError('conflict', `v1 schedule ${i.importedFrom.v1ScheduleId} was already imported as ${dup.id}`)
    }
    const now = clock.now()
    const next = this.next(i.trigger, now)
    const id = newId('routine', now)
    db.run(
      `INSERT INTO routines(id, project_id, name, prompt, cli, model, trigger, missed_policy, overlap_policy, worktree, limits,
         enabled, imported_from, next_run_at, last_run_at, created_at, updated_at)
       VALUES (:id, :projectId, :name, :prompt, :cli, :model, :trigger, :missed, :overlap, :worktree, :limits, :enabled,
         :importedFrom, :next, :lastRunAt, :now, :now)`,
      {
        id,
        projectId: i.projectId,
        name: i.name,
        prompt: i.prompt,
        cli: i.cli,
        model: i.model ?? null,
        trigger: json(i.trigger),
        missed: i.missedPolicy,
        overlap: i.overlapPolicy,
        worktree: i.worktree ? 1 : 0,
        limits: json(AgentLimits.parse(i.limits ?? {})),
        enabled: i.enabled ? 1 : 0,
        importedFrom: i.importedFrom ? json(i.importedFrom) : null,
        next: i.enabled ? iso(next) : null,
        lastRunAt: i.lastRunAt ?? null,
        now: iso(now),
      },
    )
    return this.publish(id)
  }

  update(id: string, p: Partial<Omit<RoutineInput, 'projectId' | 'enabled' | 'importedFrom'>>): Routine {
    const cur = this.get(id)
    const trigger = p.trigger ?? cur.trigger
    const now = this.core.clock.now()
    const next = p.trigger && cur.enabled ? iso(this.next(trigger, now)) : cur.nextRunAt
    if (p.trigger) this.next(trigger, now)
    this.core.db.run(
      `UPDATE routines SET name = :name, prompt = :prompt, cli = :cli, model = :model, trigger = :trigger, missed_policy = :missed,
         overlap_policy = :overlap, worktree = :worktree, limits = :limits, next_run_at = :next, updated_at = :now WHERE id = :id`,
      {
        id,
        name: p.name ?? cur.name,
        prompt: p.prompt ?? cur.prompt,
        cli: p.cli ?? cur.cli,
        model: p.model === undefined ? cur.model : p.model,
        trigger: json(trigger),
        missed: p.missedPolicy ?? cur.missedPolicy,
        overlap: p.overlapPolicy ?? cur.overlapPolicy,
        worktree: (p.worktree ?? cur.worktree) ? 1 : 0,
        limits: json(AgentLimits.parse({ ...cur.limits, ...(p.limits ?? {}) })),
        next,
        now: iso(now),
      },
    )
    return this.publish(id)
  }

  /** enabling starts from now: slots that passed while it was disabled are not missed runs */
  setEnabled(id: string, enabled: boolean): Routine {
    const cur = this.get(id)
    if (cur.enabled === enabled) return cur
    const now = this.core.clock.now()
    this.core.db.run('UPDATE routines SET enabled = :e, next_run_at = :next, updated_at = :now WHERE id = :id', {
      id,
      e: enabled ? 1 : 0,
      next: enabled ? iso(this.next(cur.trigger, now)) : null,
      now: iso(now),
    })
    return this.publish(id)
  }

  delete(id: string): void {
    const cur = this.core.db.get<{ deleted_at: string | null }>('SELECT deleted_at FROM routines WHERE id = :id', { id })
    if (!cur) throw new PrincipiaError('not_found', `no routine ${id}`)
    if (cur.deleted_at) return
    const now = iso(this.core.clock.now())
    this.core.db.tx(() => {
      this.core.db.run('UPDATE routines SET deleted_at = :now, enabled = 0, next_run_at = NULL WHERE id = :id', { id, now })
      this.core.db.run(`UPDATE runs SET status = 'canceled', ended_at = :now, reason = 'routine deleted' WHERE routine_id = :id AND status = 'queued'`, { id, now })
    })
    this.core.bus.publish({ type: 'routine.deleted', routineId: id })
  }

  private publish(id: string): Routine {
    const r = this.get(id)
    this.core.bus.publish({ type: 'routine.updated', routine: r })
    return r
  }

  // ---- runs ----------------------------------------------------------------------------------------------------

  getRun(id: string): Run {
    const r = this.core.db.get('SELECT * FROM runs WHERE id = :id', { id })
    if (!r) throw new PrincipiaError('not_found', `no run ${id}`)
    return toRun(r)
  }

  listRuns(o: { agentId?: string | undefined; routineId?: string | undefined; status?: Run['status'] | undefined; projectId?: string | undefined; limit: number; cursor?: string | undefined }): {
    items: Run[]
    next: string | null
  } {
    const rows = this.core.db.all(
      `SELECT r.* FROM runs r LEFT JOIN agents a ON a.id = r.agent_id LEFT JOIN routines t ON t.id = r.routine_id
       WHERE (:agentId IS NULL OR r.agent_id = :agentId) AND (:routineId IS NULL OR r.routine_id = :routineId)
         AND (:status IS NULL OR r.status = :status) AND (:after IS NULL OR r.id < :after)
         AND (:p IS NULL OR a.project_id = :p OR t.project_id = :p)
       ORDER BY r.id DESC LIMIT :limit`,
      {
        agentId: o.agentId ?? null,
        routineId: o.routineId ?? null,
        status: o.status ?? null,
        after: decodeCursor(o.cursor),
        p: o.projectId ?? null,
        limit: o.limit + 1,
      },
    )
    const items = rows.slice(0, o.limit).map(toRun)
    return { items, next: rows.length > o.limit ? encodeCursor(items.at(-1)!.id) : null }
  }

  private publishRun(id: string): Run {
    const run = this.getRun(id)
    this.core.bus.publish({ type: 'run.updated', run })
    return run
  }

  /**
   * One slot (or a manual run when slot is null) of a routine, applying the overlap policy. Returns the run made,
   * or null when this slot already has one (exactly once).
   */
  fire(routine: Routine, slot: number | null, o: { reason?: string | null; jitter: boolean }): Run | null {
    const { db, clock, config, rng } = this.core
    const now = clock.now()
    const slotIso = slot === null ? null : iso(slot)
    const id = newId('run', now)
    const made = db.tx(() => {
      if (slotIso && db.get('SELECT 1 FROM runs WHERE routine_id = :r AND slot = :slot', { r: routine.id, slot: slotIso })) return false
      const active = db.all<{ status: string }>(`SELECT status FROM runs WHERE routine_id = :r AND status IN ('queued','running')`, { r: routine.id })
      const base = { id, routineId: routine.id, slot: slotIso, now: iso(now) }
      if (active.length > 0) {
        const waiting = active.some((a) => a.status === 'queued')
        if (routine.overlapPolicy === 'skip' || waiting) {
          db.run(
            `INSERT INTO runs(id, routine_id, trigger, status, slot, queued_at, ended_at, reason) VALUES (:id, :routineId, :trigger, 'skipped', :slot, :now, :now, :reason)`,
            { ...base, trigger: slot === null ? 'manual' : 'routine', reason: waiting ? 'overlap: a run is already waiting' : 'overlap: the previous run is still going' },
          )
          return true
        }
      }
      const jitterMs = o.jitter ? Math.floor(rng() * config.jitterMaxS * 1000) : 0
      db.run(
        `INSERT INTO runs(id, routine_id, trigger, status, slot, queued_at, not_before, reason) VALUES (:id, :routineId, :trigger, 'queued', :slot, :now, :notBefore, :reason)`,
        { ...base, trigger: slot === null ? 'manual' : 'routine', notBefore: iso(Math.max(now, (slot ?? now) + jitterMs)), reason: o.reason ?? null },
      )
      db.run('UPDATE routines SET last_run_at = :now WHERE id = :r', { r: routine.id, now: iso(now) })
      return true
    })
    if (!made) return null
    return this.publishRun(id)
  }

  /** routine.run: now, outside the schedule; the overlap policy applies, the cap applies, no jitter */
  async runNow(id: string): Promise<Run> {
    const r = this.get(id)
    if (this.queue.isPaused()) throw new PrincipiaError('paused', 'the run queue is paused')
    const run = this.fire(r, null, { jitter: false })!
    await this.dispatch(this.core.clock.now())
    return this.getRun(run.id)
  }

  /** Records skipped runs for missed slots under the skip policy. */
  private skipMissed(routine: Routine, slot: number, count: number): void {
    const now = iso(this.core.clock.now())
    const id = newId('run', this.core.clock.now())
    const res = this.core.db.run(
      `INSERT OR IGNORE INTO runs(id, routine_id, trigger, status, slot, queued_at, ended_at, reason) VALUES (:id, :r, 'routine', 'skipped', :slot, :now, :now, :reason)`,
      { id, r: routine.id, slot: iso(slot), now, reason: `missed: the server was down (${count} slot${count === 1 ? '' : 's'})` },
    )
    if (res.changes) this.publishRun(id)
    this.inbox.create({
      kind: 'routine_missed',
      title: `${routine.name} missed ${count} run${count === 1 ? '' : 's'}`,
      body: `The server was down at ${iso(slot)}${count > 1 ? ` (and ${count - 1} earlier slots)` : ''}. Its missed-run policy is skip.`,
      routineId: routine.id,
    })
  }

  /** The scheduler tick: turns due slots into runs, then starts what the cap allows. */
  async tick(now: number): Promise<void> {
    const grace = this.core.config.missedGraceS * 1000
    const due = this.core.db.all(`SELECT * FROM routines WHERE enabled = 1 AND deleted_at IS NULL AND next_run_at IS NOT NULL AND next_run_at <= :now`, { now: iso(now) })
    for (const row of due) {
      const r = toRoutine(row)
      try {
        const spec = parseCron(r.trigger.cron)
        const slots: number[] = []
        let s: number | null = Date.parse(r.nextRunAt!)
        while (s !== null && s <= now && slots.length < MAX_SLOTS_PER_TICK) {
          slots.push(s)
          s = nextFire(spec, r.trigger.tz, s)
        }
        if (s !== null && s <= now) s = nextFire(spec, r.trigger.tz, now)
        const latest = slots.at(-1)!
        const onTime = now - latest <= grace
        const missedCount = onTime ? slots.length - 1 : slots.length
        if (onTime) {
          if (missedCount > 0 && r.missedPolicy === 'skip') this.skipMissed(r, slots.at(-2)!, missedCount)
          this.fire(r, latest, { jitter: true, reason: missedCount > 0 && r.missedPolicy === 'run_once' ? `${missedCount} missed slot(s) collapsed into this run` : null })
        } else if (r.missedPolicy === 'run_once') {
          this.fire(r, latest, { jitter: true, reason: `missed: the server was down; ${missedCount} slot(s) collapsed into one run` })
        } else {
          this.skipMissed(r, latest, missedCount)
        }
        this.core.db.run('UPDATE routines SET next_run_at = :next WHERE id = :id', { id: r.id, next: s === null ? null : iso(s) })
        this.publish(r.id)
      } catch (e) {
        this.core.log.error('routine tick failed', { routineId: r.id, error: e })
      }
    }
    await this.dispatch(now)
  }

  /** Starts queued runs while under the cap: oldest due first, one per routine at a time. */
  async dispatch(now: number): Promise<void> {
    if (this.dispatching) return
    this.dispatching = true
    try {
      while (!this.queue.isPaused()) {
        const st = this.queue.status()
        if (st.running >= st.cap) break
        const next = this.core.db.get<{ id: string; routine_id: string }>(
          `SELECT q.id, q.routine_id FROM runs q JOIN routines t ON t.id = q.routine_id
           WHERE q.status = 'queued' AND q.not_before <= :now AND t.deleted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM runs x WHERE x.routine_id = q.routine_id AND x.status = 'running')
           ORDER BY q.not_before, q.id LIMIT 1`,
          { now: iso(now) },
        )
        if (!next) break
        await this.startRun(next.id, next.routine_id)
      }
    } finally {
      this.dispatching = false
    }
  }

  private async startRun(runId: string, routineId: string): Promise<void> {
    const r = toRoutine(this.core.db.get('SELECT * FROM routines WHERE id = :id', { id: routineId })!)
    // claim it first so a failed launch never leaves it queued forever
    this.core.db.run(`UPDATE runs SET status = 'running', started_at = :now WHERE id = :id AND status = 'queued'`, { id: runId, now: iso(this.core.clock.now()) })
    try {
      await this.agents.launch({
        projectId: r.projectId,
        prompt: r.prompt,
        name: r.name,
        cli: r.cli,
        model: r.model,
        worktree: r.worktree ? 'new' : 'main',
        limits: r.limits,
        origin: { kind: 'routine', routineId: r.id, runId },
        trigger: 'routine',
        runId,
      })
    } catch (e) {
      const err = PrincipiaError.from(e)
      this.core.db.run(`UPDATE runs SET status = 'failed', ended_at = :now, reason = :reason WHERE id = :id AND status = 'running' AND agent_id IS NULL`, {
        id: runId,
        now: iso(this.core.clock.now()),
        reason: `could not start: ${err.message}`.slice(0, 500),
      })
      this.core.log.warn('routine run failed to start', { routineId, runId, error: err })
    }
    this.publishRun(runId)
  }
}
