/**
 * The Library: what agents produced, derived from what principiad already keeps (no storage of its own).
 * Finished agents (done / failed), newest first by ended_at (indexed); for each, its report and the links found in
 * the report and its last assistant messages (pull requests, issues, pages), deduped, with a title guess.
 * Changed files are not listed: principiad does not track worktree diffs; a report shows its worktree's branch.
 */
import type { LibraryItem } from '@principia/protocol'
import type { Core } from './core.ts'
import { decodeCursor, encodeCursor } from './util.ts'

/** how many of an agent's last assistant messages are searched for links */
const LAST_MESSAGES = 3
/** at most this many links per agent */
const MAX_LINKS = 12

const URL_RE = /https?:\/\/[^\s<>"'`\]\[{}|\\^]+/g
const MD_LINK_RE = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g

/** trailing punctuation that ends a sentence, not the URL (a closing paren only when it has no opening one) */
function trimUrl(u: string): string {
  let out = u
  for (;;) {
    const last = out.at(-1)
    if (!last) return out
    if ('.,;:!?\'"*_~'.includes(last)) out = out.slice(0, -1)
    else if (last === ')' && (out.match(/\(/g)?.length ?? 0) < (out.match(/\)/g)?.length ?? 0)) out = out.slice(0, -1)
    else return out
  }
}

/** A short title for a link: "PR #12 · owner/repo", "Issue #3 · owner/repo", else host + path. */
export function titleOf(url: string): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return url
  }
  const host = u.hostname.replace(/^www\./, '')
  const parts = u.pathname.split('/').filter(Boolean)
  if (host === 'github.com' && parts.length >= 4) {
    const repo = `${parts[0]}/${parts[1]}`
    if (parts[2] === 'pull' && /^\d+$/.test(parts[3]!)) return `PR #${parts[3]} · ${repo}`
    if (parts[2] === 'issues' && /^\d+$/.test(parts[3]!)) return `Issue #${parts[3]} · ${repo}`
    if (parts[2] === 'commit') return `Commit ${parts[3]!.slice(0, 7)} · ${repo}`
  }
  if (host === 'github.com' && parts.length === 2) return `${parts[0]}/${parts[1]}`
  if (host === 'gitlab.com' && parts.includes('merge_requests')) {
    const i = parts.indexOf('merge_requests')
    return `MR !${parts[i + 1] ?? ''} · ${parts.slice(0, Math.max(0, i - 1)).join('/')}`
  }
  const path = parts.join('/')
  const short = path.length > 40 ? `${path.slice(0, 39)}…` : path
  return short ? `${host}/${short}` : host
}

/**
 * The http(s) links in some texts, first seen first, each once (a trailing slash or #fragment does not make a new
 * one). A markdown link's text is its title.
 */
export function extractLinks(texts: string[], max = MAX_LINKS): Array<{ url: string; title: string }> {
  const out: Array<{ url: string; title: string }> = []
  const seen = new Set<string>()
  const key = (u: string) => u.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()
  for (const text of texts) {
    const named = new Map<string, string>()
    for (const m of text.matchAll(MD_LINK_RE)) named.set(trimUrl(m[2]!), m[1]!.trim())
    for (const m of text.matchAll(URL_RE)) {
      const url = trimUrl(m[0])
      try {
        new URL(url)
      } catch {
        continue
      }
      const k = key(url)
      if (seen.has(k) || url.length > 2000) continue
      seen.add(k)
      const name = named.get(url)
      out.push({ url, title: name && name !== url ? name : titleOf(url) })
      if (out.length >= max) return out
    }
  }
  return out
}

export class Library {
  private readonly core: Core
  constructor(core: Core) {
    this.core = core
  }

  list(o: { projectId?: string | undefined; limit: number; before?: string | undefined }): { items: LibraryItem[]; next: string | null } {
    const { db } = this.core
    // (+a.state: the walk goes down agents_ended in order; the state index would sort every finished agent first)
    const cur = decodeCursor(o.before)
    const [beforeAt, beforeId] = cur ? (cur.split('|') as [string, string | undefined]) : [null, undefined]
    const rows = db.all<{ id: string; name: string; project_id: string; state: string; report: string | null; ended_at: string; branch: string | null }>(
      `SELECT a.id, a.name, a.project_id, a.state, a.report, a.ended_at, w.branch
       FROM agents a LEFT JOIN worktrees w ON w.id = a.worktree_id
       WHERE a.ended_at IS NOT NULL AND +a.state IN ('done', 'failed') AND (:p IS NULL OR a.project_id = :p)
         AND (:p IS NOT NULL OR a.project_id NOT IN (SELECT id FROM projects WHERE archived_at IS NOT NULL))
         AND (:beforeAt IS NULL OR a.ended_at < :beforeAt OR (a.ended_at = :beforeAt AND a.id < :beforeId))
       ORDER BY a.ended_at DESC, a.id DESC LIMIT :limit`,
      { p: o.projectId ?? null, beforeAt, beforeId: beforeId ?? '', limit: o.limit + 1 },
    )
    const page = rows.slice(0, o.limit)
    const items: LibraryItem[] = []
    for (const r of page) {
      const base = { agentId: r.id, agentName: r.name, projectId: r.project_id, state: r.state as LibraryItem['state'], at: r.ended_at }
      const said = db
        .all<{ text: string }>(`SELECT text FROM transcript WHERE agent_id = :id AND role = 'assistant' ORDER BY seq DESC LIMIT ${LAST_MESSAGES}`, { id: r.id })
        .map((t) => t.text)
      if (r.report) items.push({ kind: 'report', ...base, text: r.report, branch: r.branch })
      for (const l of extractLinks([r.report ?? '', ...said])) items.push({ kind: 'link', ...base, url: l.url, title: l.title })
    }
    const last = page.at(-1)
    return { items, next: rows.length > o.limit && last ? encodeCursor(`${last.ended_at}|${last.id}`) : null }
  }
}
