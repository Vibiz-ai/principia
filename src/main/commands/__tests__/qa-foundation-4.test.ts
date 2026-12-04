/**
 * QA of the Foundation, fourth pass: found driving the built app (temp userData) over the command socket from shell
 * sessions in Acme, Beta and General. Each `it.fails` states the behavior CLI-FIRST.md asks for and starts failing (turn
 * it into `it`) once its bug is fixed.
 */
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { AGENT_A, CO_A, CO_B, GENERAL, makeFixture, nativeOk, row, taskInput } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: { ok: boolean; status?: string; error?: { code: string } }) => (r.ok ? (r.status ?? 'ok') : r.error!.code)
const session = (id: string, company: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: id,
  profile_id: 'prof_1',
  adapter: 'shell',
  cwd: '/tmp',
  status: 'running',
  cols: 80,
  rows: 24,
  started_at: '2026-12-01T09:00:00.000Z',
  artifacts_dir: '/tmp',
  log_path: '/tmp/l',
  company_id: company,
  ...extra
})

d('§8.2: every way an agent starts work counts against the limits', () => {
  // live: agent in Acme started 4 shell chats (`chat start`, the 5th was limit_reached), stopped 3, started 2 more
  // (4 live again), then `chat restart` of two of its exited chats: both ran, each a new session stamped
  // cmd_started_by = the agent, so Acme had 6 live agent-started sessions against a limit of 4. `chat restart` (and
  // `chat retry` / `chat handoff`, which also spawn) are not `startsAgent`, so neither concurrency nor spend is checked.
  it.fails('`chat restart` by an agent at the concurrency limit is limit_reached and nothing spawns', async () => {
    const f = makeFixture()
    for (let i = 0; i < 4; i++) row(f.db, 'sessions', session(`s_live${i}`, CO_A, { cmd_started_by: 's_agenta', cmd_depth: 1 }))
    row(f.db, 'sessions', session('s_ended', CO_A, { status: 'exited', cmd_started_by: 's_agenta', cmd_depth: 1 }))
    const r = await f.layer.call({ v: 1, command: ['chat', 'restart'], args: { id: 's_ended' } }, as(AGENT_A))
    expect(code(r)).toBe('limit_reached')
    expect(f.calls.filter((c) => c.channel === 'sessions:restart')).toEqual([])
  })

  // live: General (`s_…` in co_personal, token depth 1) ran `chat start --business Beta`; the new session was stamped
  // cmd_depth 1 and its token had depth 2 (`agent-context` caller.depth = 2). §8.2: "founder/UI/General-started work is
  // depth 0 (its token depth 1)", so work General routes gets one level fewer than work the founder starts.
  it.fails('a chat General starts carries a depth-1 token, like one the founder starts', async () => {
    const f = makeFixture()
    const g = f.tokens.mintWithCaller(GENERAL, { ownerId: 's_general', depth: 1 })
    let child: { token: string } | null = null
    f.handlers.set('sessions:create', () => {
      row(f.db, 'sessions', session('s_gchild', CO_B))
      child = f.tokens.mintForOwner('s_gchild')
      return { id: 's_gchild' }
    })
    const r = await f.layer.call(
      { v: 1, command: ['chat', 'start'], args: { companyId: CO_B, adapter: 'shell', cwd: '/tmp', cols: 80, rows: 24 } },
      { kind: 'socket', token: g.token }
    )
    expect(code(r)).toBe('ok')
    expect(f.tokens.verify(child!.token).depth).toBe(1)
  })
})

d('§7: every call from a non-UI caller is audited', () => {
  // live: `task create --request-id qa-idem-0001` with other args answered request_conflict, a burst of 45 `status`
  // calls answered 15 rate_limited; none of those 16 refusals has a cmd_audit row (`activity list` does not show them).
  it.fails('a request_conflict is recorded with its caller', async () => {
    const f = makeFixture()
    await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('One') }, requestId: 'qa4-conflict-1' }, as(AGENT_A))
    const r = await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('Two') }, requestId: 'qa4-conflict-1' }, as(AGENT_A))
    expect(code(r)).toBe('request_conflict')
    expect(f.audit.list({}).some((e) => e.errorCode === 'request_conflict' && e.callerKind === 'agent')).toBe(true)
  })
})
