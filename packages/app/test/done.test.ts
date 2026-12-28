import { describe, expect, it } from 'vitest'
import { hideMarked, stillMarked } from '../src/lib/cleared.ts'
import { swipeEnd, swipeTaken } from '../src/lib/swipe.ts'

describe('dragging a row to the left', () => {
  it('leaves scrolling to the list and opens only to the left', () => {
    expect(swipeTaken(-20, 4, false)).toBe(true)
    expect(swipeTaken(-20, 18, false)).toBe(false)
    expect(swipeTaken(20, 2, false)).toBe(false)
    expect(swipeTaken(20, 2, true)).toBe(true)
    expect(swipeTaken(-4, 0, false)).toBe(false)
  })
  it('is done when dragged far or flicked, stays open halfway, and closes otherwise', () => {
    expect(swipeEnd(-220, 0, 360)).toBe('done')
    expect(swipeEnd(-80, -1.5, 360)).toBe('done')
    expect(swipeEnd(-90, 0, 360)).toBe('open')
    expect(swipeEnd(-20, 0, 360)).toBe('closed')
    expect(swipeEnd(-220, 0.8, 360)).toBe('closed')
  })
})

describe('chats marked done', () => {
  const agents = [
    { id: 'a', clearedAt: null },
    { id: 'b', clearedAt: null },
    { id: 'c', clearedAt: '2026-12-28T10:00:00.000Z' },
  ]
  const inbox = [
    { id: 'i1', agentId: 'a' },
    { id: 'i2', agentId: null },
  ] as Array<{ id: never; agentId: never }>
  it('leave the list with what they asked for, and a search still finds them', () => {
    const r = hideMarked(new Set(['a']), agents, inbox, false)
    expect(r.agents.map((x) => x.id)).toEqual(['b'])
    expect(r.inbox.map((x) => x.id)).toEqual(['i2'])
    expect(hideMarked(new Set(), agents, inbox, true).agents).toHaveLength(3)
  })
  it('keep their mark until the server agrees', () => {
    expect([...stillMarked(new Set(['a', 'c', 'i2']), agents, inbox)]).toEqual(['a', 'i2'])
    expect([...stillMarked(new Set(['i2']), agents, [])]).toEqual([])
  })
})
