import type { TranscriptItem } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { stepFailed, summarize, toThread } from '../src/lib/thread.ts'

let seq = 0
const T = '2026-12-18T18:00:00.000Z'
const it_ = (role: TranscriptItem['role'], text: string, toolName: string | null = null): TranscriptItem => ({ seq: seq++, at: T, role, text, toolName })

describe('thread', () => {
  it('folds tool runs between messages into one steps block', () => {
    const blocks = toThread([
      it_('user', 'fix it'),
      it_('tool_use', 'ls', 'Bash'),
      it_('tool_result', 'a.ts'),
      it_('tool_use', 'a.ts', 'Read'),
      it_('tool_result', '...'),
      it_('assistant', 'Found it.'),
      it_('tool_use', 'a.ts', 'Edit'),
    ])
    expect(blocks.map((b) => b.kind)).toEqual(['user', 'steps', 'text', 'steps'])
    const first = blocks[1]
    expect(first?.kind === 'steps' && first.steps.length).toBe(4)
    expect(first?.kind === 'steps' && first.summary).toBe('1 command · 1 file read')
  })

  it('marks a run with a failing result', () => {
    expect(stepFailed(it_('tool_result', 'Error: ENOENT'))).toBe(true)
    expect(stepFailed(it_('tool_result', 'npm ERR! code 1\nexit code 1'))).toBe(true)
    expect(stepFailed(it_('tool_result', 'all 12 tests passed'))).toBe(false)
    expect(stepFailed(it_('tool_use', 'Error: in a command', 'Bash'))).toBe(false)
    const b = toThread([it_('tool_use', 'pnpm test', 'Bash'), it_('tool_result', 'Error: 2 failed')])
    expect(b[0]?.kind === 'steps' && b[0].failed).toBe(true)
  })

  it('names counts in plain words', () => {
    expect(summarize([it_('tool_use', 'x', 'Bash'), it_('tool_use', 'y', 'Bash'), it_('tool_use', 'z', 'Grep'), it_('tool_use', 'w', 'Edit')])).toBe(
      '1 edit · 2 commands · 1 search',
    )
    expect(summarize([it_('system', 'compacted')])).toBe('System note')
  })

  it('drops empty agent messages', () => {
    expect(toThread([it_('assistant', '  ')])).toEqual([])
  })
})
