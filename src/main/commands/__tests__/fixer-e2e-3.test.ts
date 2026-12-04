/**
 * Fixes from the final whole-branch check of feat/cli-first (CLI-FIRST.md §3.3, §4, §5, §14):
 * - the founder-token decision: every write from the founder's paired terminal waits for a one-tap card that shows the
 *   exact command in full; reads stay instant; a tapped "trust this terminal for N minutes" (default off) lets plain
 *   writes through; keys stay names only; the token file is never uploaded;
 * - `task create` from an agent or a Slack run keeps the task rules (never done/canceled, source agent);
 * - General names a business by part of its name again (Hq's partial match, now in the command layer);
 * - full-content cards keep the whole request; a Slack draft's text is on its send card.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CallResult, Caller } from '../../../shared/commands/types'
import { FOUNDER_UI } from '../../../shared/commands/types'
import { COMMANDS, channelOf } from '../../../shared/commands/registry'
import { callHqAlias } from '../mcpAliases'
import { cardDetail } from '../approvals'
import { businessIdByName } from '../businessName'
import { uploadRefusal } from '../../artifactSave'
import { AGENT_A, CO_A, CO_B, GENERAL, makeFixture, nativeOk, row, SLACK_A, taskInput } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)
const approvalOf = (r: CallResult) => (r as { approval: { id: string; kind: string } }).approval

d('§3.3 the founder-token decision: a paired terminal writes only after the founder\'s tap', () => {
  it('a write waits for a card with the exact command and every argument; reads stay instant; approve runs it once', async () => {
    const created: unknown[] = []
    const f = makeFixture({ handlers: { 'tasks:create': (req) => (created.push(req), { id: 'task_new' }) } })
    const tok = { kind: 'socket' as const, token: f.tokens.mintDevice('founder terminal').token }
    expect(code(await f.layer.call({ v: 1, command: ['task', 'list'], args: { companyId: CO_A } }, tok))).toBe('ok')
    const brief = `A long brief ${'x'.repeat(5000)} END-OF-BRIEF`
    const w = await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'Fix the footer', brief, companyId: CO_A }, requestId: 'tc-terminal-01', wait: 0 }, tok)
    expect(code(w)).toBe('waiting_for_you')
    const ap = f.approvals.get(approvalOf(w).id)!
    expect(ap.kind).toBe('terminal')
    expect(ap.summary).toContain('Your terminal wants to run: principia task create')
    // in full: the card's body is the whole request (not a 300-character preview), with the command line on top
    const body = cardDetail(ap)
    expect(body.startsWith('principia task create')).toBe(true)
    expect(body).toContain('END-OF-BRIEF')
    expect(created).toEqual([])
    await f.approvals.decide(ap.id, 'approve', 'phone')
    expect(created).toHaveLength(1)
  })

  it('trust this terminal for N minutes: only through a tapped card, plain writes only, ends on time or on untrust', async () => {
    const created: unknown[] = []
    let trashed = 0
    const f = makeFixture({ handlers: { 'tasks:create': (req) => (created.push(req), { id: 'task_new' }), 'artifacts:trash': () => (trashed++, null) } })
    const device = f.tokens.mintDevice('founder terminal')
    const tok = { kind: 'socket' as const, token: device.token }
    const create = (n: number) => f.layer.call({ v: 1, command: ['task', 'create'], args: { title: `t${n}`, companyId: CO_A }, requestId: `trust-create-${n}0`, wait: 0 }, tok)
    // default off
    expect(code(await create(1))).toBe('waiting_for_you')
    // asking for trust is itself a card
    const t = await f.layer.call({ v: 1, command: ['app', 'cli-devices', 'trust'], args: { minutes: 15 }, requestId: 'trust-ask-01', wait: 0 }, tok)
    expect(code(t)).toBe('waiting_for_you')
    const tap = f.approvals.get(approvalOf(t).id)!
    expect(tap.summary).toContain('trusted for 15 minutes')
    expect(f.layer.trustedUntil(device.id)).toBe(0)
    const ok = await f.approvals.decide(tap.id, 'approve', 'ui')
    expect(ok.status).toBe('approved')
    expect(f.layer.trustedUntil(device.id)).toBeGreaterThan(0)
    // now a plain write runs at once
    expect(code(await create(2))).toBe('ok')
    expect(created).toHaveLength(1)
    // an irreversible one still asks (--yes: a card)
    const rm = await f.layer.call({ v: 1, command: ['workflow', 'remove'], args: { id: 'wf_acme' }, requestId: 'trust-remove-01', yes: true, wait: 0 }, tok)
    expect(code(rm)).toBe('waiting_for_you')
    expect(approvalOf(rm).kind).toBe('delete')
    // asking for more trust always asks
    expect(code(await f.layer.call({ v: 1, command: ['app', 'cli-devices', 'trust'], args: { minutes: 60 }, requestId: 'trust-ask-02', wait: 0 }, tok))).toBe('waiting_for_you')
    // another paired terminal is not trusted by it
    const other = { kind: 'socket' as const, token: f.tokens.mintDevice('other terminal').token }
    expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'o', companyId: CO_A }, requestId: 'trust-other-01', wait: 0 }, other))).toBe('waiting_for_you')
    // it ends on time
    f.clock.now += 16 * 60_000
    expect(code(await create(3))).toBe('waiting_for_you')
    // and on untrust (no card: it only takes power away)
    f.layer.trustTerminal(device.id, 10)
    expect(code(await f.layer.call({ v: 1, command: ['app', 'cli-devices', 'untrust'], requestId: 'trust-end-0001' }, tok))).toBe('ok')
    expect(code(await create(4))).toBe('waiting_for_you')
    expect(trashed).toBe(0)
  })

  it('trust never comes without the tap: the window, the in-process founder and a stale card cannot set it', async () => {
    const f = makeFixture()
    expect(code(await f.layer.call({ v: 1, command: ['app', 'cli-devices', 'trust'], args: { minutes: 5 }, requestId: 'trust-ui-00001' }, as(FOUNDER_UI)))).toBe('bad_request')
    const device = f.tokens.mintDevice('t')
    const w = await f.layer.call({ v: 1, command: ['app', 'cli-devices', 'trust'], args: { minutes: 999 }, requestId: 'trust-big-0001', wait: 0 }, { kind: 'socket', token: device.token })
    const decided = await f.approvals.decide(approvalOf(w).id, 'approve', 'ui')
    expect(decided.outcome && code(decided.outcome)).toBe('bad_request')
    expect(f.layer.trustedUntil(device.id)).toBe(0)
  })

  it('keys stay names only for the founder\'s terminal too, in every business; no command reveals or copies a value', async () => {
    const f = makeFixture({ handlers: { 'secrets:list': () => [{ name: 'STRIPE_KEY', value: 'sk_live_leak', label: null }] } })
    const tok = { kind: 'socket' as const, token: f.tokens.mintDevice('founder terminal').token }
    for (const co of [CO_A, CO_B]) {
      const r = await f.layer.call({ v: 1, command: ['keys', 'list'], args: { companyId: co } }, tok)
      expect(code(r)).toBe('ok')
      expect(JSON.stringify(r)).not.toContain('sk_live_leak')
      expect(JSON.stringify(r)).toContain('STRIPE_KEY')
    }
    const channels = new Set(COMMANDS.map(channelOf).filter(Boolean))
    expect(channels.has('secrets:reveal')).toBe(false)
    expect(channels.has('secrets:copy')).toBe(false)
  })
})

describe('§3.3 the founder token file is never readable through a command', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-e2e3-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))
  it('browser upload refuses a .token file even inside a business folder', () => {
    const file = path.join(tmp, 'founder.token')
    fs.writeFileSync(file, 'pt_secret\n')
    expect(uploadRefusal(file, [tmp])).toMatch(/key or a sign-in/)
    // a symlink with an innocent name to it is the token all the same
    const link = path.join(tmp, 'notes.txt')
    fs.symlinkSync(file, link)
    expect(uploadRefusal(link, [tmp])).toMatch(/key or a sign-in/)
  })
})

d('§14 task create keeps the task rules for agents and Slack runs', () => {
  it('done or canceled is refused; the source is the agent\'s; the founder is unchanged', async () => {
    const got: { task: Record<string, unknown> }[] = []
    const f = makeFixture({ handlers: { 'tasks:create': (req) => (got.push(req as never), { id: 'task_x' }) } })
    for (const caller of [AGENT_A, SLACK_A]) {
      expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'Ship it', status: 'done' } }, as(caller)))).toBe('forbidden')
      expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('Ship it', { status: 'canceled' }) } }, as(caller)))).toBe('forbidden')
      expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'Claim it', status: 'in_review' } }, as(caller)))).toBe('forbidden')
    }
    expect(got).toEqual([])
    expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'Real work' } }, as(AGENT_A)))).toBe('ok')
    expect(got[0]!.task).toMatchObject({ title: 'Real work', status: 'todo', source: 'agent', companyId: CO_A })
    expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('Triage me', { status: 'triage', source: 'manual' }) } }, as(SLACK_A)))).toBe('ok')
    expect(got[1]!.task).toMatchObject({ status: 'triage', source: 'agent' })
    // the founder files what they like
    expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'Done already', status: 'done', companyId: CO_A } }, as(FOUNDER_UI)))).toBe('ok')
    expect(got[2]!.task).toMatchObject({ status: 'done', source: 'manual' })
  })
})

d('§4 General names a business by part of its name', () => {
  it('business ask {business: "Acm"} reaches Hq with Acme; several matches ask back; a business agent learns nothing', async () => {
    const call = vi.fn((_tool: string, args: Record<string, unknown>) => ({ session_id: 's_new', company: args.company, status: 'working' }))
    const f = makeFixture({ cli: { hq: { overview: () => ({ companies: [] }), call } }, businesses: [{ id: CO_A, name: 'Acme' }, { id: CO_B, name: 'Beta Labs' }, { id: 'co_gamma', name: 'Acme Two' }] })
    // unique part: "Bet" is Beta Labs
    const r = await callHqAlias(f.layer, 's_general', 'hq_start_chat', { company: 'Bet', prompt: 'Write the newsletter' })
    expect(r).toMatchObject({ company: CO_B })
    // the exact name wins over a longer one that contains it
    await callHqAlias(f.layer, 's_general', 'hq_start_chat', { company: 'acme', prompt: 'x' })
    expect(call.mock.calls[1]![1]).toMatchObject({ company: CO_A })
    // two businesses hold "Acm": General is asked which
    const amb = await f.layer.call({ v: 1, command: ['business', 'ask'], args: { business: 'Acm', prompt: 'x' } }, as(GENERAL))
    expect(code(amb)).toBe('bad_request')
    expect(!amb.ok && amb.error.message).toContain('Acme Two')
    // a business agent naming part of another business's name: not found, nothing about names
    const leak = await f.layer.call({ v: 1, command: ['task', 'list'], args: { companyId: 'Bet' } }, as(AGENT_A))
    expect(code(leak)).toBe('not_found')
    expect(JSON.stringify(leak)).not.toContain('Beta')
    const amb2 = await f.layer.call({ v: 1, command: ['task', 'list'], args: { companyId: 'Acm' } }, as(AGENT_A))
    expect(code(amb2)).toBe('not_found')
    expect(JSON.stringify(amb2)).not.toContain('Two')
  })
  it('businessIdByName: id, name, unique part; none is null', () => {
    const all = [{ id: CO_A, name: 'Acme' }, { id: CO_B, name: 'Beta' }]
    expect(businessIdByName(all, CO_B)).toBe(CO_B)
    expect(businessIdByName(all, 'BETA')).toBe(CO_B)
    expect(businessIdByName(all, 'cm')).toBe(CO_A)
    expect(businessIdByName(all, 'zzz')).toBeNull()
    expect(() => businessIdByName([...all, { id: 'co_c', name: 'Acme EU' }], 'acm')).toThrow(/Acme EU/)
  })
})

d('§5 a card shows all of what it asks about', () => {
  it('a full-content card (a post, an email, money) keeps the whole request past 4,000 characters; approval show has it all', async () => {
    const f = makeFixture()
    const long = JSON.stringify({ text: `${'word '.repeat(2000)}THE-LAST-WORD` })
    expect(long.length).toBeGreaterThan(4000)
    const a = f.approvals.create({ requestId: 'full-card-0001', principal: 's_agenta', caller: AGENT_A, companyId: CO_A, command: 'slack draft decide', args: {}, argsRedacted: long, kind: 'public_post', summary: 'post' })
    expect(f.approvals.get(a.id)!.argsRedacted).toBe(long)
    const shown = await f.layer.call({ v: 1, command: ['approval', 'show'], args: { id: a.id } }, as(FOUNDER_UI))
    expect(JSON.stringify(shown)).toContain('THE-LAST-WORD')
    expect(cardDetail(f.approvals.get(a.id)!)).toContain('THE-LAST-WORD')
    // other cards stay a preview
    const b = f.approvals.create({ requestId: 'full-card-0002', principal: 's_agenta', caller: AGENT_A, companyId: CO_A, command: 'artifact trash', args: {}, argsRedacted: long, kind: 'delete', summary: 'del' })
    expect(f.approvals.get(b.id)!.argsRedacted.length).toBe(4000)
  })

  it('slack draft decide --decision send with no --text: the card shows the draft\'s text, and that text is what is sent', async () => {
    const sent: unknown[] = []
    let draftText = 'Hi Ana, the refund went out today.'
    const f = makeFixture({ handlers: { 'slack:draftGet': () => ({ draft: { id: 'sdr_1', text: draftText }, context: [], newSinceDraft: 0 }), 'slack:draftDecide': (req) => (sent.push(req), { id: 'sdr_1' }) } })
    f.db.prepare("INSERT INTO slack_drafts (id, status, team_id, channel_id, text, original_text, reason, owner_kind, session_id, owner_label, created_at, expires_at) VALUES ('sdr_1', 'pending', 'T', 'C1', 'x', 'x', 'r', 'session', 's_agenta', 'Agent', '2026-12-01', '2026-12-09')").run()
    row(f.db, 'slack_workspaces', { team_id: 'T', company_id: CO_A })
    const w = await f.layer.call({ v: 1, command: ['slack', 'draft', 'decide'], args: { id: 'sdr_1', decision: 'send' } }, as(AGENT_A))
    expect(code(w)).toBe('waiting_for_you')
    const ap = f.approvals.get(approvalOf(w).id)!
    expect(cardDetail(ap)).toContain('Hi Ana, the refund went out today.')
    // the draft changes after the card was raised: what was approved is what goes out
    draftText = 'Something else entirely'
    await f.approvals.decide(ap.id, 'approve', 'ui')
    expect(sent).toEqual([{ id: 'sdr_1', decision: 'send', text: 'Hi Ana, the refund went out today.' }])
  })

  it('a request too long to show whole gets no card at all', async () => {
    const f = makeFixture()
    const tok = { kind: 'socket' as const, token: f.tokens.mintDevice('founder terminal').token }
    const r = await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'x', brief: 'y'.repeat(70 * 1024), companyId: CO_A }, requestId: 'too-long-0001', wait: 0 }, tok)
    expect(code(r)).toBe('bad_request')
    expect(f.approvals.list({ status: 'pending' })).toEqual([])
  })
})
