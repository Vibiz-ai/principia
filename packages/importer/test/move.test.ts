import { newId, Routine } from '@principia/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { disableV1Schedule, MoveError, moveRoutine, v1DisableArgv, type MovePorts } from '../src/index.ts'
import { readV1ScheduleState } from '../src/v1.ts'
import { makeFixture, type Fixture } from './fixture.ts'

let fx: Fixture
beforeEach(() => {
  fx = makeFixture()
})
afterEach(() => fx.cleanup())

const NOW = new Date('2026-03-01T12:00:00.000Z')
const PROJECT = newId('project', NOW.getTime())

/** An in-memory v2 routine store; disableInV1 plays v1's CLI by flipping the flag the way schedules:setEnabled does. */
function fakePorts(o: { v1Fails?: boolean; v1Lies?: boolean } = {}) {
  const routines = new Map<string, Routine>()
  const calls: string[] = []
  const ports: MovePorts = {
    now: () => NOW,
    async findImported(id) {
      return [...routines.values()].find((r) => r.importedFrom?.v1ScheduleId === id) ?? null
    },
    async createRoutine(input) {
      calls.push('create')
      const ts = NOW.toISOString()
      const r = Routine.parse({
        id: newId('routine', NOW.getTime()),
        projectId: input.projectId,
        name: input.name,
        prompt: input.prompt,
        cli: input.cli,
        model: input.model ?? null,
        trigger: input.trigger,
        missedPolicy: input.missedPolicy,
        overlapPolicy: input.overlapPolicy,
        worktree: input.worktree,
        limits: { wallTimeMin: 240, stuckAfterMin: 20, dailyBudgetUsd: null, memoryMaxMb: 4096, ...input.limits },
        enabled: input.enabled,
        importedFrom: input.importedFrom,
        avatar: null,
        nextRunAt: null,
        lastRunAt: input.lastRunAt,
        createdAt: ts,
        updatedAt: ts,
      })
      routines.set(r.id, r)
      return r
    },
    async setRoutineEnabled(id, enabled) {
      calls.push(`v2:${enabled ? 'on' : 'off'}`)
      const r = { ...routines.get(id)!, enabled }
      routines.set(id, r)
      return r
    },
    async disableInV1(id) {
      calls.push('v1:off')
      if (o.v1Fails) throw new Error('v1 not reachable')
      if (!o.v1Lies) fx.v1Write(`UPDATE schedules SET enabled = 0 WHERE id = ?`, id)
    },
  }
  return { ports, routines, calls }
}

