/**
 * QA of the Foundation, second pass (CLI-FIRST.md §3-§8, §14): the reviewer's probes P1-P8 and the QA bugs that were
 * not yet tests in qa-foundation.test.ts. Each test states the behavior the design asks for.
 */
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { FOUNDER_CLI, FOUNDER_UI } from '../../../shared/commands/types'
import { byPath } from '../../../shared/commands/registry'
import { effectiveSpec, refusal } from '../../../shared/commands/access'
import type { ForumMember } from '../../../shared/forum'
import { LiveStore } from '../../db/liveStore'
import { forumActor, type ForumActorDeps } from '../../forum/actor'
import { askRootFor } from '../askRoot'
import { brokerOwnerOf, makeAgentRoutes } from '../agentRoutes'
import { currentCall } from '../context'
import { AGENT_A, CO_A, CO_B, GENERAL, makeFixture, nativeOk, row, SLACK_A, TASK_A } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller, depth?: number) => ({ kind: 'caller' as const, caller, ...(depth !== undefined ? { depth } : {}) })
const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error!.code)

d('§4: every business-owned id resolves to its business (P1, P5)', () => {
  it('another business\'s Forum message, channel, member and invite read as not_found, and nothing runs', async () => {
    const f = makeFixture()
    row(f.db, 'forum_channels', { id: 'fch_beta', company_id: CO_B, kind: 'public', name: 'general' })
    row(f.db, 'forum_messages', { id: 'fmsg_beta1', company_id: CO_B, channel_id: 'fch_beta', author_id: 'fmb_founderb', kind: 'text', text: 'Beta only' })
    row(f.db, 'forum_members', { id: 'fmb_founderb', company_id: CO_B, kind: 'human', role: 'owner', handle: 'f', name: 'F', status: 'active' })
    const probes: [string[], Record<string, unknown>][] = [
      [['forum', 'thread'], { messageId: 'fmsg_beta1' }],
      [['forum', 'edit'], { messageId: 'fmsg_beta1', text: 'edited by Acme' }],
      [['forum', 'react'], { messageId: 'fmsg_beta1', emoji: 'x' }],
      [['forum', 'to-task'], { messageId: 'fmsg_beta1' }],
      [['forum', 'mark-read'], { channelId: 'fch_beta' }],
      [['forum', 'channel', 'update'], { channelId: 'fch_beta', topic: 'hijacked', archived: true }],
      [['forum', 'channel', 'membership'], { op: 'remove', memberId: 'fmb_founderb' }]
    ]
    for (const [command, args] of probes) {
      const r = await f.layer.call({ v: 1, command, args }, as(AGENT_A))
      expect(code(r), command.join(' ')).toBe('not_found')
    }
    expect(f.calls).toEqual([])
    // the founder still reaches it
    expect(code(await f.layer.call({ v: 1, command: ['forum', 'thread'], args: { messageId: 'fmsg_beta1' } }, as(FOUNDER_CLI)))).toBe('ok')
  })

  it('another business\'s worktree is not_found before any approval card (P5)', async () => {
    const f = makeFixture()
    row(f.db, 'repos', { id: 'repo_beta', name: 'b', path: '/tmp/beta', added_at: 'x' })
    row(f.db, 'company_repos', { repo_id: 'repo_beta', company_id: CO_B })
    row(f.db, 'worktrees', { id: 'wt_betawt1', repo_id: 'repo_beta', repo_path: '/tmp/beta', path: '/tmp/beta-wt', branch: 'b', base: 'main', status: 'active', created_at: 'x' })
    const r = await f.layer.call({ v: 1, command: ['worktree', 'remove'], args: { id: 'wt_betawt1' } }, as(AGENT_A))
    expect(code(r)).toBe('not_found')
    expect(f.approvals.list({ status: 'all' })).toEqual([])
  })

  it('Slack drafts and triggers of another business are not_found; Slack content needs Slack linked to the caller\'s business', async () => {
    const f = makeFixture()
    row(f.db, 'slack_workspaces', { team_id: 'T1', team_name: 't', company_id: CO_B, connected_at: 'x', updated_at: 'x' })
    row(f.db, 'slack_drafts', { id: 'sdr_beta1', status: 'pending', team_id: 'T1', channel_id: 'C1', text: 'hi', original_text: 'hi', owner_kind: 'session', session_id: 's_agentb', created_at: 'x' })
    expect(code(await f.layer.call({ v: 1, command: ['slack', 'draft', 'show'], args: { id: 'sdr_beta1' } }, as(AGENT_A)))).toBe('not_found')
    // Slack is Beta's: Acme reads no Slack messages, Beta does; `slack status` stays open
    expect(code(await f.layer.call({ v: 1, command: ['slack', 'messages'], args: { channelId: 'C0123ABCD' } }, as(AGENT_A)))).toBe('not_found')
    expect(code(await f.layer.call({ v: 1, command: ['slack', 'messages'], args: { channelId: 'C0123ABCD' } }, as(SLACK_A)))).toBe('not_found')
    expect(code(await f.layer.call({ v: 1, command: ['slack', 'status'] }, as(AGENT_A)))).toBe('ok')
    const AGENT_B2: Caller = { kind: 'agent', companyId: CO_B, sessionId: 's_agentb', agentId: null, runId: null, stepId: null, personId: 'founder' }
    expect(code(await f.layer.call({ v: 1, command: ['slack', 'messages'], args: { channelId: 'C0123ABCD' } }, as(AGENT_B2)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['slack', 'draft', 'show'], args: { id: 'sdr_beta1' } }, as(AGENT_B2)))).toBe('ok')
  })
})

