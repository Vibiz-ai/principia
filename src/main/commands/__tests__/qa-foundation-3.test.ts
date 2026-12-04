/**
 * QA of the Foundation, third pass: found driving the built app (temp userData) over the command socket from shell
 * sessions in two businesses. Each `it.fails` states the behavior CLI-FIRST.md asks for and starts failing (turn it
 * into `it`) once its bug is fixed.
 */
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { AGENT_A, CO_A, CO_B, makeFixture, nativeOk, row } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: { ok: boolean; status?: string; error?: { code: string } }) => (r.ok ? (r.status ?? 'ok') : r.error!.code)

d('§4: ids two levels down and folders resolve to their business', () => {
  // live: agent in Acme `workflow schedule update <its schedule>` with input.target.workflowId = Beta's workflow got a
  // card; approved, Acme's schedule targeted Beta's workflow (main.log: "company guard (not enforced) ... That workflow
  // belongs to Beta QA"). `workflow schedule create` with the same target is not_found.
  it.fails('`workflow schedule update` whose input.target names another business\'s workflow is not_found, no card', async () => {
    const f = makeFixture()
    row(f.db, 'schedules', { id: 'sch_acme1', name: 'Acme sched', company_id: CO_A })
    const input = { name: 'Acme sched', target: { kind: 'workflow', workflowId: 'wf_beta', inputs: {} }, when: { kind: 'cron', cron: '0 3 1 1 *', tz: 'UTC' }, enabled: false }
    const r = await f.layer.call({ v: 1, command: ['workflow', 'schedule', 'update'], args: { id: 'sch_acme1', input } }, as(AGENT_A))
    expect(code(r)).toBe('not_found')
    expect(f.approvals.list({ status: 'all' })).toEqual([])
  })

  // live: agent in Acme `chat start --cwd <Beta's repo folder>` ran; the session (company Acme) was stamped with
  // Beta's repoId (main.log: "sessions: company guard (not enforced) ... That repository belongs to Beta QA").
  // `chat start --repo <Beta's repo id>` is not_found.
  it.fails('`chat start` in a folder of another business\'s repository is refused before the handler runs', async () => {
    const f = makeFixture()
    row(f.db, 'repos', { id: 'repo_beta', name: 'b', path: '/tmp/qa-beta-repo', added_at: 'x' })
    row(f.db, 'company_repos', { repo_id: 'repo_beta', company_id: CO_B })
    const r = await f.layer.call({ v: 1, command: ['chat', 'start'], args: { adapter: 'shell', cwd: '/tmp/qa-beta-repo/src', cols: 80, rows: 24 } }, as(AGENT_A))
    expect(['not_found', 'forbidden']).toContain(code(r))
    expect(f.calls.filter((c) => c.channel === 'sessions:create')).toEqual([])
  })
})

d('§8.1: a page cut by the size cap never loses rows', () => {
  // live: 122 tasks of ~6.6 KB each; an agent walking `task list` with its cursors got 35 + 35 + 22 = 92 distinct rows,
  // every page `truncated: true` but `nextCursor` jumped by the full 50.
  it.fails('walking `task list` with nextCursor reaches every row even when pages are truncated to 256 KiB', async () => {
    const tasks = Array.from({ length: 122 }, (_, i) => ({ id: `task_big${String(i).padStart(3, '0')}`, companyId: CO_A, title: `bulk ${i}`, description: 'x'.repeat(6000) }))
    const f = makeFixture({ handlers: { 'tasks:list': () => tasks } })
    const seen = new Set<string>()
    let cursor: string | undefined
    for (let n = 0; n < 20; n++) {
      const r = await f.layer.call({ v: 1, command: ['task', 'list'], args: {}, ...(cursor ? { cursor } : {}) }, as(AGENT_A))
      if (!r.ok || !('result' in r)) throw new Error(JSON.stringify(r))
      for (const t of r.result as { id: string }[]) seen.add(t.id)
      cursor = r.meta.nextCursor ?? undefined
      if (!cursor) break
    }
    expect(seen.size).toBe(122)
  })
})

d('§7: every call from a non-UI caller is audited', () => {
  // live: `unknown_command` calls from a session left no cmd_audit row (forbidden / not_found ones do)
  it.fails('an unknown command from an agent writes an audit row with its caller', async () => {
    const f = makeFixture()
    const r = await f.layer.call({ v: 1, command: ['task', 'lst'] }, as(AGENT_A))
    expect(code(r)).toBe('unknown_command')
    expect(f.audit.list({ limit: 10 }).length).toBe(1)
  })
})
