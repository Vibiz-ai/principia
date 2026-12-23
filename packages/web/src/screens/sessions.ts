/**
 * The Sessions screen's logic: search args from the box and the chips, the snippet's [[hits]] as segments (rendered
 * as text, never as HTML), a session's place (repo or cwd tail), time ago, and the route for a session key.
 */
import type { AgentCli, SessionHit } from '@principia/protocol'

export const SEARCH_DEBOUNCE_MS = 300
export const SEARCH_LIMIT = 50

/** One chip at a time: everything, one CLI, or one machine ('server' or a name from session.machines). */
export type SessionFilter = { kind: 'all' } | { kind: 'cli'; cli: AgentCli } | { kind: 'machine'; machine: string }

export const ALL: SessionFilter = { kind: 'all' }

export function sameFilter(a: SessionFilter, b: SessionFilter): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'cli' && b.kind === 'cli') return a.cli === b.cli
  if (a.kind === 'machine' && b.kind === 'machine') return a.machine === b.machine
  return true
}

export interface SearchArgs {
  query: string
  limit: number
  cli?: AgentCli
  machine?: string
}

export function searchArgs(query: string, filter: SessionFilter, limit: number = SEARCH_LIMIT): SearchArgs {
  const q = query.trim().replace(/\s+/g, ' ').slice(0, 500)
  return {
    query: q,
    limit,
    ...(filter.kind === 'cli' ? { cli: filter.cli } : {}),
    ...(filter.kind === 'machine' ? { machine: filter.machine } : {}),
  }
}

export const CLI_LABEL: Record<AgentCli, string> = { claude: 'Claude', codex: 'Codex' }

/** 'server' is this server's own disk; any other name is a device that sent its sessions. */
export function machineLabel(machine: string): string {
  return machine === 'server' ? 'Server' : machine
}

export interface Segment {
  text: string
  hit: boolean
}

/**
 * "fix the [[login]] bug" -> [{fix the }, {login, hit}, { bug}]. An unclosed `[[` stays as text; empty hits are
 * dropped; neighbouring plain pieces merge.
 */
export function snippetSegments(snippet: string): Segment[] {
  const out: Segment[] = []
  const push = (text: string, hit: boolean) => {
    if (!text) return
    const last = out.at(-1)
    if (last && !last.hit && !hit) last.text += text
    else out.push({ text, hit })
  }
  let i = 0
  while (i < snippet.length) {
    const open = snippet.indexOf('[[', i)
    if (open === -1) break
    const close = snippet.indexOf(']]', open + 2)
    if (close === -1) break
    push(snippet.slice(i, open), false)
    push(snippet.slice(open + 2, close), true)
    i = close + 2
  }
  push(snippet.slice(i), false)
  return out
}

/** "owner/repo" for a GitHub remote, the normalized remote otherwise, else the last two parts of the cwd. */
export function placeOf(hit: Pick<SessionHit, 'repo' | 'cwd'>): string {
  if (hit.repo) return hit.repo.replace(/^github\.com\//, '')
  if (!hit.cwd) return ''
  const parts = hit.cwd.split(/[\\/]+/).filter(Boolean)
  return parts.slice(-2).join('/') || hit.cwd
}

/** "just now", "4m ago", "3h ago", "2d ago", then the date ("14 Dec", with the year when it is not this one). */
export function timeAgo(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const s = Math.max(0, Math.round((now.getTime() - t) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`
  const d = new Date(t)
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })
}

export function turnsText(n: number): string {
  return `${n} turn${n === 1 ? '' : 's'}`
}

/** The hash route for a session: the key ("<machine>:<cli>:<id>") encoded as one path part. */
export function sessionRoute(key: string): string {
  return `sessions/${encodeURIComponent(key)}`
}

/** The key back from its route part; null when it is not a valid encoding. */
export function sessionKeyFromRoute(part: string | undefined): string | null {
  if (!part) return null
  try {
    const key = decodeURIComponent(part)
    return key || null
  } catch {
    return null
  }
}

/** session.continue's conflict names the running agent in its hint ("it is running as agent agt_…"). */
export function conflictAgentId(errorText: string | null | undefined, fallback: string | null): string | null {
  const m = errorText?.match(/\bagt_[0-9A-Za-z]+/)
  return m ? m[0] : fallback
}

/** Cmd+Enter (Mac) or Ctrl+Enter continues; plain Enter is a new line. */
export function isSubmitKey(e: { key: string; metaKey: boolean; ctrlKey: boolean; isComposing?: boolean }): boolean {
  return e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing
}