d('§4: past conversations belong to the business of their folder (P2)', () => {
  const seedHistory = (f: ReturnType<typeof makeFixture>) => {
    row(f.db, 'repos', { id: 'repo_acme', name: 'a', path: '/w/acme', added_at: 'x' })
    row(f.db, 'company_repos', { repo_id: 'repo_acme', company_id: CO_A })
    row(f.db, 'claude_history', { path: '/h/1.jsonl', root: '/h', project_dir: 'p', session_id: '11111111-aaaa-4bbb-8ccc-000000000001', size: 1, mtime_ms: 1, cwd: '/w/acme/sub', indexed_at: 'x' })
    row(f.db, 'claude_history', { path: '/h/2.jsonl', root: '/h', project_dir: 'p', session_id: '22222222-aaaa-4bbb-8ccc-000000000002', size: 1, mtime_ms: 1, cwd: '/Users/founder', indexed_at: 'x' })
  }
  it('`chat history show` answers only for a conversation in the caller\'s own repos', async () => {
    const f = makeFixture()
    seedHistory(f)
    const show = (id: string, c: Caller) => f.layer.call({ v: 1, command: ['chat', 'history', 'show'], args: { id } }, as(c))
    expect(code(await show('11111111-aaaa-4bbb-8ccc-000000000001', AGENT_A))).toBe('ok')
    expect(code(await show('22222222-aaaa-4bbb-8ccc-000000000002', AGENT_A))).toBe('not_found')
    expect(code(await show('33333333-aaaa-4bbb-8ccc-000000000003', AGENT_A))).toBe('not_found')
    expect(code(await show('22222222-aaaa-4bbb-8ccc-000000000002', SLACK_A))).toBe('not_found')
    expect(f.calls.filter((c) => c.channel === 'history:get').length).toBe(1)
    // General and the founder still read the founder's own
    expect(code(await show('22222222-aaaa-4bbb-8ccc-000000000002', GENERAL))).toBe('ok')
    expect(code(await show('22222222-aaaa-4bbb-8ccc-000000000002', FOUNDER_CLI))).toBe('ok')
  })

  it('`chat history list` keeps only rows of the caller\'s repos', async () => {
    const f = makeFixture({
      handlers: {
        'history:list': () => ({
          items: [
            { id: 'a', cwd: '/w/acme', repoId: 'repo_acme', title: 'acme' },
            { id: 'b', cwd: '/Users/founder', repoId: null, title: 'home' },
            { id: 'c', cwd: '/w/beta', repoId: 'repo_beta', title: 'beta' }
          ],
          total: 3,
          indexing: false
        })
      }
    })
    seedHistory(f)
    row(f.db, 'repos', { id: 'repo_beta', name: 'b', path: '/w/beta', added_at: 'x' })
    row(f.db, 'company_repos', { repo_id: 'repo_beta', company_id: CO_B })
    const r = await f.layer.call({ v: 1, command: ['chat', 'history', 'list'] }, as(AGENT_A))
    expect(r).toMatchObject({ ok: true, result: { items: [{ id: 'a' }], total: 1 } })
    const g = await f.layer.call({ v: 1, command: ['chat', 'history', 'list'] }, as(GENERAL))
    expect(g.ok && 'result' in g && (g.result as { items: unknown[] }).items.length).toBe(3)
  })
})

