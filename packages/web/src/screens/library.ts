/** The Library screen's list: library.list items grouped per agent (report + its links), in sections by day. */
import type { LibraryItem } from '@principia/protocol'

export interface LibraryEntry {
  agentId: string
  agentName: string
  projectId: string
  state: LibraryItem['state']
  at: string
  report: string | null
  branch: string | null
  links: Array<{ url: string; title: string }>
}

/** items come newest first and one agent's together; the order is kept */
export function groupByAgent(items: LibraryItem[]): LibraryEntry[] {
  const out: LibraryEntry[] = []
  const byId = new Map<string, LibraryEntry>()
  for (const i of items) {
    let e = byId.get(i.agentId)
    if (!e) {
      e = { agentId: i.agentId, agentName: i.agentName, projectId: i.projectId, state: i.state, at: i.at, report: null, branch: null, links: [] }
      byId.set(i.agentId, e)
      out.push(e)
    }
    if (i.kind === 'report') {
      e.report = i.text
      e.branch = i.branch
    } else e.links.push({ url: i.url, title: i.title })
  }
  return out
}

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

/** "Today", "Yesterday", else "Mon 14 Dec" (local) */
export function dayTitle(iso: string, now: Date = new Date()): string {
  const d = new Date(iso)
  if (sameDay(d, now)) return 'Today'
  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (sameDay(d, y)) return 'Yesterday'
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })
}

export function byDay(entries: LibraryEntry[], now: Date = new Date()): Array<{ title: string; data: LibraryEntry[] }> {
  const out: Array<{ title: string; data: LibraryEntry[] }> = []
  for (const e of entries) {
    const title = dayTitle(e.at, now)
    const last = out.at(-1)
    if (last && last.title === title) last.data.push(e)
    else out.push({ title, data: [e] })
  }
  return out
}

/** the first lines of a report, for a row */
export function preview(text: string | null, lines = 3): string {
  if (!text) return ''
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, lines)
    .join('\n')
}

