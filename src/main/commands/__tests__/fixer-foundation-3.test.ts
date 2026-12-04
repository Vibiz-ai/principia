/**
 * Fixes for the Foundation QA pass 3 and review: nested ids and folders resolve to their business, paging never loses
 * rows cut for size, `status` reports the peer check, secrets never reach the audit, General never reads a business's
 * keys / memory / connections activity, parallel starts cannot beat the concurrency limit, and an approval card shows
 * all of a public post.
 */
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { cardDetail, CARD_PREVIEW_CHARS } from '../approvals'
import { auditArgs } from '../audit'
import { bound, AGENT_MAX_BYTES } from '../paging'
import { foldersOf, idsOf } from '../scope'
import { AGENT_A, CO_A, CO_B, GENERAL, makeFixture, nativeOk, row } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: { ok: boolean; status?: string; error?: { code: string } }) => (r.ok ? (r.status ?? 'ok') : r.error!.code)

const draft = (extra: Record<string, unknown> = {}) => ({
  name: 'W',
  description: '',
  inputs: [],
  nodes: [{ id: 'task_review', label: 'n', after: [], cwd: null, timeoutMin: 5, type: 'shell', command: 'true' }],
  ...extra
})

describe('§4 helpers: ids at any depth, folders', () => {
  it('finds a workflowId two levels down and ids inside arrays, but not a node slug', () => {
    const ids = idsOf({ id: 'sch_1', input: { target: { workflowId: 'wf_x' } }, nodes: [{ id: 'task_review', departmentId: 'dep_1' }] })
    expect(ids.map((x) => x.id).sort()).toEqual(['dep_1', 'sch_1', 'wf_x'])
  })
  it('finds cwd, worktree.repo, repo-typed input defaults and target inputs; skips templates', () => {
    const f = foldersOf({
      cwd: '/a',
      draft: { worktree: { repo: 'repo_1' }, nodes: [{ cwd: '{{inputs.repo}}' }, { cwd: '/b/c' }], inputs: [{ name: 'repo', type: 'repo', default: '/d' }] },
      target: { inputs: { repo: '/e', note: 'hello' } }
    })
    expect(f.sort()).toEqual(['/a', '/b/c', '/d', '/e', 'repo_1'])
  })
})

d('§4: nested ids and folders of another business are not found', () => {
  const beta = (f: ReturnType<typeof makeFixture>) => {
    row(f.db, 'repos', { id: 'repo_beta', name: 'b', path: '/tmp/fixer-beta-repo', added_at: 'x' })
    row(f.db, 'company_repos', { repo_id: 'repo_beta', company_id: CO_B })
  }

  it('`workflow create` whose draft.worktree.repo is another business\'s repo is not_found, no card', async () => {
    const f = makeFixture()
    beta(f)
    const r = await f.layer.call({ v: 1, command: ['workflow', 'create'], args: draft({ worktree: { repo: 'repo_beta' } }) }, as(AGENT_A))
    expect(code(r)).toBe('not_found')
    expect(f.approvals.list({ status: 'all' })).toEqual([])
  })

  it('`workflow update` whose draft.nodes[].cwd is inside another business\'s repo is not_found', async () => {
    const f = makeFixture()
    beta(f)
    const r = await f.layer.call({ v: 1, command: ['workflow', 'update'], args: { id: 'wf_acme', draft: draft({ nodes: [{ id: 'a', label: 'a', after: [], cwd: '/tmp/fixer-beta-repo/x', timeoutMin: 5, type: 'shell', command: 'true' }] }) } }, as(AGENT_A))
    expect(code(r)).toBe('not_found')
  })

  it('a node slug that looks like an id does not block the agent\'s own workflow create', async () => {
    const f = makeFixture()
    const r = await f.layer.call({ v: 1, command: ['workflow', 'create'], args: draft() }, as(AGENT_A))
    expect(code(r)).toBe('waiting_for_you')
  })

  it('`chat start --cwd` in a scratch folder (no repository) still runs', async () => {
    const f = makeFixture()
    beta(f)
    const r = await f.layer.call({ v: 1, command: ['chat', 'start'], args: { adapter: 'shell', cwd: '/tmp/fixer-scratch-nowhere', cols: 80, rows: 24 } }, as(AGENT_A))
    expect(code(r)).toBe('ok')
  })

  it('`chat start --cwd` through `..` into another business\'s repo is not_found', async () => {
    const f = makeFixture()
    beta(f)
    const r = await f.layer.call({ v: 1, command: ['chat', 'start'], args: { adapter: 'shell', cwd: '/tmp/other/../fixer-beta-repo', cols: 80, rows: 24 } }, as(AGENT_A))
    expect(code(r)).toBe('not_found')
  })
})