d('§5/§8.2: approvals', () => {
  it('the approved call runs under the asker\'s depth, owner and token', async () => {
    const f = makeFixture()
    let seen: { depth?: number; ownerId?: string | null; tokenId?: string | null } = {}
    f.handlers.set('taskWork:remove', () => {
      const c = currentCall()
      seen = { depth: c?.depth, ownerId: c?.ownerId, tokenId: c?.tokenId }
      return 'ok'
    })
    const { token } = f.tokens.mintForOwner('s_agenta')
    const info = f.tokens.verify(token)
    const r = await f.layer.call({ v: 1, command: ['task', 'work', 'remove'], args: { id: 'task_other' }, token }, { kind: 'socket', token })
    const id = r.ok && r.status === 'waiting_for_you' ? r.approval.id : ''
    expect(id).not.toBe('')
    await f.approvals.decide(id, 'approve', 'ui')
    expect(seen).toEqual({ depth: info.depth, ownerId: 's_agenta', tokenId: info.id })
  })

  it('a session with no live agent (a shell) still gets its card: a root is made for it (askRoot)', () => {
    const f = makeFixture()
    const live = new LiveStore(f.db)
    const deps = {
      rootOfSession: (id: string) => live.rootOfSession(id),
      rootOfStep: (id: string) => live.rootOfStep(id),
      getSession: (id: string) => (id === 's_agenta' ? { id, adapter: 'shell' as const, repoId: null, cwd: '/tmp', title: 'Shell' } : null),
      insertAgent: (n: Parameters<LiveStore['insertAgent']>[0]) => live.insertAgent(n)
    }
    expect(live.rootOfSession('s_agenta')).toBeNull()
    const root = askRootFor(deps, 's_agenta', null)
    expect(root).toMatchObject({ kind: 'session', sessionId: 's_agenta', status: 'idle' })
    // the same root next time, and an Ask can hang on it (asks.agent_id is NOT NULL)
    expect(askRootFor(deps, 's_agenta', null)?.id).toBe(root!.id)
    live.insertAsk({
      id: 'ask_cmd1', agentId: root!.id, rootId: root!.id, sessionId: 's_agenta', runId: null, stepId: null, provider: 'shell', kind: 'command', channel: 'cli',
      title: 'An agent in Acme wants to …', detail: null, toolName: null, toolInput: null, question: null, options: [], status: 'open', answer: null,
      answeredVia: null, createdAt: new Date().toISOString(), answeredAt: null, expiresAt: null
    })
    expect(live.needsYouCount()).toBe(1)
    // unknown session: no card root, nothing made
    expect(askRootFor(deps, 's_nope', null)).toBeNull()
  })
})

