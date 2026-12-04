/** CLI-FIRST.md §13.1 acceptance 7: every non-UI call is recorded with its caller; UI reads are not; undo works. */
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { FOUNDER_CLI } from '../../../shared/commands/types'
import { AGENT_A, CO_A, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })

d('audit and undo (§7)', () => {
  it('records every non-UI call, reads included, with its caller and redacted args', async () => {
    const f = makeFixture()
    await f.layer.call({ v: 1, command: ['task', 'show'], args: { id: 'task_other' } }, as(AGENT_A))
    await f.layer.call({ v: 1, command: ['task', 'show'], args: { id: 'task_beta' } }, as(AGENT_A))
    await f.layer.call({ v: 1, command: ['task', 'comment'], args: { id: 'task_other', message: 'key sk-abc123 here' } }, as(AGENT_A))
    const rows = f.audit.list()
    expect(rows).toHaveLength(3)
    expect(rows.every((r) => r.callerKind === 'agent' && r.callerId === 'agent:co_acme/s_agenta')).toBe(true)
    expect(rows.map((r) => r.outcome).sort()).toEqual(['error', 'ok', 'ok'])
    expect(rows.find((r) => r.errorCode)!.errorCode).toBe('not_found')
    expect(rows.find((r) => r.command === 'task comment')?.args ?? '').not.toContain('sk-abc123')
    expect(rows.every((r) => r.personId === 'founder')).toBe(true)
  })

  it('a UI read writes no row; a UI write writes one (and the result is the handler\'s)', async () => {
    const f = makeFixture()
    expect(await f.layer.ui('tasks:list', {}, () => ['a'])).toEqual(['a'])
    expect(f.audit.list()).toHaveLength(0)
    expect(await f.layer.ui('company:pause', { id: CO_A, paused: true }, () => 'paused')).toBe('paused')
    const rows = f.audit.list()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ callerId: 'founder/ui', command: 'business pause', companyId: CO_A, outcome: 'ok', undo: { path: ['business', 'pause'], args: { id: CO_A, paused: false } } })
    // errors are rethrown unchanged and recorded
    await expect(f.layer.ui('company:pause', { id: CO_A, paused: false }, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    expect(f.audit.list()[0]).toMatchObject({ outcome: 'error' })
    // UI-only channels pass straight through, unrecorded
    expect(await f.layer.ui('ui:confirm', {}, () => true)).toBe(true)
    expect(f.audit.list()).toHaveLength(2)
  })

  it('never writes a secret value, even one the vault does not know yet', async () => {
    const f = makeFixture()
    await f.layer.ui('secrets:set', { name: 'STRIPE_KEY', value: 'rk_live_unknown_to_vault', companyId: CO_A }, () => null)
    const row = f.audit.list()[0]!
    expect(row.command).toBe('keys set')
    expect(row.args).not.toContain('rk_live_unknown_to_vault')
    expect(JSON.parse(row.args!)).toEqual({ fields: ['name', 'value', 'companyId'], values: 'not recorded' })
  })

  it('activity undo of a business pause resumes it', async () => {
    const f = makeFixture()
    const paused: boolean[] = []
    f.handlers.set('company:pause', (req) => {
      paused.push((req as { paused: boolean }).paused)
      return null
    })
    const r = await f.layer.call({ v: 1, command: ['business', 'pause'], args: { id: CO_A, paused: true } }, as(FOUNDER_CLI))
    expect(r.ok).toBe(true)
    const id = r.meta.auditId!
    expect(f.audit.get(id)!.undo).toEqual({ path: ['business', 'pause'], args: { id: CO_A, paused: false } })
    const u = await f.layer.call({ v: 1, command: ['activity', 'undo'], args: { id } }, as(FOUNDER_CLI))
    expect(u).toMatchObject({ ok: true, result: { undone: id } })
    expect(paused).toEqual([true, false])
    expect(f.audit.get(id)!.undoneBy).toBeTruthy()
    const twice = await f.layer.call({ v: 1, command: ['activity', 'undo'], args: { id } }, as(FOUNDER_CLI))
    expect(!twice.ok && twice.error.message).toMatch(/Already undone/)
    // only the founder undoes
    const agent = await f.layer.call({ v: 1, command: ['activity', 'undo'], args: { id } }, as(AGENT_A))
    expect(!agent.ok && agent.error.code).toBe('forbidden')
  })

  it('task update records the fields it changed, so undo puts them back', async () => {
    const f = makeFixture()
    f.handlers.set('tasks:get', () => ({ task: { id: 'task_other', title: 'Old title', priority: 2 } }))
    const r = await f.layer.call({ v: 1, command: ['task', 'update'], args: { id: 'task_other', patch: { title: 'New title' } } }, as(AGENT_A))
    expect(f.audit.get(r.meta.auditId!)!.undo).toEqual({ path: ['task', 'update'], args: { id: 'task_other', patch: { title: 'Old title' } } })
  })

  it('activity list: the founder sees all, an agent only its own calls', async () => {
    const f = makeFixture()
    await f.layer.call({ v: 1, command: ['status'] }, as(FOUNDER_CLI))
    await f.layer.call({ v: 1, command: ['status'] }, as(AGENT_A))
    const mine = await f.layer.call({ v: 1, command: ['activity', 'list'] }, as(AGENT_A))
    const all = await f.layer.call({ v: 1, command: ['activity', 'list'] }, as(FOUNDER_CLI))
    expect(mine.ok && 'result' in mine && (mine.result as { callerId: string }[]).every((e) => e.callerId === 'agent:co_acme/s_agenta')).toBe(true)
    expect(all.ok && 'result' in all && (all.result as unknown[]).length).toBeGreaterThan((mine.ok && 'result' in mine && (mine.result as unknown[]).length) || 0)
  })
})