describe('moveRoutine', () => {
  it('enables it in v2, then disables it in v1, carrying the last fire', async () => {
    const { ports, calls } = fakePorts()
    const res = await moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_prompt', projectId: PROJECT }, ports)
    expect(res.v1Disabled).toBe(true)
    expect(res.routine).toMatchObject({ enabled: true, projectId: PROJECT, lastRunAt: '2026-02-27T08:00:00.000Z', importedFrom: { v1ScheduleId: 'sc_prompt' } })
    expect(res.routine.trigger).toEqual({ kind: 'cron', cron: '0 9 * * 1-5', tz: 'Europe/Rome' })
    expect(calls).toEqual(['create', 'v1:off'])
    expect(readV1ScheduleState(fx.path, 'sc_prompt')!.enabled).toBe(false)
  })

  it('is idempotent: a repeat does not create a second routine', async () => {
    const { ports, routines, calls } = fakePorts()
    await moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_prompt', projectId: PROJECT }, ports)
    const again = await moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_prompt', projectId: PROJECT }, ports)
    expect(routines.size).toBe(1)
    expect(again.routine.enabled).toBe(true)
    expect(calls).toEqual(['create', 'v1:off'])
  })

  it('disables the v2 routine again when v1 cannot be disabled, and a retry finishes the move', async () => {
    const failing = fakePorts({ v1Fails: true })
    const err = await moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_prompt', projectId: PROJECT }, failing.ports).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MoveError)
    expect((err as MoveError).code).toBe('v1_disable_failed')
    expect([...failing.routines.values()][0]!.enabled).toBe(false)
    expect(readV1ScheduleState(fx.path, 'sc_prompt')!.enabled).toBe(true)

    // retry with v1 reachable: reuses the routine, turns it back on, disables v1
    const ok = fakePorts()
    for (const [k, v] of failing.routines) ok.routines.set(k, v)
    const res = await moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_prompt', projectId: PROJECT }, ok.ports)
    expect(ok.calls).toEqual(['v2:on', 'v1:off'])
    expect(res.routine.enabled).toBe(true)
    expect(ok.routines.size).toBe(1)
  })

  it('checks hive.db afterwards and does not trust the CLI blindly', async () => {
    const { ports, routines } = fakePorts({ v1Lies: true })
    await expect(moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_prompt', projectId: PROJECT }, ports)).rejects.toMatchObject({ code: 'v1_disable_failed' })
    expect([...routines.values()][0]!.enabled).toBe(false)
  })

  it('refuses to move a routine right before v1 fires it', async () => {
    const { ports, calls } = fakePorts()
    const near = { ...ports, now: () => new Date('2026-03-02T07:59:00.000Z') }
    await expect(moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_prompt', projectId: PROJECT }, near)).rejects.toMatchObject({ code: 'too_close_to_fire', retryable: true })
    expect(calls).toEqual([])
  })

  it('refuses open decisions until the blocked field is overridden', async () => {
    const { ports } = fakePorts()
    await expect(moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_cursor', projectId: PROJECT }, ports)).rejects.toMatchObject({ code: 'needs_human' })
    const res = await moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_cursor', projectId: PROJECT, overrides: { cli: 'codex' } }, ports)
    expect(res.routine.cli).toBe('codex')
  })

  it('refuses a schedule that is disabled in v1 or unknown', async () => {
    const { ports } = fakePorts()
    await expect(moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_off', projectId: PROJECT }, ports)).rejects.toMatchObject({ code: 'disabled_in_v1' })
    await expect(moveRoutine({ hiveDbPath: fx.path, v1ScheduleId: 'sc_nope', projectId: PROJECT }, ports)).rejects.toMatchObject({ code: 'not_found' })
  })
})

describe('disableV1Schedule', () => {
  it("runs v1's own CLI command through the caller's runner", async () => {
    const seen: (readonly string[])[] = []
    await disableV1Schedule('sc_1', async (argv) => {
      seen.push(argv)
      return { code: 0, stdout: '{}', stderr: '' }
    }, { bin: '/v1/run/bin/principia' })
    expect(seen).toEqual([['/v1/run/bin/principia', 'workflow', 'schedule', 'enable', '--id', 'sc_1', '--enabled', 'false', '--json']])
    expect(v1DisableArgv('x')[0]).toBe('principia')
    await expect(disableV1Schedule('sc_1', async () => ({ code: 3, stdout: '', stderr: 'not signed in' }))).rejects.toThrow('not signed in')
  })
})

describe('principia-import move flags', () => {
  it('build the overrides that clear blockers', async () => {
    const { moveOverrides } = await import('../src/move.ts')
    expect(moveOverrides({ prompt: 'p', cron: '0 9 * * 1', tz: 'Europe/Madrid', cli: 'codex', model: 'm' })).toEqual({
      prompt: 'p',
      trigger: { kind: 'cron', cron: '0 9 * * 1', tz: 'Europe/Madrid' },
      cli: 'codex',
      model: 'm',
    })
    expect(moveOverrides({ 'prompt-file': '/x' }, () => 'from file')).toEqual({ prompt: 'from file' })
    expect(() => moveOverrides({ cron: '0 9 * * *' })).toThrow(/--tz/)
    expect(() => moveOverrides({ cli: 'gpt' })).toThrow(/claude or codex/)
  })
})
