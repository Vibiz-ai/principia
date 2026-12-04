/** CLI-FIRST.md §13.1 acceptance 2: the §4 matrix, ids resolved from hive.db, other businesses read as not found. */
import { describe, expect, it } from 'vitest'
import { FOUNDER_CLI, FOUNDER_UI, type Caller } from '../../../shared/commands/types'
import { AGENT_A, AGENT_B, CO_A, CO_B, GENERAL, makeFixture, nativeOk, taskInput, SLACK_A, TASK_A } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })

d('scopes (§4)', () => {
  it('a table of caller kind x scope', async () => {
    const f = makeFixture()
    const run = async (caller: Caller, command: string, args: unknown = {}) => {
      const r = await f.layer.call({ v: 1, command: command.split(' '), args }, as(caller))
      return r.ok ? 'ok' : r.error.code
    }
    // founder scope: founder only
    expect(await run(FOUNDER_CLI, 'cloud state')).toBe('ok')
    for (const c of [AGENT_A, GENERAL, TASK_A, SLACK_A]) expect(await run(c, 'cloud state'), c.kind).toBe('forbidden')
    // general scope (business list): everyone reads; agents see their own row only
    f.handlers.set('company:list', () => [{ id: CO_A, name: 'Acme' }, { id: CO_B, name: 'Beta' }])
    const list = await f.layer.call({ v: 1, command: ['business', 'list'] }, as(AGENT_A))
    expect(list.ok && 'result' in list && list.result).toEqual([{ id: CO_A, name: 'Acme' }])
    const gl = await f.layer.call({ v: 1, command: ['business', 'list'] }, as(GENERAL))
    expect(gl.ok && 'result' in gl && (gl.result as unknown[]).length).toBe(2)
    // business scope
    expect(await run(AGENT_A, 'task show', { id: 'task_other' })).toBe('ok')
    expect(await run(GENERAL, 'task show', { id: 'task_beta' })).toBe('ok')
    expect(await run(FOUNDER_UI, 'task show', { id: 'task_beta' })).toBe('ok')
    // mine scope: an agent's own chat yes, another's no
    expect(await run(AGENT_A, 'chat show', { id: 's_agenta' })).toBe('ok')
    expect(await run(AGENT_A, 'chat show', { id: 's_taska' })).toBe('not_found')
    // any scope
    for (const c of [AGENT_A, GENERAL, TASK_A, SLACK_A]) expect(await run(c, 'status')).toBe('ok')
  })

  it('a business agent asking for another business\'s task id gets not_found, and so does an id that does not exist', async () => {
    const f = makeFixture()
    const r = await f.layer.call({ v: 1, command: ['task', 'show'], args: { id: 'task_beta' } }, as(AGENT_A))
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error.code).toBe('not_found')
    const n = await f.layer.call({ v: 1, command: ['task', 'show'], args: { id: 'task_nope' } }, as(AGENT_A))
    expect(!n.ok && n.error.code).toBe('not_found')
    // naming another business outright is not found too (existence never leaks)
    const b = await f.layer.call({ v: 1, command: ['task', 'list'], args: { companyId: CO_B } }, as(AGENT_A))
    expect(!b.ok && b.error.code).toBe('not_found')
    expect(f.calls.length).toBe(0)
  })

  it('fills in the caller\'s own business where a command takes one, and filters list rows', async () => {
    const f = makeFixture()
    f.handlers.set('tasks:list', () => [{ id: 'task_parent', companyId: CO_A }, { id: 'task_beta', companyId: CO_B }])
    const r = await f.layer.call({ v: 1, command: ['task', 'list'] }, as(AGENT_B))
    expect(f.calls[0]!.req).toMatchObject({ companyId: CO_B })
    expect(r.ok && 'result' in r && r.result).toEqual([{ id: 'task_beta', companyId: CO_B }])
  })

  it('a task caller cannot update a task outside its tree', async () => {
    const f = makeFixture()
    const upd = (id: string) => f.layer.call({ v: 1, command: ['task', 'update'], args: { id, patch: { title: 'x' } } }, as(TASK_A))
    expect((await upd('task_parent')).ok).toBe(true)
    expect((await upd('task_child')).ok).toBe(true)
    const out = await upd('task_other')
    expect(!out.ok && out.error.code).toBe('forbidden')
    // and it reads its whole business
    expect((await f.layer.call({ v: 1, command: ['task', 'show'], args: { id: 'task_other' } }, as(TASK_A))).ok).toBe(true)
  })

  it('General cannot call keys list or memory facts for any business', async () => {
    const f = makeFixture()
    for (const [cmd, args] of [['keys list', { companyId: CO_A }], ['memory facts', {}], ['connection list', {}]] as const) {
      const r = await f.layer.call({ v: 1, command: cmd.split(' '), args }, as(GENERAL))
      expect(!r.ok && r.error.code, cmd).toBe('forbidden')
    }
    expect(f.calls.length).toBe(0)
  })

  it('a Slack run reads and files tasks, nothing else', async () => {
    const f = makeFixture()
    expect((await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('From Slack', { companyId: CO_A }) } }, as(SLACK_A))).ok).toBe(true)
    const post = await f.layer.call({ v: 1, command: ['forum', 'post'], args: { channelId: 'fc_1', body: 'hi' } }, as(SLACK_A))
    expect(!post.ok && post.error.code).toBe('forbidden')
  })
})
