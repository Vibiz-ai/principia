import type { LibraryItem } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { byDay, dayTitle, groupByAgent, preview } from '../src/lib/library.ts'
import { splitPinned } from '../src/lib/pins.ts'

const base = (agentId: string, at: string) => ({ agentId, agentName: agentId, projectId: 'prj_1', state: 'done' as const, at })

describe('library grouping', () => {
  it('one entry per agent with its report and links, sections by day', () => {
    const now = new Date(2026, 11, 18, 12)
    const today = new Date(2026, 11, 18, 9).toISOString()
    const yesterday = new Date(2026, 11, 17, 20).toISOString()
    const older = new Date(2026, 11, 14, 8).toISOString()
    const items: LibraryItem[] = [
      { kind: 'report', ...base('a', today), text: 'Fixed it\n\nline 2\nline 3\nline 4', branch: 'principia/fix' },
      { kind: 'link', ...base('a', today), url: 'https://github.com/o/r/pull/1', title: 'PR #1 · o/r' },
      { kind: 'link', ...base('b', yesterday), url: 'https://x.dev', title: 'x.dev' },
      { kind: 'report', ...base('c', older), text: 'Old', branch: null },
    ]
    const entries = groupByAgent(items)
    expect(entries.map((e) => [e.agentId, e.report, e.links.length])).toEqual([
      ['a', 'Fixed it\n\nline 2\nline 3\nline 4', 1],
      ['b', null, 1],
      ['c', 'Old', 0],
    ])
    expect(entries[0]!.branch).toBe('principia/fix')
    expect(byDay(entries, now).map((s) => [s.title, s.data.length])).toEqual([
      ['Today', 1],
      ['Yesterday', 1],
      [dayTitle(older, now), 1],
    ])
    expect(dayTitle(older, now)).toMatch(/14 Dec/)
    expect(preview(entries[0]!.report)).toBe('Fixed it\nline 2\nline 3')
  })

  it('pinned chats go on top, newest pin first, and leave the rest', () => {
    const a = (id: string, pinnedAt: string | null) => ({ id, pinnedAt })
    const { pinned, rest } = splitPinned([a('1', null), a('2', '2026-12-18T09:00:00Z'), a('3', '2026-12-18T10:00:00Z')])
    expect(pinned.map((x) => x.id)).toEqual(['3', '2'])
    expect(rest.map((x) => x.id)).toEqual(['1'])
  })
})
