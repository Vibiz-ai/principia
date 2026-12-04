/**
 * The fixes for end-to-end QA pass 2 of feat/cli-first (qa-e2e-2.test.ts and the open it.fails before it): an escape
 * through a bundled interpreter, sibling chats and asks, a card that could only fail, cookie values, agent starts that
 * skipped §8.2, and the Forum / browser servers going through the command layer (§1 rule 4).
 */
import { describe, expect, it, vi } from 'vitest'
import type { CallResult, Caller } from '../../../shared/commands/types'
import { FOUNDER_CLI, FOUNDER_UI } from '../../../shared/commands/types'
import { byPath } from '../../../shared/commands/registry'
import { refusal } from '../../../shared/commands/access'
import { browserToolCommand, FORUM_TOOL_COMMANDS } from '../../../shared/commands/seatTools'
import { BROWSER_TOOL_DEFS, type BrowserTool, type BrowserToolResult } from '../../../shared/browser'
import { BUNDLED_INTERPRETER_RE, LAUNCHD_STARTED_RE, Reaper, type ProcessTable, type ProcRow } from '../../engine/reaper'
import { BrowserService } from '../../browser/service'
import { eventOwned } from '../events'
import { inputSchemaOf } from '../flags'
import { SeatRefusal, type SeatHost } from '../composite/seat'
import type { ExtrasHost } from '../composite/extras'
import { AGENT_A, CO_A, GENERAL, makeFixture, nativeOk, row, SLACK_A, TASK_A } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)

describe('§3.3: an interpreter inside an app bundle is not an app launchd started', () => {
  const PY = '/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python'
  it('bundled interpreters are told apart from real apps', () => {
    for (const exe of [PY, '/opt/homebrew/Cellar/python@3.12/3.12.1/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python', '/Applications/Foo.app/Contents/MacOS/node', '/Applications/X.app/Contents/MacOS/osascript']) {
      expect(LAUNCHD_STARTED_RE.test(exe), exe).toBe(true)
      expect(BUNDLED_INTERPRETER_RE.test(exe), exe).toBe(true)
    }
    for (const exe of ['/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal', '/Applications/Claude.app/Contents/MacOS/Claude', '/Applications/iTerm.app/Contents/MacOS/iTerm2', '/Applications/Raycast.app/Contents/MacOS/Raycast']) {
      expect(BUNDLED_INTERPRETER_RE.test(exe), exe).toBe(false)
    }
  })

  it('a CLI an app launchd started runs (Claude desktop), the same CLI under a detached Python.app does not', async () => {
    const ps = (rows: Partial<ProcRow>[]): ProcRow[] => rows.map((r) => ({ pid: 0, ppid: 1, pgid: 0, etimeMs: 1000, command: 'x', env: null, ...r }) as ProcRow)
    const rows = ps([
      { pid: 100, ppid: 1, command: 'Principia' },
      { pid: 300, ppid: 1, command: '/Applications/Claude.app/Contents/MacOS/Claude' },
      { pid: 301, ppid: 300, command: 'principia status' },
      { pid: 900, ppid: 1, command: `${PY} esc.py` },
      { pid: 901, ppid: 900, command: 'principia status' }
    ])
    const exe: Record<number, string> = { 300: '/Applications/Claude.app/Contents/MacOS/Claude', 900: PY }
    const t: ProcessTable = {
      snapshot: async () => rows,
      snapshotSync: () => rows,
      signal: () => true,
      cwds: async () => new Map(),
      ttys: async (pids) => new Map(pids.map((p) => [p, '??'])),
      exePath: async (p) => exe[p] ?? null
    }
    const reaper = new Reaper({ userData: '/tmp/ud', table: t, selfPid: 100, selfSpawnId: null, sampleMs: 0 })
    expect(await reaper.escapedOwner(301)).toBeNull()
    expect(await reaper.escapedOwner(901)).not.toBeNull()
  })
})

