import type { Routine, Run } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { dayEntries } from '../src/lib/schedule.ts'

const base = { projectId: 'prj_1', prompt: 'x', cli: 'claude', model: null, missedPolicy: 'run_once', overlapPolicy: 'skip', worktree: true, importedFrom: null, avatar: null, nextRunAt: null, lastRunAt: null, createdAt: 'x', updatedAt: 'x' }
const routine = (id: string, enabled = true) =>
  ({ ...base, id, name: id, enabled, trigger: { kind: 'cron', cron: '0 * * * *', tz: 'UTC' }, limits: { wallTimeMin: 240, stuckAfterMin: 20, dailyBudgetUsd: null, memoryMaxMb: 4096 } }) as unknown as Routine
const run = (routineId: string, status: Run['status']) => ({ id: `run_${routineId}_${status}`, routineId, status }) as unknown as Run

describe('schedule day', () => {
  const day = new Date(2026, 11, 18)
  const at = (h: number, m = 0) => new Date(2026, 11, 18, h, m).toISOString()
  it('keeps only enabled routines that fire that day, from now on, earliest first, with their latest run', () => {
    const previews = new Map([
      ['a', [at(9), at(20), new Date(2026, 11, 19, 9).toISOString()]],
      ['b', [at(19, 30)]],
      ['c', [at(21)]],
      ['d', [at(8)]],
    ])
    const out = dayEntries([routine('a'), routine('b'), routine('c', false), routine('d')], previews, [run('a', 'succeeded'), run('a', 'failed')], day, new Date(2026, 11, 18, 19))
    expect(out.map((e) => e.routine.id)).toEqual(['b', 'a'])
    expect(out[1]!.times).toEqual([at(20)])
    expect(out[1]!.last?.status).toBe('succeeded')
    expect(out[0]!.last).toBeNull()
  })
})