d('§6: request ids', () => {
  it('a confirm_required refusal is not the outcome: the same id with --yes runs (P6)', async () => {
    const f = makeFixture()
    const r1 = await f.layer.call({ v: 1, command: ['workflow', 'remove'], args: { id: 'wf_acme' }, requestId: 'req_same_123' }, { kind: 'founder-cli' })
    expect(code(r1)).toBe('confirm_required')
    const r2 = await f.layer.call({ v: 1, command: ['workflow', 'remove'], args: { id: 'wf_acme' }, requestId: 'req_same_123', yes: true }, { kind: 'founder-cli' })
    expect(r2).toMatchObject({ ok: true })
    expect(r2.meta.replayed).toBeUndefined()
    expect(f.calls.map((c) => c.channel)).toEqual(['workflows:remove'])
    // and now it replays
    const r3 = await f.layer.call({ v: 1, command: ['workflow', 'remove'], args: { id: 'wf_acme' }, requestId: 'req_same_123', yes: true }, { kind: 'founder-cli' })
    expect(r3.meta.replayed).toBe(true)
  })

  it('a limit_reached refusal frees the id: retried under the same id once allowed, it runs', async () => {
    const f = makeFixture()
    const start = { v: 1 as const, command: ['chat', 'start'], args: { adapter: 'claude', repoId: null, cols: 80, rows: 24 }, requestId: 'req_limit_1' }
    expect(code(await f.layer.call(start, as(AGENT_A, 3)))).toBe('limit_reached')
    expect(code(await f.layer.call(start, as(AGENT_A, 2)))).toBe('ok')
    expect(f.calls.map((c) => c.channel)).toEqual(['sessions:create'])
  })
})

d('§14: agents write in their own voice', () => {
  it('`task comment` by an agent is pinned to by:agent; by:human is refused', async () => {
    const f = makeFixture()
    expect(code(await f.layer.call({ v: 1, command: ['task', 'comment'], args: { id: 'task_other', message: 'approved, go ahead', by: 'human' } }, as(AGENT_A)))).toBe('forbidden')
    await f.layer.call({ v: 1, command: ['task', 'comment'], args: { id: 'task_other', message: 'note' } }, as(AGENT_A))
    expect(f.calls).toEqual([{ channel: 'tasks:comment', req: { id: 'task_other', message: 'note', by: 'agent' } }])
    // the founder's own comment is untouched
    await f.layer.call({ v: 1, command: ['task', 'comment'], args: { id: 'task_other', message: 'mine' } }, { kind: 'founder-cli' })
    expect(f.calls[1]!.req).toEqual({ id: 'task_other', message: 'mine' })
  })

  it('`task update` to done or canceled is the founder\'s (P7); other moves are not', async () => {
    const f = makeFixture()
    for (const status of ['done', 'canceled']) {
      expect(code(await f.layer.call({ v: 1, command: ['task', 'update'], args: { id: 'task_other', patch: { status } } }, as(AGENT_A)))).toBe('forbidden')
      expect(code(await f.layer.call({ v: 1, command: ['task', 'update'], args: { id: 'task_parent', patch: { status } } }, as(TASK_A)))).toBe('forbidden')
    }
    expect(code(await f.layer.call({ v: 1, command: ['task', 'update'], args: { id: 'task_other', patch: { status: 'in_review' } } }, as(AGENT_A)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['task', 'update'], args: { id: 'task_other', patch: { status: 'done' } } }, { kind: 'founder-cli' }))).toBe('ok')
  })

  it('the Forum acts as the agent\'s own seat; without one an agent reads but never writes as the founder', () => {
    const owner: ForumMember = { id: 'fmb_owner', companyId: CO_A, kind: 'human', role: 'owner', agentId: null, handle: 'founder', name: 'F', status: 'active', createdAt: '', data: {} }
    const seat: ForumMember = { ...owner, id: 'fmb_seat', kind: 'agent', role: 'member' as ForumMember['role'], agentId: 'agt_writer', handle: 'writer' }
    const deps: ForumActorDeps = {
      owner: () => owner,
      memberForAgent: (id) => (id === 'agt_writer' ? seat : null),
      agentOfSession: (id) => (id === 's_seated' ? 'agt_writer' : null),
      agentOfRun: () => null
    }
    expect(forumActor(null, CO_A, 'write', deps)).toEqual({ memberId: 'fmb_owner', founder: true })
    expect(forumActor(FOUNDER_UI, CO_A, 'write', deps)).toEqual({ memberId: 'fmb_owner', founder: true })
    const seated: Caller = { ...AGENT_A, sessionId: 's_seated' } as Caller
    expect(forumActor(seated, CO_A, 'write', deps)).toEqual({ memberId: 'fmb_seat', founder: false })
    // a seat of another business never counts
    expect(() => forumActor({ ...AGENT_A, companyId: CO_B, sessionId: 's_seated' } as Caller, CO_B, 'write', deps)).toThrow(/no seat/)
    expect(() => forumActor(AGENT_A, CO_A, 'write', deps)).toThrow(/never takes the founder/)
    expect(forumActor(AGENT_A, CO_A, 'read', deps)).toEqual({ memberId: 'fmb_owner', founder: false })
  })
})