d('§8.1: paging after the size cap', () => {
  it('a cut page carries a hint and its cursor starts at the first row left out', async () => {
    const tasks = Array.from({ length: 60 }, (_, i) => ({ id: `task_h${String(i).padStart(3, '0')}`, companyId: CO_A, title: `t${i}`, description: 'y'.repeat(9000) }))
    const f = makeFixture({ handlers: { 'tasks:list': () => tasks } })
    const r1 = await f.layer.call({ v: 1, command: ['task', 'list'], args: {} }, as(AGENT_A))
    if (!r1.ok || !('result' in r1)) throw new Error('no result')
    const n = (r1.result as unknown[]).length
    expect(n).toBeLessThan(50)
    expect(r1.meta.truncated).toBe(true)
    expect(r1.meta.hint).toMatch(/cut/)
    const r2 = await f.layer.call({ v: 1, command: ['task', 'list'], args: {}, cursor: r1.meta.nextCursor! }, as(AGENT_A))
    if (!r2.ok || !('result' in r2)) throw new Error('no result')
    expect((r2.result as { id: string }[])[0]!.id).toBe(tasks[n]!.id)
  })

  it('a single row over the cap comes back as a stub so the cursor moves on', () => {
    const b = bound([{ id: 'task_huge', a: 'z'.repeat(60_000), b: 'z'.repeat(60_000), c: 'z'.repeat(60_000), e: 'z'.repeat(60_000), g: 'z'.repeat(60_000) }], AGENT_MAX_BYTES)
    expect(b.kept).toBe(1)
    expect((b.result as { id: string; truncated: boolean }[])[0]).toMatchObject({ id: 'task_huge', truncated: true })
  })
})

d('§3.3: status reports the peer check', () => {
  it('peerCheck: ok', async () => {
    const f = makeFixture({ peerStatus: 'ok', handlers: { 'app:status': () => ({ runningSessions: 0 }) } })
    const r = await f.layer.call({ v: 1, command: ['status'] }, as(AGENT_A))
    expect(r.ok && 'result' in r && (r.result as { peerCheck: string }).peerCheck).toBe('ok')
  })
  it('peerCheck: unavailable when the addon is missing', async () => {
    const f = makeFixture({ peerStatus: 'unavailable', handlers: { 'app:status': () => ({ runningSessions: 0 }) } })
    const r = await f.layer.call({ v: 1, command: ['status'] }, { kind: 'founder-cli' })
    expect(r.ok && 'result' in r && (r.result as { peerCheck: string }).peerCheck).toBe('unavailable')
  })
})

d('§7, §14: secrets never reach the audit', () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['cloud:machineCreate', { provider: 'hetzner', token: 'HETZNER_SECRET_123', bring: { github: false, keys: false, claude: false, codex: false } }, 'HETZNER_SECRET_123'],
    ['cloud:move', { companyId: CO_A, workflows: [], schedules: [], repos: [{ id: 'repo_x', token: 'ghp_SECRETGH' }], keys: [], connections: [] }, 'ghp_SECRETGH'],
    ['cloud:machineOptions', { provider: 'hetzner', token: 'OPT_SECRET_9' }, 'OPT_SECRET_9'],
    ['linear:preview', { companyId: CO_A, teamId: 'T', key: 'lin_api_SECRET' }, 'lin_api_SECRET']
  ]
  for (const [channel, req, secret] of cases) {
    it(`${channel}: the token is not in the audit, and General cannot read it`, async () => {
      const f = makeFixture()
      await f.layer.ui(channel, req, () => ({ ok: true }))
      const all = JSON.stringify(f.db.prepare('SELECT args_redacted FROM cmd_audit').all())
      expect(all).not.toContain(secret)
      const r = await f.layer.call({ v: 1, command: ['activity', 'list'] }, as(GENERAL))
      expect(JSON.stringify(r)).not.toContain(secret)
    })
  }
  it('a secret-named field on any channel is dropped at any depth', () => {
    const a = JSON.stringify(auditArgs('some:channel', { name: 'n', deep: { list: [{ apiKey: 'AK1', botToken: 'BT1', password: 'PW1' }] } }))
    expect(a).not.toMatch(/AK1|BT1|PW1/)
    expect(a).toContain('"name":"n"')
  })
})

