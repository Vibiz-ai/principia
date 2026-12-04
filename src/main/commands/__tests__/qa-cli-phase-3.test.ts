/**
 * QA of the CLI phase, pass 3 (CLI-FIRST.md §13.2): found driving the built app (temp HIVE_USER_DATA, fake claude via
 * HIVE_CLAUDE_BIN) with the real `principia` CLI from shell sessions in Acme, Beta and General. Each `it.fails` states
 * the behavior the design asks for and starts failing (turn it into `it`) once its bug is fixed. Live reproductions are
 * in the comments.
 */
import { describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({
  local: new Map<string, (req: unknown, sender: unknown) => unknown>(),
  dialogCalls: 0
}))
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp' },
  BrowserWindow: { fromWebContents: () => null, getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: {
    // on macOS a message box with no parent window is NSAlert runModal: the main thread stops until someone clicks
    showMessageBox: () => {
      ipc.dialogCalls++
      return new Promise(() => {})
    }
  },
  shell: {}
}))
vi.mock('../../ipc', () => ({
  handle: (channel: string, fn: (req: unknown, sender: unknown) => unknown) => void ipc.local.set(channel, fn)
}))
vi.mock('../../log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
// fromBrief's launch input: the plan below is the test's, not a full OnboardingPlan (as in fromBrief.test.ts)
vi.mock('../../../shared/onboarding', async (load) => {
  const real = await load<typeof import('../../../shared/onboarding')>()
  return { ...real, LaunchInputSchema: { parse: (x: unknown) => x } }
})

import { registerTaskWorkHandlers } from '../../handlers/taskWork'
import type { Hive } from '../../hive'

describe('§2 step 9 / §5: an approved (or --yes) task work remove runs without a second, native confirm', () => {
  // live: as the Acme agent, `principia task work remove --id <AC-2> --request-id qa3remove01` -> exit 3, approval
  // ap_a195… (good). The founder then ran `principia approval approve ap_a195…` from Terminal: it hung 60 s and said
  // "Principia is not reachable" (exit 6). Dispatch re-ran the stored call through invokeLocal (no sender), and
  // taskWork:remove opened its own dialog.showMessageBox with no parent window (the Principia window was not focused).
  // `sample <pid>` showed the main thread in -[NSAlert runModal]: every later call (`principia status`, `task list`,
  // `ask list`, other agents, the phone) timed out until the app was killed. After the restart the approval read
  // `approved`, the agent's request stayed `waiting` and the Ask stayed open, and the worktree was still there.
  // The same handler path serves `task work merge` (X publish_code) and the founder's `--yes`; connections:disconnect
  // has the same native dialog.
  const hive = {
    company: { task: () => ({ id: 'task_1', identifier: 'AC-2', work: { worktreePath: '/tmp/wt', branch: 'hive/ac-2', startedAt: '2026-12-04T03:56:46.424Z' } }) },
    taskWork: { loss: async () => ({ exists: true, dirty: [], unpushed: [] }), removeWorktree: async () => ({ id: 'task_1' }) }
  } as unknown as Hive

  // fixed: dispatch marks an approved (or --yes) call confirmed (CallContext.confirmed); the handler's confirm is then
  // skipped, and with no window it never falls back to a windowless NSAlert (nativeConfirm.ts)
  it('taskWork:remove called with no window (dispatch after an approval) does not open a native dialog', async () => {
    const { runInCall } = await import('../context')
    registerTaskWorkHandlers(hive)
    const fn = ipc.local.get('taskWork:remove')!
    ipc.dialogCalls = 0
    const ctx = { caller: { kind: 'agent', companyId: 'co_a', personId: null } as never, command: 'task work remove', requestId: 'qa3remove01', depth: 1, tokenId: null, ownerId: 's_a', auditId: null, confirmed: true }
    const r = await Promise.race([
      Promise.resolve(runInCall(ctx, () => fn({ id: 'task_1' }, null))).then(() => 'done'),
      new Promise((res) => setTimeout(() => res('hung on a native dialog'), 200))
    ])
    expect(ipc.dialogCalls).toBe(0)
    expect(r).toBe('done')
  })
  it('taskWork:merge / remove with no confirm and no window are refused, never a windowless alert', async () => {
    registerTaskWorkHandlers(hive)
    ipc.dialogCalls = 0
    await expect(Promise.resolve(ipc.local.get('taskWork:remove')!({ id: 'task_1' }, null))).rejects.toMatchObject({ code: 'confirm_required' })
    expect(ipc.dialogCalls).toBe(0)
  })
})

describe('§8.2: every command that starts an agent counts against the business\'s limits', () => {
  // live: as the Acme agent with 4 agent-started chats live (`principia chat start "agent chat N"` x4, the 5th was
  // limit_reached), `principia task start --id <task>` -> limit_reached, but `principia task work start --id <task>
  // --profile-id prof_…` -> ok: a 5th agent (run r_l3grb05tkp, cmd_started_by = the Acme session) started in a worktree.
  // taskWork:start is what `worktree create` (startsAgent) runs, so the limit is one command away. `agent open`
  // (chat:openAgent: "Open (or start) an agent's own chat") starts a session the same way.
  it('task work start and agent open are startsAgent (depth, concurrency and spend apply)', async () => {
    const { byPath } = await import('../../../shared/commands/registry')
    expect(byPath('worktree create')!.startsAgent).toBe(true)
    expect(byPath('task work start')!.startsAgent).toBe(true)
    expect(byPath('agent open')!.startsAgent).toBe(true)
  })
})

describe('§13.2.1: General\'s `business setup` says what it made', () => {
  // live: as General, `principia business setup "Delta QA" --brief "A QA test business selling widgets online"` ->
  // ok, result.departments ["Marketing"], result.agents [Site builder, Content writer]. hive.db had 0 company_departments
  // and 0 company_agents rows (a launch turns on companies and the vault, never departments: launch.ts stepFlags, so its
  // departments and agents steps are n/a). `principia business ask "Delta QA" "Draft one headline" --agent "Content
  // writer"` then failed: 'Delta QA has no agent called "Content writer"' (code internal). companyFromBrief reports the
  // plan, not what the launch created.
  it('agents and departments the launch did not create are not reported', async () => {
    const { companyFromBrief } = await import('../../onboarding/fromBrief')
    const plan = {
      departments: [{ key: 'mkt', name: 'Marketing', include: true }],
      agents: [{ name: 'Content writer', departmentKey: 'mkt', include: true }],
      tasks: [{ title: 'Draft a landing page', include: true }]
    }
    const out = await companyFromBrief(
      {
        readBrief: async () => ({ answers: {}, source: 'agent' as const }),
        plan: async () => ({ plan, source: 'agent' as const }) as never,
        launch: async () =>
          ({
            journalId: 'j1',
            companyId: 'co_new',
            status: 'done',
            steps: [
              { name: 'departments', status: 'skipped', created: [] },
              { name: 'agents', status: 'skipped', created: [] },
              { name: 'tasks', status: 'done', created: [{ kind: 'task', id: 'task_1' }] }
            ]
          }) as never,
        hold: async () => undefined,
        tz: 'UTC'
      },
      { name: 'Delta QA', brief: 'Widgets online' }
    )
    expect(out.agents).toEqual([])
    expect(out.departments).toEqual([])
  })
})

describe('§11: an agent\'s ask list is its own (ask list: M)', () => {
  // live: Acme shell s_cmde2ios7j ran `principia task work remove --id <AC-2>` (exit 3, Ask ask_xdzp07zm20 on that
  // session). From a sibling Acme shell (s_4h4xvrqvh4, also started by the founder) `principia ask list` printed
  // "ask_xdzp07zm20  An agent in Acme wants to remove a task's worktree …  [open]", while `principia approval list` (M)
  // printed "(none)" for the same card. The spec says "yours, or what you started".
  it.fails('a business agent does not see an Ask raised by a sibling session', async () => {
    const { makeFixture, AGENT_A, CO_A, nativeOk } = await import('./fixture')
    if (!nativeOk) return
    const f = makeFixture({
      handlers: {
        'asks:list': () => [
          { id: 'ask_mine', sessionId: 's_agenta', companyId: CO_A, title: 'mine', status: 'open' },
          { id: 'ask_sibling', sessionId: 's_sibling', companyId: CO_A, title: 'a sibling\'s', status: 'open' }
        ]
      }
    })
    const r = await f.layer.call({ v: 1, command: ['ask', 'list'], args: {} }, { kind: 'caller', caller: AGENT_A })
    expect(r.ok).toBe(true)
    const ids = ((r as { result: { id: string }[] }).result ?? []).map((a) => a.id)
    expect(ids).not.toContain('ask_sibling')
  })
})
