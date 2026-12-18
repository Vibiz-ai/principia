import { describe, expect, it } from 'vitest'
import { Ring } from '../src/ring.ts'

describe('Ring', () => {
  it('keeps monotonic offsets and drops the oldest output past its cap', () => {
    const r = new Ring(10)
    r.append('abcdef')
    r.append('ghijkl')
    expect([r.start, r.end]).toEqual([2, 12])
    expect(r.since(0)).toEqual({ start: 2, data: 'cdefghijkl' })
    expect(r.since(8)).toEqual({ start: 8, data: 'ijkl' })
    expect(r.since(5, 3)).toEqual({ start: 5, data: 'fgh' })
    expect(r.since(99)).toEqual({ start: 12, data: '' })
    r.append('')
    expect(r.end).toBe(12)
  })
})