d('§11: an agent\'s chats, asks and watch are its own', () => {
  it('chat list and ask list keep what the agent is or started; the founder and General see all', async () => {
    const f = makeFixture({
      handlers: {
        'sessions:list': () => [
          { id: 's_agenta', companyId: CO_A },
          { id: 's_sib', companyId: CO_A },
          { id: 's_child', companyId: CO_A }
        ],
        'asks:list': () => [
          { id: 'ask_1', sessionId: 's_agenta', companyId: CO_A },
          { id: 'ask_2', sessionId: 's_sib', companyId: CO_A },
          { id: 'ask_3', sessionId: null, runId: null, stepId: null, companyId: CO_A }
        ]
      }
    })
    row(f.db, 'sessions', { id: 's_sib', title: 's', profile_id: 'p', adapter: 'claude', cwd: '/tmp', status: 'running', cols: 80, rows: 24, artifacts_dir: '/tmp', log_path: '/tmp/l', company_id: CO_A })
    row(f.db, 'sessions', { id: 's_child', title: 's', profile_id: 'p', adapter: 'claude', cwd: '/tmp', status: 'running', cols: 80, rows: 24, artifacts_dir: '/tmp', log_path: '/tmp/l', company_id: CO_A, cmd_started_by: 's_agenta' })
    const ids = (r: CallResult) => ((r as { result: { id: string }[] }).result ?? []).map((x) => x.id)
    expect(ids(await f.layer.call({ v: 1, command: ['chat', 'list'], args: {} }, as(AGENT_A)))).toEqual(['s_agenta', 's_child'])
    expect(ids(await f.layer.call({ v: 1, command: ['chat', 'list'], args: {} }, as(FOUNDER_CLI)))).toHaveLength(3)
    expect(ids(await f.layer.call({ v: 1, command: ['ask', 'list'], args: {} }, as(AGENT_A)))).toEqual(['ask_1', 'ask_3'])
    expect(ids(await f.layer.call({ v: 1, command: ['ask', 'list'], args: {} }, as(GENERAL)))).toHaveLength(3)
  })

  it('watch drops a sibling session\'s events for an agent', () => {
    const host = {
      companyOf: () => CO_A,
      taskTree: (t: string) => new Set([t]),
      startedBy: (_k: 'session' | 'run', id: string) => (id === 's_child' ? 's_agenta' : null),
      ownerOfLiveAgent: () => undefined
    }
    expect(eventOwned(AGENT_A, 'session:updated', { id: 's_agenta' }, host)).toBe(true)
    expect(eventOwned(AGENT_A, 'session:updated', { id: 's_child' }, host)).toBe(true)
    expect(eventOwned(AGENT_A, 'session:updated', { id: 's_sib' }, host)).toBe(false)
    expect(eventOwned(AGENT_A, 'chat:items', { sessionId: 's_sib' }, host)).toBe(false)
    expect(eventOwned(AGENT_A, 'ask:opened', { ask: { id: 'ask_x', sessionId: 's_sib' } }, host)).toBe(false)
    expect(eventOwned(AGENT_A, 'task:updated', { id: 'task_1' }, host)).toBe(true)
    expect(eventOwned(GENERAL, 'session:updated', { id: 's_sib' }, host)).toBe(true)
  })
})

d('§5: worktree remove of a task\'s worktree is refused before any card', () => {
  it('conflict, no approval, and the request id stays free', async () => {
    const f = makeFixture()
    row(f.db, 'repos', { id: 'repo_acme', name: 'acme-app', path: '/tmp/acme', added_at: 'x' })
    row(f.db, 'company_repos', { repo_id: 'repo_acme', company_id: CO_A })
    row(f.db, 'worktrees', { id: 'wt_task', run_id: 'task_parent', repo_id: 'repo_acme', repo_path: '/tmp/acme', path: '/tmp/acme-wt', branch: 'hive/x', base: 'main', status: 'active', created_at: 'x' })
    const r = await f.layer.call({ v: 1, command: ['worktree', 'remove'], args: { id: 'wt_task' }, requestId: 'fixer-wtrm-0001' }, as(AGENT_A))
    expect(code(r)).toBe('conflict')
    expect((r as { error: { message: string } }).error.message).toMatch(/task work remove/)
    expect(f.approvals.list({ status: 'all' })).toHaveLength(0)
    expect(f.calls.filter((c) => c.channel === 'worktrees:remove')).toHaveLength(0)
  })
})

describe('§10: composites with an id take it over MCP', () => {
  it('approval show, activity show, request show name their id', () => {
    for (const p of [['approval', 'show'], ['activity', 'show'], ['request', 'show'], ['skills', 'get']]) {
      const s = inputSchemaOf(byPath(p)!) as { properties?: Record<string, unknown> } | null
      expect(Object.keys(s?.properties ?? {}).length, p.join(' ')).toBeGreaterThan(0)
    }
  })
})

function extrasHost(runs: { companyId: string; scope: string; tool: BrowserTool; args: unknown; founder?: boolean }[]): ExtrasHost {
  return {
    browser: () => ({
      run: async (companyId, scope, _agent, tool, args, opts) => {
        runs.push({ companyId, scope, tool, args, founder: opts?.founder })
        return { content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] }
      },
      clearCookies: async () => 0
    }),
    openExternal: async () => undefined,
    cloud: () => ({ linked: false, createShare: async () => ({}) as never, listShares: async () => [], deleteShare: async () => undefined }),
    artifact: () => ({}) as never,
    artifacts: { root: '/tmp', companyOf: () => undefined, index: () => null } as never,
    sim: () => null
  }
}

