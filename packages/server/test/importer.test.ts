import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readV1ScheduleState } from '@principia/importer'
import { makeFixture, type Fixture } from '@principia/importer/test-fixture'
import { createImporter } from '../src/importer.ts'
import { type Harness, harness, project } from './helpers.ts'

let h: Harness
let fx: Fixture
beforeEach(() => {
  fx = makeFixture()
})
afterEach(async () => {
  await h?.close()
  fx.cleanup()
})

/** the real importer on a v1 hive.db fixture; the runner plays v1's CLI (schedules:setEnabled) unless told to fail */
function importer(state: { argv: string[][]; fail?: boolean }) {
  return createImporter({
    now: () => new Date('2026-03-01T12:00:00.000Z'),
    v1Bin: '/v1/principia',
    run: async (argv) => {
      state.argv.push([...argv])
      if (state.fail) return { code: 1, stdout: '', stderr: 'v1 is not running' }
      fx.v1Write('UPDATE schedules SET enabled = 0 WHERE id = ?', argv[argv.indexOf('--id') + 1]!)
      return { code: 0, stdout: '{"ok":true}', stderr: '' }
    },
  })
}

describe('import.* (v1 migration, real importer on a v1 fixture)', () => {
  it('moves one schedule: enabled here, disabled in v1, in one operation; repeating is harmless', async () => {
    const st = { argv: [] as string[][] }
    h = await harness({ importer: importer(st), defaultHiveDbPath: fx.path })
    const p = await project(h)
    const plan = await h.ok('import.plan', {})
    expect(plan.counts.enabledSchedules).toBeGreaterThan(0)
    expect(plan.items.find((i: any) => i.v1Id === 'sc_prompt').status).toBe('clean')
    expect(plan.items.some((i: any) => i.kind === 'company')).toBe(true)
    const res = await h.ok('import.routine', { v1ScheduleId: 'sc_prompt', projectId: p.id })
    expect(res.v1Disabled).toBe(true)
    expect(res.routine).toMatchObject({ enabled: true, name: 'Morning prompt', importedFrom: { v1ScheduleId: 'sc_prompt' }, lastRunAt: '2026-02-27T08:00:00.000Z' })
    expect(st.argv[0]).toEqual(['/v1/principia', 'workflow', 'schedule', 'enable', '--id', 'sc_prompt', '--enabled', 'false', '--json'])
    expect(readV1ScheduleState(fx.path, 'sc_prompt')!.enabled).toBe(false)
    const again = await h.ok('import.routine', { v1ScheduleId: 'sc_prompt', projectId: p.id })
    expect(again.routine.id).toBe(res.routine.id)
    expect((await h.ok('routine.list', {})).items).toHaveLength(1)
  })

  it('if v1 cannot be disabled, the v2 routine is left disabled (it never fires in two places)', async () => {
    h = await harness({ importer: importer({ argv: [], fail: true }), defaultHiveDbPath: fx.path })
    const p = await project(h)
    const r = (await h.call('import.routine', { v1ScheduleId: 'sc_prompt', projectId: p.id })) as any
    expect(r.status).toBe('error')
    expect(r.error.code).toBe('unavailable')
    const items = (await h.ok('routine.list', {})).items
    expect(items.every((x: any) => !x.enabled)).toBe(true)
    expect(readV1ScheduleState(fx.path, 'sc_prompt')!.enabled).toBe(true)
  })

  it('refuses a schedule that still needs a human decision', async () => {
    h = await harness({ importer: importer({ argv: [] }), defaultHiveDbPath: fx.path })
    const p = await project(h)
    const r = (await h.call('import.routine', { v1ScheduleId: 'sc_room', projectId: p.id })) as any
    expect(r.error.code).toBe('conflict')
  })

  it('a blocked schedule moves once the owner passes the reviewed prompt as an override', async () => {
    const st = { argv: [] as string[][] }
    h = await harness({ importer: importer(st), defaultHiveDbPath: fx.path })
    const p = await project(h)
    const res = await h.ok('import.routine', { v1ScheduleId: 'sc_room', projectId: p.id, overrides: { prompt: 'Review the open PRs and leave a second opinion.' } })
    expect(res.v1Disabled).toBe(true)
    expect(res.routine).toMatchObject({ enabled: true, prompt: 'Review the open PRs and leave a second opinion.', importedFrom: { v1ScheduleId: 'sc_room' } })
    expect(readV1ScheduleState(fx.path, 'sc_room')!.enabled).toBe(false)
  })

  it('routine.create with importedFrom keeps one routine per v1 schedule', async () => {
    h = await harness()
    const p = await project(h)
    const base = { projectId: p.id, name: 'x', prompt: 'y', trigger: { kind: 'cron', cron: '0 9 * * *', tz: 'Europe/Rome' }, importedFrom: { v1ScheduleId: 'sc_1', importedAt: '2026-12-18T08:00:00.000Z' }, lastRunAt: '2026-12-17T08:00:00.000Z' }
    const r = await h.ok('routine.create', base)
    expect(r.lastRunAt).toBe('2026-12-17T08:00:00.000Z')
    expect(((await h.call('routine.create', base)) as any).error.code).toBe('conflict')
  })

  it('without an importer the commands say so', async () => {
    h = await harness()
    expect(((await h.call('import.plan', {})) as any).error.code).toBe('unavailable')
  })
})
