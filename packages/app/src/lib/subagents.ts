/** The subagents a Claude Code or Codex agent has at work: what the chat's strip and the home list say about them. */
import type { ChatStatus } from '@principia/link/status'
import { duration, ranFor, shortTokens } from '@principia/link/subagents'
import type { ResultOf, Subagent } from '@principia/protocol'

export type Subagents = ResultOf<'agent.subagents'>

export const POLL_MS = 3000

export const countLabel = (n: number): string => `${n} subagent${n === 1 ? '' : 's'}`

/** "claude-haiku-4-5-20251001" → "haiku-4-5" */
export const shortModel = (m: string): string => m.replace(/^claude-/, '').replace(/-\d{8}$/, '')

export const subagentStatus = (s: Pick<Subagent, 'status'>): ChatStatus => (s.status === 'running' ? 'working' : s.status)

/** How long it has run so far, or ran in all (up to its last sign of life when its end is not known). */
export const elapsed = (s: Pick<Subagent, 'status' | 'startedAt' | 'endedAt' | 'lastActivityAt'>, now: number): number =>
  Math.max(0, ranFor(s.status === 'running' ? { startedAt: s.startedAt, endedAt: null } : { startedAt: s.startedAt, endedAt: s.endedAt ?? s.lastActivityAt }, now))

/** For VoiceOver: whole minutes, so it does not change every second. */
export function spokenTime(ms: number): string {
  const min = Math.floor(ms / 60_000)
  if (min < 1) return 'less than a minute'
  const h = Math.floor(min / 60)
  const m = min % 60
  return [h ? `${h} hour${h === 1 ? '' : 's'}` : '', m ? `${m} minute${m === 1 ? '' : 's'}` : ''].filter(Boolean).join(' ')
}

/** Running first, then the latest to end. The newest is on top in both, so no row moves while it runs. */
export function sortSubagents(items: Subagent[]): Subagent[] {
  const end = (s: Subagent) => Date.parse(s.endedAt ?? s.lastActivityAt)
  return [...items].sort((a, b) => {
    const ra = a.status === 'running'
    if (ra !== (b.status === 'running')) return ra ? -1 : 1
    return ra ? Date.parse(b.startedAt) - Date.parse(a.startedAt) : end(b) - end(a)
  })
}

export interface Summary {
  status: ChatStatus
  text: string
  /** the same for VoiceOver */
  spoken: string
}

/** The strip's one line; null when the agent has had no subagents. While some run, tokens and time are theirs. */
export function summary(d: Subagents, now: number): Summary | null {
  if (d.running > 0) {
    const running = d.items.filter((s) => s.status === 'running')
    const tokens = shortTokens(running.reduce((n, s) => n + s.tokens, 0))
    const longest = Math.max(0, ...running.map((s) => elapsed(s, now)))
    return {
      status: 'working',
      text: `${countLabel(d.running)} · ${tokens} tokens · ${duration(longest)}`,
      spoken: `${countLabel(d.running)} running, ${tokens} tokens, ${spokenTime(longest)}`,
    }
  }
  if (d.total === 0) return null
  const stopped = d.items.filter((s) => s.status === 'stopped').length
  const done = Math.max(0, d.total - stopped)
  const parts = [done ? `${countLabel(done)} done` : `${countLabel(stopped)} stopped`, ...(done && stopped ? [`${stopped} stopped`] : []), `${shortTokens(d.tokens)} tokens`]
  return { status: done ? 'done' : 'stopped', text: parts.join(' · '), spoken: parts.join(', ') }
}

/** "Explore · haiku-4-5 · 4m 12s · 12.3k tokens · 5 tool uses" */
export function detailLine(s: Subagent, now: number): string {
  return [s.kind, s.model && shortModel(s.model), duration(elapsed(s, now)), ...counts(s)].filter(Boolean).join(' · ')
}

export function spokenDetail(s: Subagent, now: number): string {
  return [s.name || 'Subagent', s.status, s.kind, s.model && shortModel(s.model), spokenTime(elapsed(s, now)), ...counts(s)].filter(Boolean).join(', ')
}

const counts = (s: Subagent): string[] => [`${shortTokens(s.tokens)} tokens`, `${s.toolUses} tool use${s.toolUses === 1 ? '' : 's'}`]

/** Ask again every POLL_MS: only while something runs and somebody can see it. `said` is the agent's own count, used until the list has loaded. */
export function shouldPoll(o: { running: number | null; said: number; foreground: boolean; focused: boolean; connected: boolean; supported: boolean }): boolean {
  return o.supported && o.foreground && o.focused && o.connected && (o.running ?? o.said) > 0
}