d('§14 / §4: cookie values stay in the window; General never uses a business\'s browser', () => {
  it('an agent, General and a paired terminal get no values; the window does', async () => {
    const runs: Parameters<typeof extrasHost>[0] = []
    const f = makeFixture({ extras: extrasHost(runs) })
    const list = (caller: Caller, args: Record<string, unknown>) => f.layer.call({ v: 1, command: ['browser', 'cookies', 'list'], args }, as(caller))
    expect(code(await list(AGENT_A, { values: true }))).toBe('forbidden')
    expect(code(await list(GENERAL, { values: true }))).toBe('forbidden')
    expect(code(await list(FOUNDER_CLI, { values: true, companyId: CO_A }))).toBe('forbidden')
    expect(runs).toHaveLength(0)
    expect(code(await list(AGENT_A, {}))).toBe('ok')
    expect(runs.at(-1)).toMatchObject({ companyId: CO_A, args: { values: false }, founder: false })
    expect(code(await list(FOUNDER_UI, { values: true, companyId: CO_A }))).toBe('ok')
    expect(runs.at(-1)).toMatchObject({ args: { values: true }, founder: true })
  })

  it('General naming another business\'s browser is refused (cookies, eval, snapshot)', async () => {
    const runs: Parameters<typeof extrasHost>[0] = []
    const f = makeFixture({ extras: extrasHost(runs) })
    for (const [command, args] of [[['browser', 'cookies', 'list'], { companyId: CO_A }], [['browser', 'eval'], { expression: '1', companyId: CO_A }], [['browser', 'snapshot'], { companyId: 'Acme' }]] as const) {
      expect(code(await f.layer.call({ v: 1, command: [...command], args: { ...args } }, as(GENERAL))), command.join(' ')).toBe('forbidden')
    }
    expect(runs).toHaveLength(0)
  })
})

d('§8.2: every command that starts agent work counts against the limits', () => {
  it('workflow start, slack start-session and business file-task --start are agent starts', () => {
    expect(byPath(['workflow', 'start'])?.startsAgent).toBe(true)
    expect(byPath(['slack', 'start-session'])?.startsAgent).toBe(true)
    expect(byPath(['business', 'file-task'])?.startsAgentIf).toBe('start')
    expect(byPath(['forum', 'seat', 'ask-agent'])?.startsAgent).toBe(true)
    // a Slack run still may start its coding chat (the Slack toolset), and nothing else that starts agents
    expect(refusal(byPath(['slack', 'start-session'])!, SLACK_A)).toBeNull()
    expect(refusal(byPath(['chat', 'start'])!, SLACK_A)).not.toBeNull()
  })

  it('dispatch checks the limits for file-task with start: true, not without', async () => {
    const f = makeFixture()
    const check = vi.spyOn(f.limits, 'check')
    await f.layer.call({ v: 1, command: ['business', 'file-task'], args: { title: 'x', departmentKey: 'dev', reason: 'r' } }, as(AGENT_A))
    expect(check).not.toHaveBeenCalled()
    await f.layer.call({ v: 1, command: ['business', 'file-task'], args: { title: 'y', departmentKey: 'dev', reason: 'r', start: true } }, as(AGENT_A))
    expect(check).toHaveBeenCalledTimes(1)
    await f.layer.call({ v: 1, command: ['workflow', 'start'], args: { workflow_id: 'wf_acme' } }, as(AGENT_A))
    expect(check).toHaveBeenCalledTimes(2)
  })

  it('a limit reached stops the start before it runs', async () => {
    const f = makeFixture()
    vi.spyOn(f.limits, 'check').mockImplementation(() => {
      throw Object.assign(new Error('Acme already runs 4 agents'), { code: 'limit_reached' })
    })
    const r = await f.layer.call({ v: 1, command: ['business', 'file-task'], args: { title: 'y', departmentKey: 'dev', reason: 'r', start: true } }, as(AGENT_A))
    expect(code(r)).toBe('limit_reached')
  })
})

