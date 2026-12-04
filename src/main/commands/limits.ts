/**
 * CLI-FIRST.md §8.2: agents starting agents, counted per business.
 *   depth:       a token of depth 3 cannot start more work
 *   concurrency: at most 4 live sessions/runs started by agents in one business
 *   spend:       agent-started work in one business may use $20 per UTC day; past it the call becomes a `money` approval
 * Defaults can be changed in settings `commandLimits` (per business in `perCompany`).
 */
import { HiveError } from '../../shared/errors'
import type { DB } from '../db'

export interface LimitValues {
  depth: number
  concurrency: number
  spendUsdPerDay: number
}
export interface LimitSettings extends Partial<LimitValues> {
  perCompany?: Record<string, Partial<LimitValues>>
}
export const DEFAULT_LIMITS: LimitValues = { depth: 3, concurrency: 4, spendUsdPerDay: 20 }

export type LimitVerdict = { kind: 'ok' } | { kind: 'approval'; summary: string; spentUsd: number; capUsd: number }

export class Limits {
  /** money approvals granted today: business -> extra dollars allowed (UTC day key) */
  private extra = new Map<string, number>()
  /** business -> agent starts that passed the check and have not finished yet (not in the db yet) */
  private inFlight = new Map<string, number>()

  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now
  ) {}

  /** settings `commandLimits` (JSON in the settings table), merged over the defaults. */
  values(companyId: string | null): LimitValues {
    let s: LimitSettings = {}
    try {
      const r = this.db.prepare("SELECT value FROM settings WHERE key = 'commandLimits'").get() as { value: string } | undefined
      if (r) s = JSON.parse(r.value) as LimitSettings
    } catch {
      /* defaults */
    }
    const per = companyId ? (s.perCompany?.[companyId] ?? {}) : {}
    const pick = (k: keyof LimitValues): number => {
      const v = per[k] ?? s[k]
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : DEFAULT_LIMITS[k]
    }
    return { depth: pick('depth'), concurrency: pick('concurrency'), spendUsdPerDay: pick('spendUsdPerDay') }
  }

  /** settings `commandLimits` as stored (no defaults merged) */
  raw(): LimitSettings {
    try {
      const r = this.db.prepare("SELECT value FROM settings WHERE key = 'commandLimits'").get() as { value: string } | undefined
      const v = r ? (JSON.parse(r.value) as unknown) : {}
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as LimitSettings) : {}
    } catch {
      return {}
    }
  }

  /**
   * §8.2 `spend limits set` (founder): the defaults (companyId null) or one business's own. A null value drops that
   * one (the default applies again); `reset` drops all of a business's own. Returns the values that apply now.
   */
  set(companyId: string | null, patch: { [K in keyof LimitValues]?: number | null }, reset = false): LimitValues {
    const s = this.raw()
    const apply = (target: Partial<LimitValues>): Partial<LimitValues> => {
      const out: Partial<LimitValues> = { ...target }
      for (const k of ['depth', 'concurrency', 'spendUsdPerDay'] as const) {
        const v = patch[k]
        if (v === null) delete out[k]
        else if (typeof v === 'number') out[k] = v
      }
      return out
    }
    let next: LimitSettings
    if (companyId) {
      const per = { ...(s.perCompany ?? {}) }
      const mine = apply(reset ? {} : (per[companyId] ?? {}))
      if (Object.keys(mine).length) per[companyId] = mine
      else delete per[companyId]
      next = { ...s, perCompany: per }
    } else {
      const { perCompany, ...defaults } = s
      next = { ...apply(defaults), ...(perCompany ? { perCompany } : {}) }
    }
    this.db.prepare("INSERT INTO settings(key, value) VALUES ('commandLimits', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next))
    return this.values(companyId)
  }

  /** live sessions + queued/running runs that an agent started in this business */
  liveAgentStarted(companyId: string): number {
    const s = this.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE status = 'running' AND cmd_started_by IS NOT NULL AND company_id = ?").get(companyId) as { n: number }
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status IN ('queued','running') AND cmd_started_by IS NOT NULL AND company_id = ?").get(companyId) as { n: number }
    return s.n + r.n
  }

  /** dollars agent-started work in this business used today (UTC), from the live agents' costs */
  spentToday(companyId: string): number {
    const day = new Date(this.now()).toISOString().slice(0, 10)
    const r = this.db
      .prepare(
        `SELECT COALESCE(SUM(a.cost_usd), 0) AS usd FROM agents a
         WHERE a.started_at >= ? AND (
           a.session_id IN (SELECT id FROM sessions WHERE company_id = ? AND cmd_started_by IS NOT NULL)
           OR a.run_id IN (SELECT id FROM runs WHERE company_id = ? AND cmd_started_by IS NOT NULL))`
      )
      .get(`${day}T00:00:00.000Z`, companyId, companyId) as { usd: number }
    return r.usd
  }

  private dayKey(companyId: string): string {
    return `${companyId}|${new Date(this.now()).toISOString().slice(0, 10)}`
  }
  /**
   * Holds one concurrency slot from a passed check until the start is done (its row is stamped then). Taken in the same
   * synchronous step as check(), so parallel calls cannot all pass before any of them inserts. Returns the release.
   */
  reserve(companyId: string): () => void {
    this.inFlight.set(companyId, (this.inFlight.get(companyId) ?? 0) + 1)
    let done = false
    return () => {
      if (done) return
      done = true
      const n = (this.inFlight.get(companyId) ?? 1) - 1
      if (n > 0) this.inFlight.set(companyId, n)
      else this.inFlight.delete(companyId)
    }
  }

  /** The founder approved going past the cap: one more cap's worth for today. */
  grantMore(companyId: string): void {
    const k = this.dayKey(companyId)
    this.extra.set(k, (this.extra.get(k) ?? 0) + this.values(companyId).spendUsdPerDay)
  }

  /**
   * Checks before a `startsAgent` command from a non-founder caller. Throws limit_reached (depth, concurrency); returns
   * an approval verdict past the spend cap. `depth` = the caller's token depth.
   */
  check(companyId: string | null, depth: number, businessName?: string): LimitVerdict {
    const v = this.values(companyId)
    if (depth >= v.depth) throw new HiveError('limit_reached', `Work started by agents can go ${v.depth} levels deep; this one is at ${depth}. Ask the founder or finish it yourself.`)
    if (!companyId) return { kind: 'ok' }
    const live = this.liveAgentStarted(companyId) + (this.inFlight.get(companyId) ?? 0)
    if (live >= v.concurrency) throw new HiveError('limit_reached', `${live} agent-started chats or runs are already live in this business (limit ${v.concurrency}). Wait for one to finish.`)
    const spent = this.spentToday(companyId)
    const cap = v.spendUsdPerDay + (this.extra.get(this.dayKey(companyId)) ?? 0)
    if (spent >= cap) {
      return { kind: 'approval', spentUsd: spent, capUsd: cap, summary: `Agents in ${businessName ?? companyId} spent $${spent.toFixed(2)} today (limit $${cap.toFixed(0)}); allow $${v.spendUsdPerDay.toFixed(0)} more?` }
    }
    return { kind: 'ok' }
  }
}
