/** How the clients say what the CLI's subagents cost and how long they run. */
import type { Subagent } from '@principia/protocol'

/** 950 → "950", 12_340 → "12.3k", 1_250_000 → "1.3M" */
export function shortTokens(n: number): string {
  if (n < 1000) return String(n)
  const [v, unit] = n < 999_500 ? [n / 1000, 'k'] : [n / 1_000_000, 'M']
  return `${v < 99.95 ? v.toFixed(1).replace(/\.0$/, '') : Math.round(v)}${unit}`
}

/** "8s", "4m 12s", "1h 05m" */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}

export const ranFor = (s: Pick<Subagent, 'startedAt' | 'endedAt'>, now: number): number => (s.endedAt ? Date.parse(s.endedAt) : now) - Date.parse(s.startedAt)