d('§4: General never reads a business\'s keys, memory or connections activity', () => {
  it('a memory note shows to General without its args', async () => {
    const f = makeFixture()
    await f.layer.ui('memory:note', { companyId: CO_A, text: 'Acme secret plan: buy Beta' }, () => ({ ok: true }))
    const r = await f.layer.call({ v: 1, command: ['activity', 'list'] }, as(GENERAL))
    expect(r.ok).toBe(true)
    expect(JSON.stringify(r)).not.toContain('secret plan')
    const rows = ('result' in r ? r.result : []) as { command: string; args: string | null; id: string }[]
    const note = rows.find((x) => x.command.startsWith('memory'))!
    expect(note.args).toBeNull()
    const one = await f.layer.call({ v: 1, command: ['activity', 'show'], args: { id: note.id } }, as(GENERAL))
    expect(JSON.stringify(one)).not.toContain('secret plan')
    // the founder still sees it all
    const mine = await f.layer.call({ v: 1, command: ['activity', 'list'] }, { kind: 'founder-cli' })
    expect(JSON.stringify(mine)).toContain('secret plan')
  })
})

d('§8.2: parallel starts cannot beat the concurrency limit', () => {
  it('10 parallel `chat start` calls run at most 4', async () => {
    let n = 0
    const f = makeFixture({
      handlers: {
        'sessions:create': async () => {
          await new Promise((r) => setTimeout(r, 5))
          const id = `s_par${n++}`
          row(f.db, 'sessions', { id, title: id, profile_id: 'prof_1', adapter: 'shell', cwd: '/tmp', status: 'running', cols: 80, rows: 24, started_at: 'x', artifacts_dir: '/tmp', log_path: '/tmp/l', company_id: CO_A, cmd_started_by: 's_agenta' })
          return { id }
        }
      }
    })
    const rs = await Promise.all(Array.from({ length: 10 }, () => f.layer.call({ v: 1, command: ['chat', 'start'], args: { adapter: 'shell', cols: 80, rows: 24 } }, as(AGENT_A))))
    expect(rs.filter((r) => code(r) === 'ok').length).toBe(4)
    expect(rs.filter((r) => code(r) === 'limit_reached').length).toBe(6)
    expect(n).toBe(4)
    // the slots are released: with the 4 live, the next call is refused by the db count alone
    expect(code(await f.layer.call({ v: 1, command: ['chat', 'start'], args: { adapter: 'shell', cols: 80, rows: 24 } }, as(AGENT_A)))).toBe('limit_reached')
  })
})

d('§5: an approval card shows all of a public post', () => {
  it('`slack draft decide` with a 3000-character text: the card holds every character', async () => {
    const f = makeFixture()
    row(f.db, 'slack_workspaces', { team_id: 'T1', team_name: 't', company_id: CO_A, connected_at: 'x', updated_at: 'x' })
    row(f.db, 'slack_drafts', { id: 'sdr_a1', status: 'pending', team_id: 'T1', channel_id: 'C1', text: 'hi', original_text: 'hi', owner_kind: 'session', session_id: 's_agenta', created_at: 'x' })
    const text = `${'word '.repeat(599)}END!`
    const r = await f.layer.call({ v: 1, command: ['slack', 'draft', 'decide'], args: { id: 'sdr_a1', decision: 'send', text } }, as(AGENT_A))
    expect(code(r)).toBe('waiting_for_you')
    const a = f.approvals.list({ status: 'all' })[0]!
    expect(a.kind).toBe('public_post')
    const detail = cardDetail(a)
    expect(detail).toContain(text)
    expect(detail.length).toBeGreaterThan(3000)
  })
  it('other kinds keep a short preview', () => {
    expect(cardDetail({ kind: 'delete', argsRedacted: 'x'.repeat(1000) }).length).toBe(CARD_PREVIEW_CHARS)
  })
})
