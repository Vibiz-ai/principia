/**
 * Sessions (past Claude Code and Codex sessions, docs/SESSIONS.md): the pure parts of the phone screens. A snippet's
 * [[hits]] as bold segments, "time ago", the filter chips as session.search args, a row's place and meta line, and
 * the key as a route segment.
 */
import type { AgentCli, SessionHit } from '@principia/protocol'

/** One piece of a snippet: hit pieces are shown bold. */
export interface Segment {
  text: string
  hit: boolean
}

/** "fix the [[login]] bug" → plain / bold / plain. An unclosed "[[" is kept as plain text. Empty pieces are dropped. */
export function snippetSegments(snippet: string): Segment[] {
  const out: Segment[] = []
  const push = (text: string, hit: boolean) => {
    if (!text) return
    const last = out[out.length - 1]
    if (last && last.hit === hit) last.text += text
    else out.push({ text, hit })
  }
  let i = 0
  while (i < snippet.length) {
    const open = snippet.indexOf('[[', i)
    if (open < 0) break
    const close = snippet.indexOf(']]', open + 2)
    if (close < 0) break
    push(snippet.slice(i, open), false)
    push(snippet.slice(open + 2, close), true)
    i = close + 2
  }
  push(snippet.slice(i), false)
  return out
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "now", "5m ago", "3h ago", "2d ago"; past two weeks the date ("Dec 3", or "Dec 3, 2025" in another year). */
export function timeAgo(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 14 * 86400) return `${Math.floor(s / 86400)}d ago`
  const d = new Date(t)
  const day = `${MONTHS[d.getMonth()]} ${d.getDate()}`
  return d.getFullYear() === new Date(now).getFullYear() ? day : `${day}, ${d.getFullYear()}`
}

/** A filter chip: everything, one CLI, or one machine. */
export type SessionFilter = { kind: 'all' } | { kind: 'cli'; cli: AgentCli } | { kind: 'machine'; machine: string }

export const ALL: SessionFilter = { kind: 'all' }

/** A stable id for a chip (React key and "is it on"). */
export function filterId(f: SessionFilter): string {
  return f.kind === 'all' ? 'all' : f.kind === 'cli' ? `cli:${f.cli}` : `machine:${f.machine}`
}

/** The chips: All, Claude, Codex, then one per machine as session.machines lists them. */
export function filterChips(machines: ReadonlyArray<{ machine: string }>): Array<{ filter: SessionFilter; label: string }> {
  const seen = new Set<string>()
  const per = machines.filter((m) => m.machine && !seen.has(m.machine) && seen.add(m.machine))
  return [
    { filter: ALL, label: 'All' },
    { filter: { kind: 'cli', cli: 'claude' }, label: 'Claude' },
    { filter: { kind: 'cli', cli: 'codex' }, label: 'Codex' },
    ...per.map((m) => ({ filter: { kind: 'machine', machine: m.machine } as SessionFilter, label: machineLabel(m.machine) })),
  ]
}

/** session.search args for the box and the chosen chip. */
export function searchArgs(query: string, f: SessionFilter, limit = 50): { query: string; limit: number; cli?: AgentCli; machine?: string } {
  const q = query.trim().replace(/\s+/g, ' ').slice(0, 500)
  return { query: q, limit, ...(f.kind === 'cli' ? { cli: f.cli } : {}), ...(f.kind === 'machine' ? { machine: f.machine } : {}) }
}

/** 'server' is the VM itself; other machines keep their own name ("Mac"). */
export function machineLabel(machine: string): string {
  return machine === 'server' ? 'Server' : machine
}

export function cliLabel(cli: AgentCli): string {
  return cli === 'claude' ? 'Claude' : 'Codex'
}

/** Where the session ran: the repo ("owner/repo" when it is a host/owner/repo path) or the last two parts of its cwd. */
export function placeOf(hit: Pick<SessionHit, 'repo' | 'cwd'>): string {
  if (hit.repo) {
    const parts = hit.repo
      .replace(/^[a-z]+:\/\//i, '')
      .replace(/\.git$/, '')
      .split(/[/:]/)
      .filter(Boolean)
    return parts.length >= 3 ? parts.slice(-2).join('/') : parts.join('/')
  }
  if (hit.cwd) {
    const parts = hit.cwd.split(/[\\/]/).filter(Boolean)
    if (!parts.length) return hit.cwd
    return parts.slice(-2).join('/')
  }
  return ''
}

/** "Mac · Claude · 3h ago · 12 turns" */
export function metaLine(hit: Pick<SessionHit, 'machine' | 'cli' | 'updatedAt' | 'turns'>, now: number = Date.now()): string {
  return [machineLabel(hit.machine), cliLabel(hit.cli), timeAgo(hit.updatedAt, now), `${hit.turns} ${hit.turns === 1 ? 'turn' : 'turns'}`].filter(Boolean).join(' · ')
}

/** The session key as one route segment (keys look like "Mac:claude:<uuid>"). */
export function keyToParam(key: string): string {
  return encodeURIComponent(key)
}

/**
 * The key back from the route param. expo-router usually hands the param decoded already; a key always holds ':'
 * (machine:cli:id), so a param without one is still encoded and is decoded once.
 */
export function keyFromParam(param: string | string[] | undefined): string {
  const raw = Array.isArray(param) ? (param[0] ?? '') : (param ?? '')
  if (raw.includes(':')) return raw
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}
