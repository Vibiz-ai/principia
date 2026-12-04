/**
 * QA of the CLI phase, pass 2 (CLI-FIRST.md §13.2): found driving the built app (temp HIVE_USER_DATA, fake claude via
 * HIVE_CLAUDE_BIN) with the real `principia` CLI and `principia mcp` from shell sessions in Acme, Beta and General.
 * Each `it.fails` states the behavior the design asks for and starts failing (turn it into `it`) once its bug is fixed.
 * Live reproductions are in the comments.
 */
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { AGENT_A, CO_A, GENERAL, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: { ok: boolean; status?: string; error?: { code: string } }) => (r.ok ? (r.status ?? 'ok') : r.error!.code)

d('§11 / §13.2.1: General creates a worktree with an agent without naming a profile', () => {
  // live (fresh business Acme, no company agents, profiles Claude Code / Codex / Shell seeded): as General,
  // `principia worktree create acme-app --title "Fix the README" --prompt "Add a line to README.md"` (the skill's and the
  // spec's own example form) -> bad_request "Assign an agent first" (exit 2), and the task it filed (AC-1) was canceled.
  // Only `--profile-id prof_…` (an id General has to look up with `project profile list`) made it work. taskWork:start
  // refuses a task with no profileId, agentId or assigneeProfileId, and worktree create passes none by default.
  it.fails('`worktree create <project> --title … --prompt …` starts an agent with the default profile', async () => {
    let assigned: string | null = null
    const f = makeFixture({
      cli: {},
      handlers: {
        'repos:list': () => [{ id: 'repo_1', name: 'acme-app', companyId: CO_A, path: '/tmp/acme-app', exists: true }],
        'profiles:list': () => [
          { id: 'prof_claude', name: 'Claude Code', adapter: 'claude', isDefault: true },
          { id: 'prof_shell', name: 'Shell', adapter: 'shell' }
        ],
        'tasks:create': (q) => {
          const t = (q as { task: { assigneeProfileId?: string | null } }).task
          assigned = t.assigneeProfileId ?? null
          return { id: 'task_1', identifier: 'AC-1', ...t }
        },
        'tasks:update': (q) => ({ id: (q as { id: string }).id }),
        'taskWork:start': (q) => {
          const r = q as { id: string; profileId?: string }
          if (!r.profileId && !assigned) throw Object.assign(new Error('Assign an agent first'), { code: 'bad_request' })
          return { task: { id: r.id, identifier: 'AC-1', title: 'Fix the README', status: 'in_progress' }, queued: false, message: 'Started' }
        }
      }
    })
    const r = await f.layer.call({ v: 1, command: ['worktree', 'create'], args: { project: 'acme-app', title: 'Fix the README', prompt: 'Add a line to README.md' } }, as(GENERAL))
    expect(code(r)).toBe('ok')
  })
})

d('§11: an agent lists only its own chats (chat list: B, agents M)', () => {
  // live: two shell sessions in Acme (qa-acme s_cekxpf14ql, qa-acme2 s_o3ricoq04y, both started by the founder). From
  // qa-acme, `principia chat list` printed both; `principia chat show s_o3ricoq04y` from the same session was
  // not_found (M). The list names sessions the agent may not open; §11 says chat list is "B (agents: M)".
  it.fails('a business agent\'s chat list has its own session, not a sibling the founder started', async () => {
    const f = makeFixture({
      handlers: {
        'sessions:list': () => [
          { id: 's_agenta', title: 'mine', status: 'running', companyId: CO_A },
          { id: 's_sibling', title: 'founder\'s other chat', status: 'running', companyId: CO_A }
        ]
      }
    })
    const r = await f.layer.call({ v: 1, command: ['chat', 'list'], args: {} }, as(AGENT_A))
    expect(r.ok).toBe(true)
    const ids = ((r as { result: { id: string }[] }).result ?? []).map((s) => s.id)
    expect(ids).not.toContain('s_sibling')
  })
})
