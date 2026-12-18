// Copied from packages/app/src/lib (same logic as the phone); keep the two in step.
/** Which routines fire on one day, and when: the Schedule screen's list. */
import type { Routine, Run } from '@principia/protocol'

export interface DayEntry {
  routine: Routine
  /** the times it fires that day (still to come, when the day is today) */
  times: string[]
  last: Run | null
}

export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

export function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
}

/** previews: routine id → fire times from the day's start on. */
export function dayEntries(routines: Routine[], previews: Map<string, string[]>, runs: Run[], day: Date, now: Date): DayEntry[] {
  const from = Math.max(startOfDay(day).getTime(), now.getTime())
  const to = addDays(startOfDay(day), 1).getTime()
  const last = new Map<string, Run>()
  for (const r of runs) if (r.routineId && !last.has(r.routineId)) last.set(r.routineId, r)
  return routines
    .filter((r) => r.enabled)
    .map((routine) => ({
      routine,
      times: (previews.get(routine.id) ?? []).filter((t) => {
        const ms = Date.parse(t)
        return ms >= from && ms < to
      }),
      last: last.get(routine.id) ?? null,
    }))
    .filter((e) => e.times.length > 0)
    .sort((a, b) => a.times[0]!.localeCompare(b.times[0]!))
}

export function lastRuns(runs: Run[]): Map<string, Run> {
  const last = new Map<string, Run>()
  for (const r of runs) if (r.routineId && !last.has(r.routineId)) last.set(r.routineId, r)
  return last
}