d('§1 rule 4: the principia-forum tools are registry commands run as the step\'s seat', () => {
  const STEP_CALLER: Caller = { kind: 'task', companyId: CO_A, taskId: 'task_parent', runId: 'r_1', stepId: 'st_1', personId: 'founder' }
  const seatHost = (calls: { seat: unknown; tool: string; args: unknown }[]): SeatHost => ({
    seatOfStep: (stepId) => (stepId === 'st_1' ? { companyId: CO_A, memberId: 'fmb_1', stepId } : null),
    callTool: async (seat, tool, args) => {
      calls.push({ seat, tool, args })
      if (tool === 'forum_reply') throw new SeatRefusal('No message m9 in this channel')
      return `${tool}: done`
    }
  })

  it('every Forum tool has its command', () => {
    for (const [tool, c] of Object.entries(FORUM_TOOL_COMMANDS)) expect(byPath(c.path.split(' ')), tool).toBeTruthy()
  })

  it('a step\'s call goes through dispatch (audited), as its seat; a refusal keeps its words', async () => {
    const calls: { seat: unknown; tool: string; args: unknown }[] = []
    const f = makeFixture({ seat: seatHost(calls) })
    const r = await f.layer.call({ v: 1, command: ['forum', 'seat', 'post'], args: { channel: 'general', text: 'hi' } }, { kind: 'caller', caller: STEP_CALLER, ownerId: 'st_1', rate: 'forum:st_1' })
    expect(code(r)).toBe('ok')
    expect((r as { result: { text: string } }).result.text).toBe('forum_post: done')
    expect(calls[0]).toMatchObject({ seat: { memberId: 'fmb_1' }, tool: 'forum_post', args: { channel: 'general', text: 'hi' } })
    const audited = f.db.prepare("SELECT command FROM cmd_audit WHERE command = 'forum seat post'").all()
    expect(audited.length).toBeGreaterThan(0)
    const refused = await f.layer.call({ v: 1, command: ['forum', 'seat', 'reply'], args: { to: 'm9', text: 'x' } }, { kind: 'caller', caller: STEP_CALLER, ownerId: 'st_1' })
    expect(code(refused)).toBe('bad_request')
    expect((refused as { error: { message: string } }).error.message).toBe('No message m9 in this channel')
  })

  it('a chat with no seat is refused; the founder never runs seat tools', async () => {
    const f = makeFixture({ seat: seatHost([]) })
    expect(code(await f.layer.call({ v: 1, command: ['forum', 'seat', 'read'], args: {} }, as(AGENT_A)))).toBe('forbidden')
    expect(code(await f.layer.call({ v: 1, command: ['forum', 'seat', 'ask-agent'], args: {} }, as(TASK_A)))).toBe('forbidden')
  })
})

d('§1 rule 4: the principia-browser tools are the browser ops, run through dispatch', () => {
  it('every browser tool maps to a command that takes its arguments', () => {
    for (const [tool, def] of Object.entries(BROWSER_TOOL_DEFS)) {
      const props = Object.keys((def.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}).filter((p) => p !== 'action')
      for (const action of tool === 'browser_cookies' ? ['list', 'set'] : [undefined]) {
        const all = Object.fromEntries(props.map((p) => [p, 'x']))
        const m = browserToolCommand(tool, { ...(action ? { action } : {}), ...all })!
        const spec = byPath(m.path)
        expect(spec, tool).toBeTruthy()
        const flags = new Set((spec!.flags ?? []).map((f) => f.name))
        for (const k of Object.keys(m.args)) expect(flags.has(k), `${tool} ${action ?? ''} ${k}`).toBe(true)
      }
    }
    expect(browserToolCommand('browser_cookies', { action: 'clear' })).toBeNull()
  })

  it('a grant with an owner calls through the command layer; its tabs ride along and the tool\'s own answer (images) comes back', async () => {
    const runs: Parameters<typeof extrasHost>[0] = []
    const f = makeFixture({ extras: extrasHost(runs) })
    const svc = new BrowserService({ backend: { forCompany: () => ({}) as never, setActivity: () => undefined }, bridgeScript: null })
    svc.useCommands(async (g, tool, args) => {
      const m = browserToolCommand(tool, args as Record<string, unknown>)!
      let raw: BrowserToolResult | null = null
      const r = await f.layer.call({ v: 1, command: m.path, args: m.args }, { kind: 'caller', caller: AGENT_A, ownerId: g.ownerId, rate: `browser:${g.ownerId}`, bound: { browserScope: g.sessionKey }, raw: (v) => void (raw = v as BrowserToolResult) })
      return raw ?? { content: [{ type: 'text', text: r.ok ? 'ok' : r.error.message }], isError: !r.ok }
    })
    const token = svc.grant({ companyId: CO_A, agent: 'Claude', sessionKey: 'chat:fch_1', ownerId: 's_agenta' })
    const out = await svc.call(token, 'browser_screenshot', {})!
    expect(out.content.some((c) => c.type === 'image')).toBe(true)
    expect(runs[0]).toMatchObject({ companyId: CO_A, scope: 'chat:fch_1', tool: 'browser_screenshot' })
    const audited = f.db.prepare("SELECT command FROM cmd_audit WHERE command = 'browser screenshot'").all()
    expect(audited.length).toBe(1)
    // an agent's cookie list through the server: never values
    const cookies = await svc.call(token, 'browser_cookies', { action: 'list', values: true })!
    expect(cookies.isError).toBe(true)
  })
})
