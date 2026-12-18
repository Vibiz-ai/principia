import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { ImportPlan } from '@principia/protocol'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildImport, formatSummary, plan, topoOrder } from '../src/index.ts'
import { openReadOnly } from '../src/v1.ts'
import { makeFixture, SECRET_MASK, SECRET_VALUE, type Fixture } from './fixture.ts'

let fx: Fixture
const now = new Date('2026-03-01T12:00:00.000Z')
beforeAll(() => {
  fx = makeFixture()
})
afterAll(() => fx.cleanup())

const result = () => buildImport(fx.path, { now, pathMap: [{ from: '/Users/me/Projects', to: '/srv/projects' }] })
const review = (kind: string, v1Id: string) => result().review.find((r) => r.kind === kind && r.v1Id === v1Id)!
const routine = (id: string) => result().routines.find((r) => r.v1ScheduleId === id)!

describe('read-only', () => {
  it('never changes hive.db', () => {
    const hash = () => createHash('sha256').update(readFileSync(fx.path)).digest('hex')
    const before = hash()
    result()
    plan(fx.path)
    expect(hash()).toBe(before)
  })

  it('opens the file so that writes fail', () => {
    const db = openReadOnly(fx.path)
    try {
      expect(() => db.exec(`UPDATE schedules SET enabled = 0`)).toThrow()
    } finally {
      db.close()
    }
  })

  it('refuses a missing file instead of creating one', () => {
    expect(() => plan(`${fx.dir}/nope.db`)).toThrow()
  })
})

