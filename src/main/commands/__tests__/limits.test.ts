/** CLI-FIRST.md §13.1 acceptance 8: depth, concurrency and spend per business; paging and bounded output. */
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { FOUNDER_CLI } from '../../../shared/commands/types'
import { byPath } from '../../../shared/commands/registry'
import { bound, page, AGENT_MAX_BYTES } from '../paging'
import { AGENT_A, AGENT_B, CO_A, makeFixture, nativeOk, row } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller, depth?: number) => ({ kind: 'caller' as const, caller, ...(depth !== undefined ? { depth } : {}) })
const start = { v: 1 as const, command: ['chat', 'start'], args: { adapter: 'claude', repoId: null, cols: 80, rows: 24 } }

d('limits (§8.2)', () => {
  it('depth 3 refuses chat start', async () => {
    const f = makeFixture()
    expect((await f.layer.call(start, as(AGENT_A, 2))).ok).toBe(true)
    const r = await f.layer.call(start, as(AGENT_A, 3))
    expect(!r.ok && r.error.code).toBe('limit_reached')
    // the founder has no depth
    expect((await f.layer.call(start, as(FOUNDER_CLI, 9))).ok).toBe(true)
  })

  it('the 5th concurrent agent-started session in a business is refused; another business is unaffected', async () => {
    const f = makeFixture()
    for (let i = 0; i < 4; i++) row(f.db, 'sessions', { id: `s_live${i}`, title: 't', profile_id: 'p', adapter: 'claude', cwd: '/', status: 'running', cols: 80, rows: 24, started_at: 'x', artifacts_dir: '/', log_path: '/', company_id: CO_A, cmd_started_by: 's_agenta', cmd_depth: 1 })
    const r = await f.layer.call(start, as(AGENT_A))
    expect(!r.ok && r.error).toMatchObject({ code: 'limit_reached', message: expect.stringMatching(/4 agent-started/) })
    expect((await f.layer.call(start, as(AGENT_B))).ok).toBe(true)
  })

  it('spend over the cap becomes a money approval', async () => {
    const f = makeFixture()
    row(f.db, 'sessions', { id: 's_spent', title: 't', profile_id: 'p', adapter: 'claude', cwd: '/', status: 'exited', cols: 80, rows: 24, started_at: 'x', artifacts_dir: '/', log_path: '/', company_id: CO_A, cmd_started_by: 's_agenta', cmd_depth: 1 })
    row(f.db, 'agents', { id: 'ag_spent', kind: 'session', root_id: 'ag_spent', session_id: 's_spent', provider: 'claude', cwd: '/', title: 't', status: 'done', started_at: '2026-12-01T09:00:00.000Z', updated_at: '2026-12-01T09:00:00.000Z', cost_usd: 25 })
    const r = await f.layer.call(start, as(AGENT_A))
    expect(r).toMatchObject({ ok: true, status: 'waiting_for_you', approval: { kind: 'money', summary: expect.stringMatching(/Agents in Acme spent \$25\.00 today/) } })
    expect(f.calls).toEqual([])
    // approving runs it and allows one more cap for today
    const id = r.ok && r.status === 'waiting_for_you' ? r.approval.id : ''
    await f.approvals.decide(id, 'approve', 'ui')
    expect(f.calls.map((c) => c.channel)).toEqual(['sessions:create'])
    expect((await f.layer.call(start, as(AGENT_A))).ok && f.calls.length).toBe(2)
  })

  it('stamps what an agent starts with who started it and its depth', async () => {
    const f = makeFixture()
    const { stampSpawn } = await import('../../db/store')
    f.handlers.set('sessions:create', () => {
      row(f.db, 'sessions', { id: 's_new', title: 't', profile_id: 'p', adapter: 'claude', cwd: '/', status: 'running', cols: 80, rows: 24, started_at: 'x', artifacts_dir: '/', log_path: '/', company_id: CO_A })
      stampSpawn(f.db, 'sessions', 's_new')
      return { id: 's_new' }
    })
    await f.layer.call(start, as(AGENT_A, 1))
    expect(f.db.prepare('SELECT cmd_started_by AS b, cmd_depth AS d FROM sessions WHERE id = ?').get('s_new')).toEqual({ b: 's_agenta', d: 1 })
  })
})

d('paging and bounded output (§8.1)', () => {
  it('lists default to 50, and cursors walk a 120-item list in 3 pages', async () => {
    const f = makeFixture()
    const items = Array.from({ length: 120 }, (_, i) => ({ id: `task_${i}`, companyId: CO_A }))
    f.handlers.set('tasks:list', () => items)
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const r = await f.layer.call({ v: 1, command: ['task', 'list'], ...(cursor ? { cursor } : {}) }, as(AGENT_A))
      if (!r.ok || !('result' in r)) throw new Error('call failed')
      const rows = r.result as { id: string }[]
      if (pages === 0) expect(rows).toHaveLength(50)
      seen.push(...rows.map((x) => x.id))
      cursor = r.meta.nextCursor ?? undefined
      pages++
    } while (cursor)
    expect(pages).toBe(3)
    expect(seen).toEqual(items.map((x) => x.id))
    // a cursor from another query is refused
    const first = await f.layer.call({ v: 1, command: ['task', 'list'], args: { companyId: CO_A } }, as(FOUNDER_CLI))
    const other = await f.layer.call({ v: 1, command: ['task', 'list'], args: { companyId: 'co_beta' }, cursor: first.meta.nextCursor! }, as(FOUNDER_CLI))
    expect(!other.ok && other.error.message).toMatch(/different query/)
  })

  it('a 1 MiB result to an agent comes back truncated under 256 KiB; the founder gets more', async () => {
    const f = makeFixture()
    f.handlers.set('artifacts:peek', () => ({ text: 'x'.repeat(1024 * 1024) }))
    const r = await f.layer.call({ v: 1, command: ['artifact', 'peek'], args: { id: 'art_1' } }, as(FOUNDER_CLI))
    expect(r.meta.truncated).toBe(true) // the 64 KiB string cut applies to everyone
    const big = Array.from({ length: 4000 }, (_, i) => ({ i, text: 'y'.repeat(700) }))
    const b = bound(big, AGENT_MAX_BYTES)
    expect(b.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(b.result))).toBeLessThan(AGENT_MAX_BYTES)
    expect(bound({ small: 1 }, AGENT_MAX_BYTES)).toEqual({ result: { small: 1 }, truncated: false, kept: null })
    // through dispatch
    f.handlers.set('tasks:list', () => big.map((x, k) => ({ ...x, id: `task_${k}`, companyId: CO_A })))
    const lr = await f.layer.call({ v: 1, command: ['task', 'list'], limit: 500 }, as(AGENT_A))
    expect(Buffer.byteLength(JSON.stringify(lr.ok && 'result' in lr ? lr.result : null))).toBeLessThan(AGENT_MAX_BYTES)
    expect(lr.meta.truncated).toBe(true)
  })

  it('limits are clamped to the spec max', () => {
    const spec = byPath('task list')!
    const p = page(spec, 'task list', {}, Array.from({ length: 900 }, (_, i) => i), { limit: 10_000 })
    expect((p.result as number[]).length).toBe(500)
  })
})