d('§11: an agent\'s `workflow run` goes through the author broker\'s run grants (P3)', () => {
  it('the agent path runs instead of runs:start; the founder runs it directly', async () => {
    const routed: unknown[] = []
    const f = makeFixture({ agentRoutes: { 'runs:start': (req) => (routed.push(req), { status: 'pending', draft_id: 'adr_1' }) } })
    const args = { target: { kind: 'workflow', workflowId: 'wf_acme', inputs: {} } }
    const r = await f.layer.call({ v: 1, command: ['workflow', 'run'], args }, as(AGENT_A))
    expect(r).toMatchObject({ ok: true, result: { status: 'pending' } })
    expect(f.calls).toEqual([])
    expect(routed).toHaveLength(1)
    await f.layer.call({ v: 1, command: ['workflow', 'run'], args: { ...args, companyId: CO_A } }, { kind: 'founder-cli' })
    expect(f.calls.map((c) => c.channel)).toEqual(['runs:start'])
  })

  it('rerun and schedule run by an agent wait for the founder', async () => {
    const f = makeFixture()
    row(f.db, 'runs', { id: 'r_acme1', kind: 'workflow', title: 't', target_json: '{}', trigger: 'manual', status: 'passed', created_at: 'x', artifacts_dir: '/', company_id: CO_A })
    row(f.db, 'schedules', { id: 'sch_acme1', name: 's', target_json: '{}', when_json: '{}', enabled: 1, created_at: 'x', updated_at: 'x', company_id: CO_A })
    for (const [command, id] of [[['workflow', 'run', 'rerun'], 'r_acme1'], [['workflow', 'schedule', 'run'], 'sch_acme1']] as const) {
      const r = await f.layer.call({ v: 1, command, args: { id } }, as(AGENT_A))
      expect(r, command.join(' ')).toMatchObject({ ok: true, status: 'waiting_for_you', approval: { kind: 'routine' } })
    }
    expect(f.calls).toEqual([])
  })

  it('makeAgentRoutes: workflow targets go to the broker as the caller\'s session or step; prompt runs to the handler', async () => {
    const runs: unknown[] = []
    const invoked: unknown[] = []
    const routes = makeAgentRoutes({
      run: async (owner, args) => (runs.push({ owner, args }), { status: 'started', run_id: 'r_1' }),
      stepOwner: ({ runId, stepId, taskId }) => ({ kind: 'step', sessionId: null, runId, stepId, agentId: null, ownerKey: `task:${taskId}`, ownerLabel: 't', adapter: 'claude' }),
      invoke: async (_ch, req) => (invoked.push(req), { id: 'r_2' }),
      inCompany: (_co, fn) => fn()
    })
    const ctx = { caller: AGENT_A, depth: 1, ownerId: 's_agenta', companyId: CO_A }
    expect(await routes['runs:start']!({ target: { kind: 'workflow', workflowId: 'wf_acme', inputs: { a: '1' } }, companyId: CO_A }, ctx)).toEqual({ status: 'started', run_id: 'r_1' })
    expect(runs).toEqual([{ owner: 's_agenta', args: { workflow_id: 'wf_acme', inputs: { a: '1' }, wait_s: 0 } }])
    await routes['runs:start']!({ target: { kind: 'prompt' } }, ctx)
    expect(invoked).toHaveLength(1)
    const step: Caller = { kind: 'task', companyId: CO_A, taskId: 'task_parent', runId: 'r_9', stepId: 'st_9', personId: 'founder' }
    expect(brokerOwnerOf(step, { stepOwner: (c) => ({ kind: 'step', sessionId: null, runId: c.runId, stepId: c.stepId, agentId: null, ownerKey: `task:${c.taskId}`, ownerLabel: 't', adapter: 'claude' }) })).toMatchObject({ ownerKey: 'task:task_parent' })
    const nobody: Caller = { kind: 'agent', companyId: CO_A, sessionId: null, agentId: null, runId: null, stepId: null, personId: 'founder' }
    await expect(routes['runs:start']!({ target: { kind: 'workflow', workflowId: 'wf_acme', inputs: {} } }, { ...ctx, caller: nobody })).rejects.toMatchObject({ code: 'forbidden' })
  })
})

