/**
 * CLI-FIRST.md §13.5 (the Extras phase) through dispatch: the browser ops on the caller's own tabs, `browser cookies
 * clear` asking first, `open-url` (http(s) only, 3 a minute for agents, audited), `artifact share` (an approval, and
 * cloud_not_linked before any card when no cloud is linked), and `sim …` with files into the business's artifacts.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallResult, Caller } from '../../../shared/commands/types'
import { exitCodeOf, FOUNDER_CLI, FOUNDER_UI } from '../../../shared/commands/types'
import { byPath, pathKey } from '../../../shared/commands/registry'
import { refusal } from '../../../shared/commands/access'
import type { BrowserTool, BrowserToolResult } from '../../../shared/browser'
import type { ShareCreateRequest, ShareView } from '../../../shared/cloud'
import type { Artifact } from '../../../shared/types'
import { HiveError } from '../../../shared/errors'
import type { ExtrasHost } from '../composite/extras'
import { browserScopeOf, OPEN_URL_PER_MINUTE, shareSeconds } from '../composite/extras'
import { Simctl, type SimExec } from '../../sim/simctl'
import { AGENT_A, AGENT_B, CO_A, CO_B, GENERAL, makeFixture, nativeOk, row, SLACK_A, TASK_A, type Fixture } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const result = <T = Record<string, unknown>>(r: CallResult): T => (r.ok && !r.status ? r.result : undefined) as T
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)

let tmp: string
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'principia-extras-')))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

interface FakeHost extends ExtrasHost {
  runs: { companyId: string; scope: string; agent: string; tool: BrowserTool; args: unknown }[]
  cleared: { companyId: string; filter: unknown }[]
  opened: string[]
  shares: (ShareCreateRequest & { id: string })[]
  deleted: string[]
  indexed: [string, string][]
  linked: boolean
}

function host(g: () => Fixture, o: { sim?: Simctl | null; tool?: (tool: BrowserTool, args: unknown) => BrowserToolResult } = {}): FakeHost {
  const h: FakeHost = {
    runs: [],
    cleared: [],
    opened: [],
    shares: [],
    deleted: [],
    indexed: [],
    linked: false,
    browser: () => ({
      run: async (companyId, scope, agent, tool, args) => {
        h.runs.push({ companyId, scope, agent, tool, args })
        return o.tool ? o.tool(tool, args) : { content: [{ type: 'text', text: `${tool} done` }], data: { tool } }
      },
      clearCookies: async (companyId, filter) => (h.cleared.push({ companyId, filter }), 3)
    }),
    openExternal: async (url) => void h.opened.push(url),
    cloud: () => ({
      linked: h.linked,
      createShare: async (req) => {
        const id = `shr_${h.shares.length + 1}`
        h.shares.push({ ...req, id })
        return { id, companyId: req.companyId, artifactId: req.artifactId, name: req.name, mime: req.mime, bytes: Buffer.from(req.dataBase64, 'base64').length, createdAt: 'now', expiresAt: 'later', views: 0, url: `https://cloud.test/s/${'t'.repeat(43)}` }
      },
      listShares: async (companyId) => h.shares.filter((s) => !companyId || s.companyId === companyId).map((s) => ({ id: s.id, companyId: s.companyId }) as ShareView),
      deleteShare: async (id) => void h.deleted.push(id)
    }),
    artifact: (id) => {
      const r = g().db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as { id: string; path: string; name: string; mime: string; company_id: string } | undefined
      if (!r) throw new HiveError('not_found', 'Artifact not found')
      return { id: r.id, path: r.path, name: r.name, mime: r.mime, companyId: r.company_id } as Artifact
    },
    artifacts: {
      root: path.join(tmp, 'artifacts'),
      companyOf: (kind, id) => (g().db.prepare(`SELECT company_id AS c FROM ${kind === 'session' ? 'sessions' : 'runs'} WHERE id = ?`).get(id) as { c: string } | undefined)?.c,
      index: (abs, companyId) => (h.indexed.push([abs, companyId]), { id: `art_new${h.indexed.length}` } as Artifact)
    },
    sim: () => (o.sim === undefined ? null : o.sim)
  }
  return h
}

function setup(o: Parameters<typeof host>[1] = {}): { g: Fixture; h: FakeHost } {
  // eslint-disable-next-line prefer-const -- assigned after the closure that reads it is built
  let g!: Fixture
  const h = host(() => g, o)
  g = makeFixture({ extras: h })
  return { g, h }
}

function artifact(g: Fixture, id: string, company: string, body = 'hello'): string {
  const file = path.join(tmp, `${id}.txt`)
  fs.writeFileSync(file, body)
  row(g.db, 'artifacts', { id, path: file, rel_path: `x/${id}.txt`, name: `${id}.txt`, kind: 'code', mime: 'text/plain', bytes: body.length, mtime: 'now', created_at: 'now', company_id: company })
  return file
}

d('browser ops act on the caller\'s own tabs (§12.5)', () => {
  it('an agent\'s ops run in its own business on its own chat\'s tabs, whatever --scope says', async () => {
    const { g, h } = setup()
    const r = await g.layer.call({ v: 1, command: ['browser', 'eval'], args: { expression: 'document.title', scope: 'pane:s_agentb' } }, as(AGENT_A))
    expect(code(r)).toBe('ok')
    expect(h.runs[0]).toMatchObject({ companyId: CO_A, scope: 'pane:s_agenta', tool: 'browser_eval', args: { expression: 'document.title' } })
    expect(result(r)).toMatchObject({ tool: 'browser_eval', text: 'browser_eval done' })
    // a task run uses its task's tabs; General its own chat's, in the business it names
    await g.layer.call({ v: 1, command: ['browser', 'snapshot'] }, as(TASK_A))
    expect(h.runs[1]).toMatchObject({ companyId: CO_A, scope: 'task:task_parent', tool: 'browser_snapshot' })
    // General's browser is General's own: a business's profile (its sign-ins) is never General's (§4)
    expect(code(await g.layer.call({ v: 1, command: ['browser', 'pdf'], args: { companyId: 'Beta' } }, as(GENERAL)))).toBe('forbidden')
    expect(h.runs).toHaveLength(2)
    await g.layer.call({ v: 1, command: ['browser', 'pdf'] }, as(GENERAL))
    expect(h.runs[2]).toMatchObject({ companyId: 'co_personal', scope: 'pane:s_general', tool: 'browser_pdf', agent: 'General' })
  })

  it('maps every op to its tool (one copy of the logic: the principia-browser tools)', async () => {
    const { g, h } = setup()
    const cases: [string[], Record<string, unknown>, BrowserTool, Record<string, unknown>][] = [
      [['browser', 'cookies', 'list'], {}, 'browser_cookies', { action: 'list', values: false }],
      [['browser', 'cookies', 'set'], { url: 'https://a.test', name: 'n', value: 'v' }, 'browser_cookies', { action: 'set', url: 'https://a.test', name: 'n', value: 'v' }],
      [['browser', 'upload'], { ref: 'e1', files: '/x/a.png' }, 'browser_upload', { ref: 'e1', files: ['/x/a.png'] }],
      [['browser', 'select'], { ref: 'e2', values: 'red' }, 'browser_select', { ref: 'e2', values: ['red'] }],
      [['browser', 'download'], { url: 'https://a.test/f.pdf' }, 'browser_download', { url: 'https://a.test/f.pdf' }],
      [['browser', 'device'], { name: 'iphone-15' }, 'browser_device', { name: 'iphone-15' }],
      [['browser', 'back'], {}, 'browser_back', {}],
      [['browser', 'wait'], { for: 'time', seconds: 1 }, 'browser_wait', { for: 'time', seconds: 1 }]
    ]
    for (const [command, args, tool, want] of cases) {
      const r = await g.layer.call({ v: 1, command, args }, as(AGENT_A))
      expect(code(r), command.join(' ')).toBe('ok')
      expect(h.runs.at(-1), command.join(' ')).toMatchObject({ tool, args: want })
    }
  })

  it('the founder names a business (and may name whose tabs); a tool error is a bad_request with its words', async () => {
    const { g, h } = setup({ tool: (t) => (t === 'browser_click' ? { content: [{ type: 'text', text: 'No element e99. Take a new browser_snapshot.' }], isError: true } : { content: [{ type: 'text', text: 'ok' }] }) })
    expect(code(await g.layer.call({ v: 1, command: ['browser', 'snapshot'] }, as(FOUNDER_CLI)))).toBe('bad_request')
    const ok = await g.layer.call({ v: 1, command: ['browser', 'snapshot'], args: { companyId: CO_A, scope: 'task:task_parent' } }, as(FOUNDER_CLI))
    expect(code(ok)).toBe('ok')
    expect(h.runs[0]).toMatchObject({ companyId: CO_A, scope: 'task:task_parent', agent: 'You (terminal)' })
    expect(code(await g.layer.call({ v: 1, command: ['browser', 'snapshot'], args: { companyId: CO_A, scope: '../x' } }, as(FOUNDER_CLI)))).toBe('bad_request')
    const bad = await g.layer.call({ v: 1, command: ['browser', 'click'], args: { ref: 'e99' } }, as(AGENT_A))
    expect(bad.ok ? null : bad.error).toMatchObject({ code: 'bad_request', message: expect.stringContaining('No element e99') })
  })

  it('a Slack run has no browser; another business\'s name reads as not found', async () => {
    const { g, h } = setup()
    expect(code(await g.layer.call({ v: 1, command: ['browser', 'snapshot'] }, as(SLACK_A)))).toBe('forbidden')
    expect(code(await g.layer.call({ v: 1, command: ['browser', 'eval'], args: { expression: '1', companyId: CO_B } }, as(AGENT_A)))).toBe('not_found')
    expect(h.runs).toHaveLength(0)
  })

  it('cookies clear: an agent asks first; the founder\'s terminal needs --yes; it clears only that business', async () => {
    const { g, h } = setup()
    const w = await g.layer.call({ v: 1, command: ['browser', 'cookies', 'clear'], args: { domain: 'acme.test' } }, as(AGENT_A))
    expect(code(w)).toBe('waiting_for_you')
    expect(w.ok && w.status === 'waiting_for_you' ? w.approval.kind : null).toBe('delete')
    expect(h.cleared).toHaveLength(0)
    await g.approvals.decide((w as { approval: { id: string } }).approval.id, 'approve', 'ui')
    expect(h.cleared).toEqual([{ companyId: CO_A, filter: { domain: 'acme.test' } }])
    expect(code(await g.layer.call({ v: 1, command: ['browser', 'cookies', 'clear'], args: { companyId: CO_B } }, as(FOUNDER_CLI)))).toBe('confirm_required')
    const yes = await g.layer.call({ v: 1, command: ['browser', 'cookies', 'clear'], args: { companyId: CO_B }, yes: true }, as(FOUNDER_CLI))
    expect(result(yes)).toEqual({ removed: 3, business: CO_B })
  })

  it('the window\'s browser channels are pinned to the agent\'s own tabs too; the list of every chat\'s tabs is not an agent\'s', async () => {
    const { g } = setup()
    const r = await g.layer.call({ v: 1, command: ['browser', 'goto'], args: { companyId: CO_A, scope: 'pane:s_other', url: 'https://example.com' } }, as(AGENT_A))
    expect(code(r)).toBe('ok')
    expect(g.calls.at(-1)).toMatchObject({ channel: 'browser:navigate', req: { companyId: CO_A, scope: 'pane:s_agenta' } })
    expect(code(await g.layer.call({ v: 1, command: ['browser', 'scopes'], args: { companyId: CO_A } }, as(AGENT_A)))).toBe('forbidden')
    expect(code(await g.layer.call({ v: 1, command: ['browser', 'scopes'], args: { companyId: CO_A } }, as(FOUNDER_CLI)))).toBe('ok')
  })

  it('browserScopeOf', () => {
    expect(browserScopeOf(FOUNDER_UI, {})).toBe('founder')
    expect(browserScopeOf(AGENT_A, { scope: 'pane:x' })).toBe('pane:s_agenta')
    expect(browserScopeOf({ kind: 'agent', companyId: CO_A, sessionId: null, agentId: null, runId: 'r_1', stepId: 'st_1', personId: 'founder' }, {})).toBe('run:r_1')
    expect(() => browserScopeOf({ kind: 'slack', companyId: CO_A, runId: null, sessionId: null, triggerId: null, personId: 'founder' }, {})).toThrow()
  })
})

d('open-url (§12.5)', () => {
  it('opens http(s) only; an agent gets 3 a minute; every one is in the activity log', async () => {
    const { g, h } = setup()
    expect(code(await g.layer.call({ v: 1, command: ['open-url'], args: { url: 'ftp://x' } }, as(AGENT_A)))).toBe('forbidden')
    expect(code(await g.layer.call({ v: 1, command: ['open-url'], args: { url: 'file:///etc/passwd' } }, as(FOUNDER_CLI)))).toBe('forbidden')
    expect(code(await g.layer.call({ v: 1, command: ['open-url'], args: { url: 'not a url' } }, as(AGENT_A)))).toBe('bad_request')
    for (let i = 0; i < OPEN_URL_PER_MINUTE; i++) expect(code(await g.layer.call({ v: 1, command: ['open-url'], args: { url: `https://example.com/${i}` } }, as(AGENT_A)))).toBe('ok')
    const fourth = await g.layer.call({ v: 1, command: ['open-url'], args: { url: 'https://example.com/4' } }, as(AGENT_A))
    expect(code(fourth)).toBe('rate_limited')
    expect(exitCodeOf(fourth)).toBe(1)
    // the founder is not limited; another agent has its own budget; a minute later the agent may again
    expect(code(await g.layer.call({ v: 1, command: ['open-url'], args: { url: 'https://example.com/f' } }, as(FOUNDER_CLI)))).toBe('ok')
    expect(code(await g.layer.call({ v: 1, command: ['open-url'], args: { url: 'https://example.com/b' } }, as(AGENT_B)))).toBe('ok')
    g.clock.now += 61_000
    expect(code(await g.layer.call({ v: 1, command: ['open-url'], args: { url: 'https://example.com/5' } }, as(AGENT_A)))).toBe('ok')
    expect(h.opened).toEqual(['https://example.com/0', 'https://example.com/1', 'https://example.com/2', 'https://example.com/f', 'https://example.com/b', 'https://example.com/5'])
    const audited = g.audit.list({ command: 'open-url' })
    expect(audited.filter((e) => e.callerId === 'agent:co_acme/s_agenta').map((e) => e.outcome).sort()).toEqual(['error', 'error', 'error', 'ok', 'ok', 'ok', 'ok'])
    // a Slack run never opens links on the founder's screen
    expect(code(await g.layer.call({ v: 1, command: ['open-url'], args: { url: 'https://example.com' } }, as(SLACK_A)))).toBe('forbidden')
  })

  it('the window keeps its own channel (founder only)', () => {
    expect(byPath('app open-external')?.target).toEqual({ channel: 'app:openExternal' })
    expect(refusal(byPath('app open-external')!, AGENT_A)).toBeTruthy()
    expect(byPath('open-url')?.audience).toBe('agent')
  })
})

d('artifact share (§12.5)', () => {
  it('without a linked cloud: cloud_not_linked at once, no card, nothing recorded', async () => {
    const { g, h } = setup()
    artifact(g, 'art_a1', CO_A)
    const r = await g.layer.call({ v: 1, command: ['artifact', 'share'], args: { id: 'art_a1' }, requestId: 'req_share_001' }, as(AGENT_A))
    expect(r.ok ? null : r.error.code).toBe('cloud_not_linked')
    expect(g.approvals.list({ status: 'all' })).toHaveLength(0)
    expect(h.shares).toHaveLength(0)
    // the request id is free again: once the cloud is linked the same id goes on to the card
    h.linked = true
    expect(code(await g.layer.call({ v: 1, command: ['artifact', 'share'], args: { id: 'art_a1' }, requestId: 'req_share_001' }, as(AGENT_A)))).toBe('waiting_for_you')
  })

  it('an agent waits for the founder; approved, the file goes to the cloud and the link comes back', async () => {
    const { g, h } = setup()
    h.linked = true
    artifact(g, 'art_a1', CO_A, 'quarterly numbers')
    const w = await g.layer.call({ v: 1, command: ['artifact', 'share'], args: { id: 'art_a1', expires: '24h' } }, as(AGENT_A))
    expect(code(w)).toBe('waiting_for_you')
    expect(w.ok && w.status === 'waiting_for_you' ? w.approval.kind : null).toBe('public_post')
    expect(h.shares).toHaveLength(0)
    const decided = await g.approvals.decide((w as { approval: { id: string } }).approval.id, 'approve', 'ui')
    expect(decided.status).toBe('approved')
    expect(h.shares[0]).toMatchObject({ companyId: CO_A, artifactId: 'art_a1', name: 'art_a1.txt', mime: 'text/plain', expiresInS: 86400 })
    expect(Buffer.from(h.shares[0]!.dataBase64, 'base64').toString()).toBe('quarterly numbers')
    // denied: nothing is shared
    const w2 = await g.layer.call({ v: 1, command: ['artifact', 'share'], args: { id: 'art_a1' } }, as(AGENT_A))
    await g.approvals.decide((w2 as { approval: { id: string } }).approval.id, 'deny', 'ui')
    expect(h.shares).toHaveLength(1)
  })

  it('the founder\'s terminal confirms with --yes; another business\'s artifact is not found; bad expiry is refused', async () => {
    const { g, h } = setup()
    h.linked = true
    artifact(g, 'art_a1', CO_A)
    expect(code(await g.layer.call({ v: 1, command: ['artifact', 'share'], args: { id: 'art_a1' } }, as(FOUNDER_CLI)))).toBe('confirm_required')
    const ok = await g.layer.call({ v: 1, command: ['artifact', 'share'], args: { id: 'art_a1' }, yes: true }, as(FOUNDER_CLI))
    expect(result<{ url: string; id: string }>(ok)).toMatchObject({ id: 'shr_1', url: expect.stringMatching(/^https:\/\/cloud\.test\/s\//) })
    expect(code(await g.layer.call({ v: 1, command: ['artifact', 'share'], args: { id: 'art_a1' } }, as(AGENT_B)))).toBe('not_found')
    expect(code(await g.layer.call({ v: 1, command: ['artifact', 'share'], args: { id: 'art_a1', expires: '90d' } }, as(AGENT_A)))).toBe('bad_request')
    expect(shareSeconds(undefined)).toBe(7 * 86400)
    expect(shareSeconds('2h')).toBe(7200)
    expect(() => shareSeconds('10s')).toThrow()
  })

  it('shares and unshare stay in the business', async () => {
    const { g, h } = setup()
    h.linked = true
    h.shares.push({ id: 'shr_a', companyId: CO_A, artifactId: 'art_x', name: 'a', mime: 'text/plain', dataBase64: '' }, { id: 'shr_b', companyId: CO_B, artifactId: 'art_y', name: 'b', mime: 'text/plain', dataBase64: '' })
    expect(result<ShareView[]>(await g.layer.call({ v: 1, command: ['artifact', 'shares'] }, as(AGENT_A))).map((s) => s.id)).toEqual(['shr_a'])
    expect(code(await g.layer.call({ v: 1, command: ['artifact', 'unshare'], args: { id: 'shr_b' } }, as(AGENT_A)))).toBe('not_found')
    expect(code(await g.layer.call({ v: 1, command: ['artifact', 'unshare'], args: { id: 'shr_a' } }, as(AGENT_A)))).toBe('ok')
    expect(h.deleted).toEqual(['shr_a'])
  })
})

d('the iOS Simulator (§12.5)', () => {
  const LIST = JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [{ udid: 'U1', name: 'iPhone 17', state: 'Booted', isAvailable: true }] } })
  const exec: SimExec = async (args) => {
    if (args[0] === 'list') return { code: 0, stdout: LIST, stderr: '' }
    if (args[0] === 'io') fs.writeFileSync(args[4]!, 'PNG')
    return { code: 0, stdout: '', stderr: '' }
  }

  it('sim list for any caller of a business; sim screenshot writes an artifact in the caller\'s chat folder', async () => {
    const { g, h } = setup({ sim: new Simctl({ exec }) })
    const list = await g.layer.call({ v: 1, command: ['sim', 'list'] }, as(AGENT_A))
    expect(result<{ devices: { udid: string }[] }>(list).devices.map((x) => x.udid)).toEqual(['U1'])
    const shot = await g.layer.call({ v: 1, command: ['sim', 'screenshot'], args: { name: 'home' } }, as(AGENT_A))
    expect(code(shot)).toBe('ok')
    const r = result<{ path: string; artifactId: string }>(shot)
    expect(r.path).toBe(path.join(tmp, 'artifacts', 's_agenta', 'simulator', 'home.png'))
    expect(fs.readFileSync(r.path, 'utf8')).toBe('PNG')
    expect(h.indexed).toEqual([[r.path, CO_A]])
    expect(r.artifactId).toBe('art_new1')
    // a task run may drive the simulator for its own work; the founder's goes to the business's own folder
    expect(code(await g.layer.call({ v: 1, command: ['sim', 'screenshot'] }, as(TASK_A)))).toBe('ok')
    const f = await g.layer.call({ v: 1, command: ['sim', 'screenshot'], args: { companyId: CO_B } }, as(FOUNDER_CLI))
    expect(result<{ path: string }>(f).path.startsWith(path.join(tmp, 'artifacts', CO_B, 'simulator'))).toBe(true)
  })

  it('a Slack run cannot drive it; without Xcode every sim command says xcode_missing', async () => {
    const { g } = setup({ sim: new Simctl({ exec }) })
    expect(code(await g.layer.call({ v: 1, command: ['sim', 'boot'], args: { device: 'iPhone 17' } }, as(SLACK_A)))).toBe('forbidden')
    const none = setup({ sim: new Simctl({ exec: async () => ({ code: 72, stdout: '', stderr: 'xcrun: error: unable to find utility "simctl", not a developer tool or in PATH' }) }) })
    const r = await none.g.layer.call({ v: 1, command: ['sim', 'list'] }, as(AGENT_A))
    expect(r.ok ? null : r.error).toMatchObject({ code: 'xcode_missing', message: expect.stringContaining('Xcode') })
    const absent = setup({ sim: null })
    expect(code(await absent.g.layer.call({ v: 1, command: ['sim', 'list'] }, as(AGENT_A)))).toBe('xcode_missing')
  })
})

d('agent-context and the registry (§10)', () => {
  it('an agent sees the extras it may run; General none of a business\'s keys; the founder all', async () => {
    const { g } = setup()
    const ctx = result<{ commands: { command: string; approval: string | null }[] }>(await g.layer.call({ v: 1, command: ['agent-context'] }, as(AGENT_A)))
    const names = ctx.commands.map((c) => c.command)
    for (const c of ['browser eval', 'browser upload', 'browser download', 'browser cookies list', 'browser cookies set', 'browser pdf', 'browser device', 'browser snapshot', 'open-url', 'artifact share', 'sim list', 'sim screenshot', 'sim record start', 'sim logs']) expect(names, c).toContain(c)
    expect(ctx.commands.find((c) => c.command === 'artifact share')?.approval).toBe('public_post')
    expect(ctx.commands.find((c) => c.command === 'browser cookies clear')?.approval).toBe('delete')
    expect(names).not.toContain('app open-external')
    const slack = result<{ commands: { command: string }[] }>(await g.layer.call({ v: 1, command: ['agent-context'] }, as(SLACK_A))).commands.map((c) => c.command)
    expect(slack.filter((c) => c.startsWith('browser') || c === 'open-url' || c === 'sim boot')).toEqual([])
    for (const s of ['browser eval', 'sim screenshot', 'artifact share', 'open-url']) expect(pathKey(byPath(s)!.path)).toBe(s)
  })
})
