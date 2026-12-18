import { afterEach, describe, expect, it } from 'vitest'
import { FakeClock, type Harness, harness, hook, project, flush } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

const runsOf = (h: Harness, routineId: string) => h.srv.services.routines.listRuns({ routineId, limit: 500 }).items.reverse()

async function routine(h: Harness, p: any, over: Record<string, unknown> = {}) {
  return h.ok('routine.create', {
    projectId: p.id,
    name: 'daily',
    prompt: 'do the thing',
    trigger: { kind: 'cron', cron: '0 9 * * *', tz: 'Europe/Madrid' },
    worktree: false,
    ...over,
  })
}

async function at(h: Harness, iso: string) {
  h.clock.set(iso)
  await h.srv.tick(h.clock.now())
}

describe('routine scheduler', () => {
  it('fires each slot exactly once, in the routine’s own zone', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const p = await project(h)
    const r = await routine(h, p)
    expect(r.nextRunAt).toBe('2026-12-18T08:00:00.000Z') // 09:00 in Madrid (CET)
    await at(h, '2026-12-18T08:00:20.000Z')
    await at(h, '2026-12-18T08:00:40.000Z')
    const runs = runsOf(h, r.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ slot: '2026-12-18T08:00:00.000Z', status: 'running', trigger: 'routine' })
    expect(h.daemon.spawns).toHaveLength(1)
    expect((await h.ok('routine.get', { routineId: r.id })).nextRunAt).toBe('2026-12-19T08:00:00.000Z')
    // the dedupe key holds even if the same slot is offered again
    expect(h.srv.services.routines.fire(h.srv.services.routines.get(r.id), Date.parse('2026-12-18T08:00:00.000Z'), { jitter: false })).toBeNull()
  })

  it('missed slots with run_once collapse into one run', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const r = await routine(h, await project(h))
    await at(h, '2026-12-21T10:00:00.000Z') // down for three days
    const runs = runsOf(h, r.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]!.slot).toBe('2026-12-21T08:00:00.000Z')
    expect(runs[0]!.reason).toMatch(/4 slot\(s\) collapsed/)
    expect(h.daemon.spawns).toHaveLength(1)
    expect((await h.ok('routine.get', { routineId: r.id })).nextRunAt).toBe('2026-12-22T08:00:00.000Z')
  })

  it('missed slots with skip are recorded as skipped and reported in the inbox', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const r = await routine(h, await project(h), { missedPolicy: 'skip' })
    await at(h, '2026-12-21T10:00:00.000Z')
    const runs = runsOf(h, r.id)
    expect(runs.map((x) => x.status)).toEqual(['skipped'])
    expect(h.daemon.spawns).toHaveLength(0)
    const inbox = await h.ok('inbox.list', {})
    expect(inbox.items.some((i: any) => i.kind === 'routine_missed' && i.routineId === r.id)).toBe(true)
  })

  it('overlap skip: a slot while the last run goes is skipped', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const r = await routine(h, await project(h), { trigger: { kind: 'cron', cron: '0 * * * *', tz: 'UTC' }, limits: { stuckAfterMin: 600 } })
    await at(h, '2026-12-18T08:00:05.000Z')
    await at(h, '2026-12-18T09:00:05.000Z')
    expect(runsOf(h, r.id).map((x) => [x.status, x.reason])).toEqual([
      ['running', null],
      ['skipped', 'overlap: the previous run is still going'],
    ])
  })

  it('overlap queue: one run waits, a third is skipped, the waiter starts when the first ends', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const r = await routine(h, await project(h), { trigger: { kind: 'cron', cron: '0 * * * *', tz: 'UTC' }, overlapPolicy: 'queue', limits: { stuckAfterMin: 600 } })
    await at(h, '2026-12-18T08:00:05.000Z')
    await at(h, '2026-12-18T09:00:05.000Z')
    await at(h, '2026-12-18T10:00:05.000Z')
    expect(runsOf(h, r.id).map((x) => x.status)).toEqual(['running', 'queued', 'skipped'])
    const first = runsOf(h, r.id)[0]!
    // the routine's agent ends its turn: a routine agent ends with it
    await hook(h, first.agentId!, { hook_event_name: 'Stop' })
    await flush()
    await h.srv.services.routines.dispatch(h.clock.now())
    expect(runsOf(h, r.id).map((x) => x.status)).toEqual(['succeeded', 'running', 'skipped'])
  })

  it('a global cap with a jittered queue: 27 jobs at 09:00 do not start at once', async () => {
    let i = 0
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z'), config: { queueCap: 4, jitterMaxS: 90 }, rng: () => (i++ % 27) / 27 })
    const ids: string[] = []
    for (let n = 0; n < 27; n++) ids.push((await routine(h, await project(h, `p${n}`), { name: `job ${n}` })).id)
    await at(h, '2026-12-18T08:00:00.000Z')
    let q = await h.ok('queue.status', {})
    expect(q).toMatchObject({ running: 1, queued: 26 }) // only the zero-jitter run is due yet
    await at(h, '2026-12-18T08:01:30.000Z')
    q = await h.ok('queue.status', {})
    expect(q).toMatchObject({ running: 4, queued: 23, cap: 4 })
    const all = ids.flatMap((id) => runsOf(h, id))
    expect(all).toHaveLength(27)
    const notBefore = h.srv.core.db.all<{ not_before: string }>('SELECT not_before FROM runs').map((r) => r.not_before)
    expect(new Set(notBefore).size).toBe(27)
    // one ends: exactly one more starts
    const running = all.filter((x) => x.status === 'running')
    await hook(h, running[0]!.agentId!, { hook_event_name: 'Stop' })
    await flush()
    await h.srv.services.routines.dispatch(h.clock.now())
    expect(await h.ok('queue.status', {})).toMatchObject({ running: 4, queued: 22 })
  })

  it('a paused queue starts nothing; resuming starts the waiting runs', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const r = await routine(h, await project(h))
    await h.ok('queue.pause', {})
    await at(h, '2026-12-18T08:00:05.000Z')
    expect(runsOf(h, r.id).map((x) => x.status)).toEqual(['queued'])
    await h.ok('queue.resume', {})
    expect(runsOf(h, r.id).map((x) => x.status)).toEqual(['running'])
  })

  it('a spring-forward slot fires once at the next valid minute', async () => {
    h = await harness({ clock: new FakeClock('2026-03-28T12:00:00.000Z') })
    const r = await routine(h, await project(h), { trigger: { kind: 'cron', cron: '30 2 * * *', tz: 'Europe/Madrid' } })
    expect(r.nextRunAt).toBe('2026-03-29T01:00:00.000Z')
    await at(h, '2026-03-29T01:00:30.000Z')
    await at(h, '2026-03-29T01:30:30.000Z')
    expect(runsOf(h, r.id).map((x) => x.slot)).toEqual(['2026-03-29T01:00:00.000Z'])
  })

  it('a fall-back slot fires once', async () => {
    h = await harness({ clock: new FakeClock('2026-10-24T12:00:00.000Z') })
    const r = await routine(h, await project(h), { trigger: { kind: 'cron', cron: '30 2 * * *', tz: 'Europe/Madrid' }, overlapPolicy: 'queue' })
    await at(h, '2026-10-25T00:30:30.000Z')
    await at(h, '2026-10-25T01:30:30.000Z') // the second 02:30
    expect(runsOf(h, r.id).map((x) => x.slot)).toEqual(['2026-10-25T00:30:00.000Z'])
  })

  it('enabling again starts from now (no backfill of the disabled time)', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const r = await routine(h, await project(h))
    await h.ok('routine.disable', { routineId: r.id })
    h.clock.set('2026-12-21T10:00:00.000Z')
    const en = await h.ok('routine.enable', { routineId: r.id })
    expect(en.nextRunAt).toBe('2026-12-22T08:00:00.000Z')
    await at(h, '2026-12-21T10:00:30.000Z')
    expect(runsOf(h, r.id)).toHaveLength(0)
  })

  it('routine.run runs now under the overlap policy; routine.preview applies DST', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const r = await routine(h, await project(h))
    const run = await h.ok('routine.run', { routineId: r.id })
    expect(run).toMatchObject({ status: 'running', trigger: 'manual', slot: null })
    const again = await h.ok('routine.run', { routineId: r.id })
    expect(again.status).toBe('skipped')
    const pv = await h.ok('routine.preview', { cron: '30 2 * * *', tz: 'Europe/Madrid', from: '2026-03-28T12:00:00.000Z', count: 2 })
    expect(pv.times).toEqual(['2026-03-29T01:00:00.000Z', '2026-03-30T00:30:00.000Z'])
  })

  it('refuses a cron that never fires', async () => {
    h = await harness()
    const res = await h.call('routine.create', { projectId: (await project(h)).id, name: 'x', prompt: 'x', trigger: { kind: 'cron', cron: '0 0 30 2 *', tz: 'UTC' } })
    expect(res.status === 'error' && res.error.code).toBe('invalid_args')
  })
})