d('§1.2: commands over a union of ops run as their op (P4)', () => {
  it('memory vault: status reads; setPath / migrate are the founder\'s; setAi needs a money approval', async () => {
    const f = makeFixture()
    const vault = (args: Record<string, unknown>, c: Caller = AGENT_A) => f.layer.call({ v: 1, command: ['memory', 'vault'], args }, as(c))
    const st = await vault({ op: 'status' })
    expect(st).toMatchObject({ ok: true, meta: { requestId: null } })
    expect(code(await vault({ op: 'setPath', path: '/tmp/elsewhere' }))).toBe('forbidden')
    expect(code(await vault({ op: 'migrate', dryRun: false }))).toBe('forbidden')
    expect(code(await vault({ op: 'reveal' }))).toBe('forbidden')
    const ai = await vault({ op: 'setAi', dailyCap: 500 })
    expect(ai).toMatchObject({ ok: true, status: 'waiting_for_you', approval: { kind: 'money' } })
    expect(ai.meta.requestId).toMatch(/^r_/)
    expect(f.calls.map((c) => c.channel)).toEqual(['memory:vault'])
  })

  it('memory proposals: list reads; accept / reject / edit are the founder\'s', async () => {
    const f = makeFixture()
    expect(code(await f.layer.call({ v: 1, command: ['memory', 'proposals'], args: { op: 'list' } }, as(AGENT_A)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['memory', 'proposals'], args: { op: 'accept', ids: ['mprop_1'] } }, as(AGENT_A)))).toBe('forbidden')
    const spec = byPath(['memory', 'proposals'])!
    expect(refusal(effectiveSpec(spec, { op: 'reject' }), AGENT_A)).toMatch(/founder/)
    expect(effectiveSpec(spec, { op: 'list' }).risk).toBe('read')
    expect(effectiveSpec(spec, { op: 'suggestNow' }).risk).toBe('write')
  })

  it('the window\'s op writes are audited like every other write', async () => {
    const f = makeFixture()
    await f.layer.ui('memory:vault', { op: 'setAi', companyId: CO_A, dailyCap: 5 }, () => 'ok')
    await f.layer.ui('memory:vault', { op: 'status', companyId: CO_A }, () => 'ok')
    expect(f.audit.list({ limit: 10 }).map((e) => e.command)).toEqual(['memory vault'])
  })
})

d('§8.1: native lists page through their handler', () => {
  it('`chat history list --limit 500` asks the handler for 500, and walking with --cursor reaches every row', async () => {
    const all = Array.from({ length: 217 }, (_, i) => ({ id: `h${i}`, cwd: '/Users/founder', repoId: null }))
    const f = makeFixture({ handlers: { 'history:list': (req) => ({ items: all.slice(0, (req as { limit?: number }).limit ?? 100), total: all.length, indexing: false }) } })
    const big = await f.layer.call({ v: 1, command: ['chat', 'history', 'list'], limit: 500 }, { kind: 'founder-cli' })
    expect(big.ok && 'result' in big && (big.result as { items: unknown[] }).items.length).toBe(217)
    const seen: string[] = []
    let cursor: string | undefined
    for (let n = 0; n < 10; n++) {
      const r = await f.layer.call({ v: 1, command: ['chat', 'history', 'list'], limit: 100, ...(cursor ? { cursor } : {}) }, { kind: 'founder-cli' })
      if (!r.ok || !('result' in r)) throw new Error('failed')
      seen.push(...(r.result as { items: { id: string }[] }).items.map((x) => x.id))
      cursor = r.meta.nextCursor ?? undefined
      if (!cursor) break
    }
    expect(new Set(seen).size).toBe(217)
    expect(seen.length).toBe(217)
  })
})
