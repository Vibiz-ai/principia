import { afterEach, describe, expect, it } from 'vitest'
import type { ImporterApi } from '../src/plugins.ts'
import { type Harness, harness, project } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

function fakeImporter(state: { disabled: string[]; failDisable?: boolean }): ImporterApi {
  return {
    plan: () => ({
      source: '/hive.db',
      readAt: '2026-12-18T08:00:00.000Z',
      counts: { schedules: 1, enabledSchedules: 1, workflows: 0, agents: 0, repos: 0, secrets: 0 },
      items: [
        {
          kind: 'schedule',
          v1Id: 'sch_1',
          name: 'Morning digest',
          action: 'routine',
          enabledInV1: true,
          routine: { name: 'Morning digest', trigger: { kind: 'cron', cron: '0 9 * * *', tz: 'Europe/Madrid' }, prompt: 'write the digest', projectSlug: null },
          warnings: [],
        },
      ],
    }),
    disableV1Schedule: (_p, id) => {
      if (state.failDisable) throw new Error('hive.db is locked')
      state.disabled.push(id)
    },
  }
}

describe('import.* (v1 migration)', () => {
  it('moves one schedule: enabled here, disabled in v1, in one operation; repeating is harmless', async () => {
    const st = { disabled: [] as string[] }
    h = await harness({ importer: fakeImporter(st), defaultHiveDbPath: '/hive.db' })
    const p = await project(h)
    expect((await h.ok('import.plan', {})).counts.enabledSchedules).toBe(1)
    const res = await h.ok('import.routine', { v1ScheduleId: 'sch_1', projectId: p.id })
    expect(res.v1Disabled).toBe(true)
    expect(res.routine).toMatchObject({ enabled: true, name: 'Morning digest', importedFrom: { v1ScheduleId: 'sch_1' } })
    expect(st.disabled).toEqual(['sch_1'])
    const again = await h.ok('import.routine', { v1ScheduleId: 'sch_1', projectId: p.id })
    expect(again.routine.id).toBe(res.routine.id)
    expect((await h.ok('routine.list', {})).items).toHaveLength(1)
  })

  it('if v1 cannot be disabled, no routine is left in v2', async () => {
    h = await harness({ importer: fakeImporter({ disabled: [], failDisable: true }), defaultHiveDbPath: '/hive.db' })
    const p = await project(h)
    const r = (await h.call('import.routine', { v1ScheduleId: 'sch_1', projectId: p.id })) as any
    expect(r.status).toBe('error')
    expect((await h.ok('routine.list', {})).items).toHaveLength(0)
  })

  it('without an importer the commands say so', async () => {
    h = await harness()
    expect(((await h.call('import.plan', {})) as any).error.code).toBe('unavailable')
    expect(((await h.call('invite.create', {})) as any).error.code).toBe('unavailable')
  })
})
