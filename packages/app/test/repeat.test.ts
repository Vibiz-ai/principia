import type { TranscriptItem } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { cronOf, describeSchedule, firstPrompt, parseTime } from '../src/lib/repeat.ts'

describe('repeat: schedule to cron', () => {
  it('builds every kind', () => {
    expect(cronOf({ kind: 'daily', hour: 9, minute: 0 })).toBe('0 9 * * *')
    expect(cronOf({ kind: 'weekdays', hour: 18, minute: 30 })).toBe('30 18 * * 1-5')
    expect(cronOf({ kind: 'weekly', day: 1, hour: 7, minute: 5 })).toBe('5 7 * * 1')
    expect(cronOf({ kind: 'weekly', day: 0, hour: 0, minute: 0 })).toBe('0 0 * * 0')
    expect(cronOf({ kind: 'hours', every: 6 })).toBe('0 */6 * * *')
    expect(cronOf({ kind: 'hours', every: 1 })).toBe('0 * * * *')
  })

  it('clamps out-of-range values', () => {
    expect(cronOf({ kind: 'daily', hour: 25, minute: -3 })).toBe('0 23 * * *')
    expect(cronOf({ kind: 'weekly', day: 9, hour: 9, minute: 61 })).toBe('59 9 * * 6')
  })

  it('says it in words', () => {
    expect(describeSchedule({ kind: 'daily', hour: 9, minute: 0 })).toBe('Every day at 9:00')
    expect(describeSchedule({ kind: 'weekdays', hour: 18, minute: 30 })).toBe('Weekdays at 18:30')
    expect(describeSchedule({ kind: 'weekly', day: 1, hour: 7, minute: 5 })).toBe('Every Monday at 7:05')
    expect(describeSchedule({ kind: 'hours', every: 4 })).toBe('Every 4 hours')
  })

  it('reads a time and the chat’s first message', () => {
    expect(parseTime('9')).toEqual({ hour: 9, minute: 0 })
    expect(parseTime('09:45')).toEqual({ hour: 9, minute: 45 })
    expect(parseTime('24:00')).toBeNull()
    expect(parseTime('9:7')).toBeNull()
    const it = (role: TranscriptItem['role'], text: string, seq: number): TranscriptItem => ({ seq, at: '2026-12-18T09:00:00.000Z', role, text, toolName: null })
    expect(firstPrompt([it('system', 'boot', 0), it('user', '  ', 1), it('user', ' Summarize the PRs ', 2), it('user', 'more', 3)])).toBe('Summarize the PRs')
    expect(firstPrompt([])).toBe('')
  })
})