describe('plan', () => {
  it('is a valid protocol ImportPlan with the counts', () => {
    const p = plan(fx.path, { now })
    expect(ImportPlan.safeParse(p).success).toBe(true)
    expect(p.counts).toEqual({ schedules: 9, enabledSchedules: 7, workflows: 3, agents: 2, repos: 4, secrets: 2 })
  })

  it('never carries secret values', () => {
    const all = JSON.stringify(result()) + formatSummary(result())
    expect(all).not.toContain(SECRET_VALUE)
    expect(all).not.toContain(SECRET_MASK)
  })

  it('maps a prompt schedule cleanly', () => {
    const r = routine('sc_prompt')
    expect(r.blockers).toEqual([])
    expect(r.projectSlug).toBe('shop-co')
    expect(r.input).toMatchObject({ trigger: { kind: 'cron', cron: '0 9 * * 1-5', tz: 'Europe/Rome' }, cli: 'claude', model: 'opus', missedPolicy: 'run_once', overlapPolicy: 'skip', enabled: true })
    expect(r.input!.prompt).toBe('PROMPT-TEXT check orders')
    expect(r.lastFireAt).toBe('2026-02-27T08:00:00.000Z')
    expect(r.warnings.join()).toContain('STRIPE_KEY')
    expect(review('schedule', 'sc_prompt').status).toBe('clean')
  })

  it('turns a workflow into ordered steps with inputs and outputs resolved', () => {
    const r = routine('sc_report')
    expect(r.blockers).toEqual([])
    const p = r.input!.prompt
    expect(p).toContain('Imported from the Principia v1 workflow "Daily report"')
    expect(p.indexOf('Fetch data')).toBeLessThan(p.indexOf('2. Write'))
    expect(p.indexOf('2. Write')).toBeLessThan(p.indexOf('3. Tell me'))
    expect(p).toContain('npm run fetch -- sales')
    expect(p).toContain('WRITE-PROMPT about sales using [the result of step 1 (Fetch data)]')
    expect(p).toContain('[the result of step 2 (Write)]')
    expect(p).toContain('Work in the shop repo')
    expect(r.input!.cli).toBe('claude')
    expect(r.input!.limits).toEqual({ wallTimeMin: 35 })
    expect(r.input!.trigger).toEqual({ kind: 'cron', cron: '30 18 * * *', tz: 'America/Argentina/Buenos_Aires' })
    expect(r.projectSlug).toBe('shop-co')
  })

  it('flags what needs a human', () => {
    expect(review('schedule', 'sc_room').status).toBe('needs_human')
    expect(routine('sc_room').blockers.map((b) => b.field)).toEqual(['prompt'])
    expect(routine('sc_room').input).not.toBeNull() // a draft is still offered
    expect(routine('sc_cursor').blockers).toEqual([{ field: 'cli', message: expect.stringContaining('cursor') }])
    expect(routine('sc_notz').blockers).toEqual([{ field: 'trigger', message: 'cron has no time zone in v1' }])
    expect(routine('sc_badwf').blockers[0]!.message).toContain('wf_nope')
    expect(review('company', 'co_multi')).toMatchObject({ status: 'needs_human' })
    expect(review('secret', 'shared:OPENAI_API_KEY').status).toBe('needs_human')
  })

  it('skips what should not move', () => {
    expect(review('schedule', 'sc_off')).toMatchObject({ status: 'skip' })
    expect(routine('sc_off').input).not.toBeNull()
    expect(review('schedule', 'sc_once').status).toBe('skip')
    expect(review('company', 'co_old').status).toBe('skip')
    expect(review('repo', 'rp_blog').status).toBe('skip')
    expect(review('repo', 'rp_unused').status).toBe('skip')
    expect(review('workflow', 'wf_idle').status).toBe('skip')
    expect(review('agent', 'agt_gone').status).toBe('skip')
    expect(review('secret', 'co_old:OLD_KEY').status).toBe('skip')
  })

  it('builds projects from companies and used company-less repos, with mapped paths and env key names', () => {
    const ps = result().projects
    expect(ps.map((p) => p.slug).sort()).toEqual(['loose', 'multi-repo-inc', 'personal', 'shop-co'])
    const shop = ps.find((p) => p.slug === 'shop-co')!
    expect(shop).toMatchObject({ repoPath: '/srv/projects/shop', v1RepoIds: ['rp_shop'], envKeys: ['STRIPE_KEY'], blockers: [] })
    expect(ps.find((p) => p.slug === 'loose')!.repoPath).toBe('/srv/projects/loose')
    expect(ps.find((p) => p.slug === 'multi-repo-inc')!.repoPath).toBeNull()
    expect(ps.find((p) => p.slug === 'personal')!.blockers[0]!.field).toBe('project')
    const unmapped = buildImport(fx.path, { now }).projects.find((p) => p.slug === 'shop-co')!
    expect(unmapped.warnings.join()).toContain("v1 machine's")
  })

  it('turns company agents into presets in NOTES.md and seats into the prompt', () => {
    const r = result()
    expect(r.agentPresets).toHaveLength(1)
    expect(r.agentPresets[0]).toMatchObject({ name: 'Seller', projectSlug: 'shop-co', cli: 'claude', model: 'opus', wallTimeMin: 45, autonomy: 'manual' })
    const notes = r.projects.find((p) => p.slug === 'shop-co')!.notes
    expect(notes).toContain('### Seller')
    expect(notes).toContain('Keep the shop catalog tidy.')
    const seat = routine('sc_task')
    expect(seat.input!.prompt.startsWith('You are Seller.\nKeep the shop catalog tidy.\n\nweekly review')).toBe(true)
    expect(seat.warnings.join()).toContain("'task' mode")
  })

  it('summarises counts and open decisions without prompts', () => {
    const s = formatSummary(result())
    expect(s).toContain('9 schedules (7 enabled)')
    expect(s).toContain('Needs a human:')
    expect(s).not.toContain('PROMPT-TEXT')
    expect(s).not.toContain('WRITE-PROMPT')
    expect(s).not.toContain('ROOM-TOPIC')
  })
})

describe('topoOrder', () => {
  it('orders by after and detects cycles', () => {
    const n = (id: string, after: string[]) => ({ id, type: 'agent', after })
    expect(topoOrder([n('c', ['b']), n('a', []), n('b', ['a'])])!.map((x) => x.id)).toEqual(['a', 'b', 'c'])
    expect(topoOrder([n('a', ['b']), n('b', ['a'])])).toBeNull()
  })
})
