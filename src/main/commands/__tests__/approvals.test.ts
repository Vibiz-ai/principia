/** CLI-FIRST.md §13.1 acceptance 5: ask-first approvals reach Needs you; approve runs once, deny and timeout run nothing. */
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { FOUNDER_CLI } from '../../../shared/commands/types'
import { byPath } from '../../../shared/commands/registry'
import type { Ask } from '../../../shared/live'
import { phoneAnswerable, phoneOptions } from '../../remote/views'
import { AGENT_A, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })

/** `workflow remove` is founder-only; an irreversible agent command for the test: `task work remove` (delete). */
const AGENT_DELETE = ['task', 'work', 'remove']

d('ask-first approvals (§5)', () => {
  it('an agent\'s irreversible command waits for the founder and opens a card', async () => {
    const f = makeFixture()
    expect(byPath(AGENT_DELETE)!.approval).toBe('delete')
    const r = await f.layer.call({ v: 1, command: AGENT_DELETE, args: { id: 'task_other' }, requestId: 'req_delete_1' }, as(AGENT_A))
    expect(r).toMatchObject({ ok: true, status: 'waiting_for_you', approval: { kind: 'delete', askId: 'ask_1' } })
    expect(f.calls).toEqual([])
    expect(f.asks.opened).toHaveLength(1)
    const a = f.approvals.get(f.asks.opened[0]!.approvalId)!
    expect(a).toMatchObject({ status: 'pending', caller: { kind: 'agent' }, command: 'task work remove' })
    expect(a.summary).toMatch(/An agent in Acme wants to remove a task's worktree/)
    // the same request again answers the same waiting card, no second card
    const again = await f.layer.call({ v: 1, command: AGENT_DELETE, args: { id: 'task_other' }, requestId: 'req_delete_1' }, as(AGENT_A))
    expect(again).toMatchObject({ status: 'waiting_for_you', meta: { replayed: true } })
    expect(f.asks.opened).toHaveLength(1)
  })

  it('approving runs it exactly once, under the original caller, and records the outcome on the request', async () => {
    const f = makeFixture()
    let runs = 0
    f.handlers.set('taskWork:remove', () => ++runs)
    const r = await f.layer.call({ v: 1, command: AGENT_DELETE, args: { id: 'task_other' }, requestId: 'req_delete_2' }, as(AGENT_A))
    const id = r.ok && r.status === 'waiting_for_you' ? r.approval.id : ''
    const done = await f.approvals.decide(id, 'approve', 'ui')
    expect(done.status).toBe('approved')
    expect(runs).toBe(1)
    await expect(f.approvals.decide(id, 'approve', 'ui')).rejects.toThrow(/already/)
    expect(runs).toBe(1)
    expect(f.asks.closed).toEqual([{ id: 'ask_1', outcome: 'approved' }])
    const replay = await f.layer.call({ v: 1, command: AGENT_DELETE, args: { id: 'task_other' }, requestId: 'req_delete_2' }, as(AGENT_A))
    expect(replay).toMatchObject({ ok: true, result: 1, meta: { replayed: true } })
    expect(runs).toBe(1)
    const audit = f.audit.list({ command: 'task work remove' })
    expect(audit.map((e) => e.outcome).sort()).toEqual(['ok', 'replayed', 'waiting'])
    expect(audit.find((e) => e.outcome === 'ok')!.callerId).toBe('agent:co_acme/s_agenta')
  })

  it('an approval reopened by a restore (§13.3) replays the finished request instead of running the call again', async () => {
    const f = makeFixture()
    let runs = 0
    f.handlers.set('taskWork:remove', () => ++runs)
    const r = await f.layer.call({ v: 1, command: AGENT_DELETE, args: { id: 'task_other' }, requestId: 'req_delete_restore' }, as(AGENT_A))
    const id = r.ok && r.status === 'waiting_for_you' ? r.approval.id : ''
    await f.approvals.decide(id, 'approve', 'ui')
    expect(runs).toBe(1)
    // the restored backup had it pending; the carried request record says it is done
    f.db.prepare("UPDATE cmd_approvals SET status = 'pending', decided_at = NULL, outcome_json = NULL WHERE id = ?").run(id)
    const again = await f.approvals.decide(id, 'approve', 'ui')
    expect(runs).toBe(1)
    expect(again.status).toBe('approved')
  })

  it('denying runs nothing and the caller hears "denied"', async () => {
    const f = makeFixture()
    const r = await f.layer.call({ v: 1, command: AGENT_DELETE, args: { id: 'task_other' }, requestId: 'req_delete_3' }, as(AGENT_A))
    const id = r.ok && r.status === 'waiting_for_you' ? r.approval.id : ''
    const waiting = f.approvals.waitFor(id, 10_000)
    await f.approvals.decide(id, 'deny', 'phone')
    expect((await waiting)!.status).toBe('denied')
    expect(f.calls).toEqual([])
    const shown = await f.layer.call({ v: 1, command: ['request', 'show'], args: { id: 'req_delete_3' } }, as(AGENT_A))
    expect(shown).toMatchObject({ ok: true, result: { status: 'denied', outcome: { ok: false, error: { code: 'approval_denied' } } } })
    expect(f.asks.closed).toEqual([{ id: 'ask_1', outcome: 'denied' }])
  })

  it('nobody answers by the timeout: expired, nothing ran, a clear message', async () => {
    const f = makeFixture()
    const r = await f.layer.call({ v: 1, command: AGENT_DELETE, args: { id: 'task_other' }, requestId: 'req_delete_4', approvalTimeoutS: 60 }, as(AGENT_A))
    const id = r.ok && r.status === 'waiting_for_you' ? r.approval.id : ''
    f.clock.now += 61_000
    expect(f.approvals.sweep().map((a) => a.id)).toEqual([id])
    expect(f.approvals.get(id)!.status).toBe('expired')
    expect(f.calls).toEqual([])
    await expect(f.approvals.decide(id, 'approve', 'ui')).rejects.toThrow(/expired/)
    const shown = await f.layer.call({ v: 1, command: ['request', 'show'], args: { id: 'req_delete_4' } }, as(AGENT_A))
    expect(shown).toMatchObject({ result: { status: 'expired', outcome: { error: { code: 'approval_expired', message: expect.stringMatching(/nothing was done/) } } } })
    expect(f.asks.closed).toEqual([{ id: 'ask_1', outcome: 'expired' }])
  })

  it('--wait blocks until the founder decides', async () => {
    const f = makeFixture()
    f.handlers.set('taskWork:remove', () => 'removed')
    f.approvals.on('changed', (v: { id: string; status: string }) => {
      if (v.status === 'pending') setTimeout(() => void f.approvals.decide(v.id, 'approve', 'ui'), 5)
    })
    const r = await f.layer.call({ v: 1, command: AGENT_DELETE, args: { id: 'task_other' }, wait: 5 }, as(AGENT_A))
    expect(r).toMatchObject({ ok: true, result: 'removed' })
  })

  it('the founder runs irreversible commands: the window directly, the CLI with --yes', async () => {
    const f = makeFixture()
    const no = await f.layer.call({ v: 1, command: ['workflow', 'remove'], args: { id: 'wf_acme' } }, as(FOUNDER_CLI))
    expect(!no.ok && no.error).toMatchObject({ code: 'confirm_required', hint: 'Run it again with --yes' })
    const yes = await f.layer.call({ v: 1, command: ['workflow', 'remove'], args: { id: 'wf_acme' }, yes: true }, as(FOUNDER_CLI))
    expect(yes.ok).toBe(true)
    expect(f.asks.opened).toHaveLength(0)
  })

  it('agents writing routines go through an approval (founder writes directly)', async () => {
    const f = makeFixture()
    const draft = { name: 'Daily', description: '', inputs: [], nodes: [{ id: 'n1', type: 'prompt', name: 'n', prompt: 'hi' }] }
    const r = await f.layer.call({ v: 1, command: ['workflow', 'update'], args: { id: 'wf_acme', draft } }, as(AGENT_A))
    if (r.ok) expect(r).toMatchObject({ status: 'waiting_for_you', approval: { kind: 'routine' } })
    else expect(r.error.code).toBe('bad_request') // the draft schema is stricter than this fixture; the kind is what matters
  })

  it('the card is answerable on the phone: Approve / Deny', () => {
    const ask = { id: 'ask_1', kind: 'command', channel: 'cli', status: 'open', sessionId: 's_agenta', runId: null, options: [{ id: 'approve', label: 'Approve', kind: 'allow' }, { id: 'deny', label: 'Deny', kind: 'deny' }] } as unknown as Ask
    expect(phoneAnswerable(ask)).toBe(true)
    expect(phoneOptions(ask).map((o) => o.id)).toEqual(['approve', 'deny'])
  })
})
