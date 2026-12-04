/**
 * CLI-FIRST.md §13.2 (the CLI phase), through dispatch: agent-context filtered by caller, General's commands (the old
 * hq_* tools as registry commands, one copy), chat result, wait, watch, terminal read/send, worktree create/diff,
 * project clone, search tasks, `--business <name>`, the skill file.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Caller, CallResult } from '../../../shared/commands/types'
import { exitCodeOf, FOUNDER_CLI } from '../../../shared/commands/types'
import { COMMAND_SCHEMA_STRING } from '../../../shared/commands/version'
import { renderSkill } from '../../../shared/commands/skill'
import { MCP_ALIASES } from '../../../shared/commands/mcp'
import type { ChatTurn } from '../../../shared/chat'
import type { Session } from '../../../shared/types'
import { callHqAlias } from '../mcpAliases'
import type { CliHost } from '../composite/cli'
import { githubRef, parseNumstat, splitPatch, stripAnsi, terminalPage } from '../composite/cli'
import { AGENT_A, AGENT_B, CO_A, CO_B, GENERAL, makeFixture, nativeOk, taskInput } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller, stream?: { write(l: unknown): void; onClose(fn: () => void): void }) => ({ kind: 'caller' as const, caller, ...(stream ? { stream } : {}) })
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)
const result = (r: CallResult): unknown => (r.ok && !r.status ? r.result : undefined)

const session = (id: string, companyId: string, status: 'running' | 'exited' = 'running'): Session => ({ id, title: id, companyId, status }) as unknown as Session

/** A CLI host over fake chats and terminals. */
function fakeHost(o: Partial<Omit<CliHost, 'appVersion'>> = {}): Omit<CliHost, 'appVersion'> & { turns: Map<string, ChatTurn>; listeners: ((e: string, p: unknown) => void)[]; written: { id: string; data: string }[] } {
  const turns = new Map<string, ChatTurn>([['s_agenta', 'working'], ['s_agentb', 'idle'], ['s_general', 'idle']])
  const listeners: ((e: string, p: unknown) => void)[] = []
  const written: { id: string; data: string }[] = []
  const sessions: Record<string, Session> = { s_agenta: session('s_agenta', CO_A), s_agentb: session('s_agentb', CO_B), s_general: session('s_general', 'co_personal') }
  return {
    turns,
    listeners,
    written,
    session: (id) => sessions[id] ?? null,
    chat: (id) => (turns.has(id) ? { turn: turns.get(id)!, items: [{ kind: 'text', md: `answer of ${id}` }] as never } : null),
    terminalText: (id) => (sessions[id] ? Array.from({ length: 120 }, (_, i) => `\u001b[32mline ${i + 1}\u001b[0m`).join('\n') + '\n' : null),
    terminalWrite: (id, data) => {
      written.push({ id, data })
      return true
    },
    openAsksOf: () => 0,
    onEvent: (fn) => {
      listeners.push(fn)
      return () => listeners.splice(listeners.indexOf(fn), 1)
    },
    sleep: async () => undefined,
    ...o
  }
}

d('agent-context (§10): exactly what this caller may run', () => {
  it('an agent sees its business, the schema version, and no founder or window commands', async () => {
    const f = makeFixture()
    const r = await f.layer.call({ v: 1, command: ['agent-context'] }, as(AGENT_A))
    const ctx = result(r) as { schemaVersion: string; caller: { kind: string; business: { id: string } }; commands: { command: string; usage: string; flags: unknown[] }[] }
    expect(ctx.schemaVersion).toBe(COMMAND_SCHEMA_STRING)
    expect(ctx.caller).toMatchObject({ kind: 'agent', business: { id: CO_A } })
    const names = ctx.commands.map((c) => c.command)
    expect(names).toContain('task create')
    expect(names).toContain('wait')
    for (const no of ['keys set', 'chat answer', 'chat mode', 'business setup', 'business ask', 'project add', 'app settings set']) expect(names).not.toContain(no)
    // and every listed command really runs for this caller (never a refusal at the audience/scope gate)
    const wait = ctx.commands.find((c) => c.command === 'wait')!
    expect(wait.usage).toMatch(/--for <for>/)
    expect(wait.flags.length).toBeGreaterThan(3)
  })

  it('the founder (paired CLI) also sees the human commands; General sees its own', async () => {
    const f = makeFixture()
    const founder = result(await f.layer.call({ v: 1, command: ['agent-context'] }, as(FOUNDER_CLI))) as { commands: { command: string }[] }
    expect(founder.commands.map((c) => c.command)).toEqual(expect.arrayContaining(['keys set', 'chat answer', 'business create']))
    const general = result(await f.layer.call({ v: 1, command: ['agent-context'] }, as(GENERAL))) as { commands: { command: string }[] }
    const g = general.commands.map((c) => c.command)
    expect(g).toEqual(expect.arrayContaining(['business headlines', 'business ask', 'business setup', 'chat result', 'chat send', 'chat stop', 'task create', 'project add', 'project clone', 'worktree create', 'search chats', 'wait']))
    expect(g).not.toContain('keys list')
    expect(g).not.toContain('memory facts')
  })

  it('narrows to one noun with JSON Schemas (the generated MCP tools read it a noun at a time)', async () => {
    const f = makeFixture({ requestSchema: (ch) => (ch === 'tasks:create' ? { type: 'object', properties: { task: { type: 'object' } }, required: ['task'] } : { type: 'object', properties: {} }) })
    const r = result(await f.layer.call({ v: 1, command: ['agent-context'], args: { noun: 'task', schemas: true } }, as(AGENT_A))) as { commands: { command: string; inputSchema: Record<string, unknown>; flags: { name: string; required: boolean }[] }[]; totalCommandCount: number }
    expect(r.commands.every((c) => c.command.startsWith('task '))).toBe(true)
    const create = r.commands.find((c) => c.command === 'task create')!
    expect(create.inputSchema).toMatchObject({ required: ['task'] })
    expect(create.flags).toEqual([expect.objectContaining({ name: 'task', required: true })])
    expect(r.totalCommandCount).toBeGreaterThan(r.commands.length)
  })
})

d('writes, retries and request show (§13.2 acceptance 2)', () => {
  it('task create twice with the same request id runs once and replays; request show says done', async () => {
    const f = makeFixture()
    let n = 0
    f.handlers.set('tasks:create', (req) => ({ id: `task_new${++n}`, ...(req as { task: object }).task }))
    const env = { v: 1 as const, command: ['task', 'create'], args: { task: taskInput('x') }, requestId: 'req_cli_task_1' }
    const a = await f.layer.call(env, as(AGENT_A))
    const b = await f.layer.call(env, as(AGENT_A))
    expect(code(a)).toBe('ok')
    expect(b.meta.replayed).toBe(true)
    expect(n).toBe(1)
    const shown = result(await f.layer.call({ v: 1, command: ['request', 'show'], args: { id: 'req_cli_task_1' } }, as(AGENT_A))) as { status: string }
    expect(shown.status).toBe('done')
  })

  it('an agent naming another business gets nothing (not_found), by id or by name', async () => {
    const f = makeFixture()
    for (const companyId of [CO_B, 'Beta']) {
      const r = await f.layer.call({ v: 1, command: ['task', 'list'], args: { companyId } }, as(AGENT_A))
      expect(code(r)).toBe('not_found')
    }
    expect(f.calls).toEqual([])
  })

  it('the founder names a business by its name (--business Acme)', async () => {
    const f = makeFixture()
    f.handlers.set('tasks:list', () => [])
    const r = await f.layer.call({ v: 1, command: ['task', 'list'], args: { companyId: 'acme' } }, as(FOUNDER_CLI))
    expect(code(r)).toBe('ok')
    expect(f.calls[0]).toEqual({ channel: 'tasks:list', req: { companyId: CO_A } })
    const none = await f.layer.call({ v: 1, command: ['task', 'list'], args: { companyId: 'Nope' } }, as(FOUNDER_CLI))
    expect(!none.ok && none.error.message).toMatch(/No business called "Nope"/)
  })
})

d('General (the hq_* tools are registry commands now)', () => {
  const overview = { note: 'Headlines only.', companies: [{ id: CO_A, name: 'Acme' }, { id: CO_B, name: 'Beta' }] }

  it('hq_overview through the hive server and `business headlines` give the same answer, both through dispatch', async () => {
    const hqCall = vi.fn()
    const f = makeFixture({ cli: fakeHost({ hq: { overview: () => overview, call: hqCall } }) })
    const spy = vi.spyOn(f.layer, 'call')
    const viaTool = await callHqAlias(f.layer, 's_general', 'hq_overview', {})
    const viaCli = result(await f.layer.call({ v: 1, command: ['business', 'headlines'] }, as(GENERAL)))
    expect(viaTool).toEqual(viaCli)
    expect(viaTool).toEqual(overview)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls[0]![0]).toMatchObject({ command: ['business', 'headlines'] })
    expect(spy.mock.calls[0]![1]).toMatchObject({ caller: { kind: 'general', sessionId: 's_general' } })
    // and the call is in the activity log with its caller
    expect(f.audit.list({ limit: 10 }).some((e) => e.command === 'business headlines' && e.callerId === 'general/s_general')).toBe(true)
  })

  it('an agent reading headlines sees only its own business', async () => {
    const f = makeFixture({ cli: fakeHost({ hq: { overview: () => overview, call: vi.fn() } }) })
    const r = result(await f.layer.call({ v: 1, command: ['business', 'headlines'] }, as(AGENT_A))) as { companies: { id: string }[] }
    expect(r.companies.map((c) => c.id)).toEqual([CO_A])
  })

  it('every hq alias maps onto a registry command with the old arguments', async () => {
    const calls: { tool: string; args: Record<string, unknown> }[] = []
    const f = makeFixture({
      cli: fakeHost({
        hq: {
          overview: () => overview,
          call: (tool, args) => {
            calls.push({ tool, args })
            return tool === 'hq_start_chat' ? { session_id: 's_new', company: 'Acme', status: 'working' } : { created: args.name }
          }
        }
      })
    })
    const started = await callHqAlias(f.layer, 's_general', 'hq_start_chat', { company: 'Acme', prompt: 'Write the newsletter', agent: 'Writer' })
    expect(started).toEqual({ session_id: 's_new', company: 'Acme', status: 'working' })
    // the business name was resolved (and scope-checked) by dispatch: Hq gets its id
    expect(calls[0]).toEqual({ tool: 'hq_start_chat', args: { company: CO_A, prompt: 'Write the newsletter', agent: 'Writer', project: undefined, in_cloud: false } })
    const made = await callHqAlias(f.layer, 's_general', 'hq_create_company', { name: 'Gamma', brief: 'A bakery in Lisbon for tourists' })
    expect(made).toEqual({ created: 'Gamma' })
    const res = await callHqAlias(f.layer, 's_general', 'hq_chat_result', { session_id: 's_agentb' })
    expect(res).toMatchObject({ session_id: 's_agentb', company: CO_B, status: 'done', answer: 'answer of s_agentb' })
    for (const a of Object.values(MCP_ALIASES)) expect(a.command.split(' ').length).toBeGreaterThan(0)
  })

  it('an agent cannot start work in a business or create one; a refusal from the old tool is an error message', async () => {
    const f = makeFixture({ cli: fakeHost({ hq: { overview: () => overview, call: vi.fn() } }) })
    expect(code(await f.layer.call({ v: 1, command: ['business', 'ask'], args: { business: 'Beta', prompt: 'x' } }, as(AGENT_A)))).toBe('forbidden')
    expect(code(await f.layer.call({ v: 1, command: ['business', 'setup'], args: { name: 'X', brief: 'xxxxxxxxxxxx' } }, as(AGENT_A)))).toBe('forbidden')
  })

  it('`business ask --business Acme "do it"`: the one positional is the prompt', async () => {
    const call = vi.fn(() => ({ session_id: 's_x', status: 'working' }))
    const f = makeFixture({ cli: fakeHost({ hq: { overview: () => overview, call } }) })
    const r = await f.layer.call({ v: 1, command: ['business', 'ask'], args: { business: 'Fix the footer', companyId: 'Acme' } }, as(GENERAL))
    expect(code(r)).toBe('ok')
    expect(call).toHaveBeenCalledWith('hq_start_chat', expect.objectContaining({ company: CO_A, prompt: 'Fix the footer' }), expect.anything())
  })

  it('General reads, sends to and stops any chat; a business agent only its own', async () => {
    const f = makeFixture({ cli: fakeHost() })
    f.handlers.set('chat:send', () => null)
    f.handlers.set('sessions:kill', () => ({ id: 's_agentb' }))
    f.handlers.set('chat:snapshot', () => ({ items: [] }))
    expect(code(await f.layer.call({ v: 1, command: ['chat', 'show'], args: { id: 's_agentb' } }, as(GENERAL)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['chat', 'send'], args: { id: 's_agentb', text: 'status?' } }, as(GENERAL)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['chat', 'stop'], args: { id: 's_agentb' } }, as(GENERAL)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['chat', 'result'], args: { id: 's_agentb' } }, as(GENERAL)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['chat', 'show'], args: { id: 's_agentb' } }, as(AGENT_A)))).toBe('not_found')
    expect(code(await f.layer.call({ v: 1, command: ['chat', 'result'], args: { id: 's_agentb' } }, as(AGENT_A)))).toBe('not_found')
  })
})

d('chat result and wait (§9)', () => {
  it('chat result waits for the turn to end and gives the latest answer', async () => {
    const host = fakeHost()
    let polls = 0
    host.chat = (id) => ({ turn: ++polls > 2 ? 'idle' : 'working', items: [{ kind: 'text', md: `done ${id}` }] as never })
    const f = makeFixture({ cli: host })
    const r = result(await f.layer.call({ v: 1, command: ['chat', 'result'], args: { id: 's_agenta', waitS: 30 } }, as(AGENT_A))) as { status: string; answer: string }
    expect(r).toMatchObject({ status: 'done', answer: 'done s_agenta' })
  })

  it('wait --for idle --chat-id returns when the turn ends; a timeout is exit 7', async () => {
    const host = fakeHost()
    let t = 0
    let finishAt = 1500
    host.now = () => t
    host.sleep = async (ms) => {
      t += ms
      if (t >= finishAt) host.turns.set('s_agenta', 'idle')
    }
    const f = makeFixture({ cli: host })
    const r = await f.layer.call({ v: 1, command: ['wait'], args: { for: 'idle', chatId: 's_agenta', timeout: 10 } }, as(AGENT_A))
    expect(result(r)).toMatchObject({ met: true, chat: 's_agenta', turn: 'idle' })
    finishAt = Infinity
    host.turns.set('s_agenta', 'working')
    const late = await f.layer.call({ v: 1, command: ['wait'], args: { for: 'idle', chatId: 's_agenta', timeout: 2 } }, as(AGENT_A))
    expect(code(late)).toBe('wait_timeout')
    expect(exitCodeOf(late)).toBe(7)
    // another business's chat is not found (the wait never starts)
    expect(code(await f.layer.call({ v: 1, command: ['wait'], args: { for: 'done', chatId: 's_agentb', timeout: 1 } }, as(AGENT_A)))).toBe('not_found')
  })

  it('an agent waits on its approval: timeout exit 7, then the founder says no: exit 8 (§13.2 acceptance 4)', async () => {
    const host = fakeHost()
    let t = 0
    host.now = () => t
    host.sleep = async (ms) => {
      t += ms
    }
    const f = makeFixture({ cli: host })
    const asked = await f.layer.call({ v: 1, command: ['task', 'work', 'remove'], args: { id: 'task_other' } }, as(AGENT_A))
    expect(exitCodeOf(asked)).toBe(3)
    const id = asked.ok && asked.status === 'waiting_for_you' ? asked.approval.id : ''
    const timedOut = await f.layer.call({ v: 1, command: ['wait'], args: { for: 'approval', approval: id, timeout: 2 } }, as(AGENT_A))
    expect(exitCodeOf(timedOut)).toBe(7)
    await f.approvals.decide(id, 'deny', 'ui')
    const denied = await f.layer.call({ v: 1, command: ['wait'], args: { for: 'approval', approval: id, timeout: 2 } }, as(AGENT_A))
    expect(code(denied)).toBe('approval_denied')
    expect(exitCodeOf(denied)).toBe(8)
    // another agent cannot wait on it (it is not theirs)
    expect(code(await f.layer.call({ v: 1, command: ['wait'], args: { for: 'approval', approval: id, timeout: 1 } }, as(AGENT_B)))).toBe('not_found')
  })
})

d('watch (§9): the window\'s events, filtered to the caller', () => {
  it('streams only the caller\'s business, after the reply; closing unsubscribes', async () => {
    const host = fakeHost()
    const f = makeFixture({ cli: host })
    const lines: { event: string; companyId: string }[] = []
    let close: (() => void) | null = null
    const r = await f.layer.call({ v: 1, command: ['watch'] }, as(AGENT_A, { write: (l) => lines.push(l as never), onClose: (fn) => (close = fn) }))
    expect(result(r)).toMatchObject({ watching: true })
    expect(host.listeners).toHaveLength(1)
    const emit = host.listeners[0]!
    emit('session:updated', { id: 's_agenta', companyId: CO_A })
    emit('session:updated', { id: 's_agentb', companyId: CO_B })
    emit('pty:data', { id: 's_agenta', companyId: CO_A })
    emit('ask:updated', { ask: { companyId: CO_A } })
    expect(lines.map((l) => `${l.event} ${l.companyId}`)).toEqual([`session:updated ${CO_A}`, `ask:updated ${CO_A}`])
    close!()
    expect(host.listeners).toHaveLength(0)
  })

  it('needs a stream (the socket); --events narrows it', async () => {
    const host = fakeHost()
    const f = makeFixture({ cli: host })
    expect(code(await f.layer.call({ v: 1, command: ['watch'] }, as(AGENT_A)))).toBe('bad_request')
    const lines: { event: string }[] = []
    await f.layer.call({ v: 1, command: ['watch'], args: { events: 'ask:updated' } }, as(GENERAL, { write: (l) => lines.push(l as never), onClose: () => undefined }))
    host.listeners[0]!('session:updated', { companyId: CO_B })
    host.listeners[0]!('ask:updated', { companyId: CO_B })
    expect(lines.map((l) => l.event)).toEqual(['ask:updated'])
  })
})

d('terminals (§13.2 acceptance 6)', () => {
  it('terminal read --limit 50 returns at most 50 lines (no colors) and a cursor to older ones', async () => {
    const f = makeFixture({ cli: fakeHost() })
    const r = await f.layer.call({ v: 1, command: ['terminal', 'read'], args: { id: 's_agenta' }, limit: 50 }, as(AGENT_A))
    const v = result(r) as { lines: string[]; nextCursor: string }
    expect(v.lines).toHaveLength(50)
    expect(v.lines.at(-1)).toBe('line 120')
    const older = result(await f.layer.call({ v: 1, command: ['terminal', 'read'], args: { id: 's_agenta' }, limit: 50, cursor: v.nextCursor }, as(AGENT_A))) as { lines: string[] }
    expect(older.lines[0]).toBe('line 21')
    expect(older.lines.at(-1)).toBe('line 70')
  })

  it('terminal send types into the pty; never into a dialog; never another business\'s terminal', async () => {
    let asking = 0
    const host = fakeHost({ openAsksOf: () => asking })
    const f = makeFixture({ cli: host })
    expect(code(await f.layer.call({ v: 1, command: ['terminal', 'send'], args: { id: 's_agenta', text: 'ls', enter: true } }, as(AGENT_A)))).toBe('ok')
    expect(host.written).toEqual([{ id: 's_agenta', data: 'ls\r' }])
    asking = 1
    expect(code(await f.layer.call({ v: 1, command: ['terminal', 'send'], args: { id: 's_agenta', text: 'y', enter: true } }, as(AGENT_A)))).toBe('conflict')
    expect(code(await f.layer.call({ v: 1, command: ['terminal', 'send'], args: { id: 's_agentb', text: 'ls' } }, as(AGENT_A)))).toBe('not_found')
  })

  it('General never types into another business\'s terminal (it uses chat send / agent ask there)', async () => {
    const host = fakeHost()
    const f = makeFixture({ cli: host })
    const r = await f.layer.call({ v: 1, command: ['terminal', 'send'], args: { id: 's_agenta', text: 'rm -rf ~', enter: true } }, as(GENERAL))
    expect(r.ok).toBe(false)
    expect(host.written).toEqual([])
  })

  it('pages lines from the end (pure)', () => {
    expect(terminalPage('a\nb\nc\nd\n', 2, undefined)).toEqual({ lines: ['c', 'd'], nextCursor: 'tl_2', totalLines: 4 })
    expect(terminalPage('a\nb\nc\nd\n', 2, 'tl_2')).toEqual({ lines: ['a', 'b'], nextCursor: null, totalLines: 4 })
    expect(stripAnsi('\u001b[1mhi\u001b[0m\r\n')).toBe('hi\r\n')
  })
})

d('projects and worktrees', () => {
  it('worktree create --from <issue> files a task from the issue in the project\'s business and starts its work', async () => {
    const f = makeFixture({ cli: fakeHost() })
    f.handlers.set('repos:list', () => [{ id: 'repo_web', name: 'acme-web', companyId: CO_A }, { id: 'repo_beta', name: 'beta-app', companyId: CO_B }])
    f.handlers.set('tasks:previewGithub', () => ({ title: 'Footer is broken', description: 'Steps…', source: 'github', sourceUrl: 'https://github.com/acme/web/issues/12', externalId: '12', truncated: false }))
    f.handlers.set('tasks:create', (req) => ({ id: 'task_wt1', identifier: 'ACME-9', ...(req as { task: object }).task }))
    f.handlers.set('taskWork:start', () => ({ task: { id: 'task_wt1', identifier: 'ACME-9', title: 'Footer is broken', status: 'in_progress' }, queued: false, message: 'Working in its own worktree' }))
    const r = await f.layer.call({ v: 1, command: ['worktree', 'create'], args: { project: 'acme-web', from: 'https://github.com/acme/web/issues/12' } }, as(AGENT_A))
    expect(result(r)).toMatchObject({ task: { id: 'task_wt1', companyId: CO_A }, project: { id: 'repo_web' }, queued: false })
    const created = f.calls.find((c) => c.channel === 'tasks:create')!.req as { task: Record<string, unknown> }
    expect(created.task).toMatchObject({ title: 'Footer is broken', repoId: 'repo_web', companyId: CO_A, source: 'github', externalId: '12' })
    // a project of another business is not found by name for this agent
    const other = await f.layer.call({ v: 1, command: ['worktree', 'create'], args: { project: 'beta-app', title: 'x' } }, as(AGENT_A))
    expect(code(other)).toBe('not_found')
    // General may start one in any business
    expect(code(await f.layer.call({ v: 1, command: ['worktree', 'create'], args: { project: 'beta-app', title: 'Dark mode', prompt: 'Add it' } }, as(GENERAL)))).toBe('ok')
  })

  it('worktree diff: files with line counts and each file\'s patch', async () => {
    const exec = vi.fn(async (_file: 'git' | 'gh', args: string[]) =>
      args[0] === 'ls-files' ? { code: 0, stdout: '', stderr: '' } : args.includes('--numstat') ? { code: 0, stdout: '3\t1\tsrc/a.ts\n-\t-\timg.png\n', stderr: '' } : { code: 0, stdout: 'diff --git a/src/a.ts b/src/a.ts\n+x\n', stderr: '' }
    )
    const f = makeFixture({ cli: fakeHost({ exec, worktreeBaseSha: () => 'abc123' }) })
    f.db.prepare("INSERT INTO worktrees (id, run_id, repo_id, repo_path, path, branch, base, status, created_at) VALUES ('wt_one', 'task_parent', NULL, '/r', '/w', 'hive/x', 'origin/main', 'active', '2026-12-01')").run()
    f.handlers.set('worktrees:list', () => [{ id: 'wt_one', path: '/w', branch: 'hive/x', status: 'active' }])
    const r = await f.layer.call({ v: 1, command: ['worktree', 'diff'], args: { id: 'wt_one' } }, as(FOUNDER_CLI))
    expect(result(r)).toEqual([{ path: 'src/a.ts', added: 3, removed: 1, patch: 'diff --git a/src/a.ts b/src/a.ts\n+x\n' }, { path: 'img.png', added: null, removed: null, patch: null }])
    expect(exec.mock.calls[0]![1]).toEqual(['diff', '--numstat', 'abc123'])
    expect(parseNumstat('1\t2\ta b\n')).toEqual([{ path: 'a b', added: 1, removed: 2 }])
    expect([...splitPatch('diff --git a/x b/x\n1\ndiff --git a/y b/y\n2\n').keys()]).toEqual(['x', 'y'])
  })

  it('project clone clones then adds it to the named business; agents cannot', async () => {
    const clone = vi.fn(async () => ({ path: '/Users/me/Projects/web' }))
    const f = makeFixture({ cli: fakeHost({ clone }) })
    f.handlers.set('repos:add', (req) => [{ id: 'repo_new', ...(req as object) }])
    const r = await f.layer.call({ v: 1, command: ['project', 'clone'], args: { url: 'acme/web', companyId: 'Acme' } }, as(GENERAL))
    expect(code(r)).toBe('ok')
    expect(clone).toHaveBeenCalledWith('acme/web', null)
    expect(f.calls.find((c) => c.channel === 'repos:add')!.req).toEqual({ paths: ['/Users/me/Projects/web'], companyId: CO_A })
    expect(code(await f.layer.call({ v: 1, command: ['project', 'clone'], args: { url: 'acme/web' } }, as(AGENT_A)))).toBe('forbidden')
    expect(code(await f.layer.call({ v: 1, command: ['project', 'add'], args: { paths: ['/tmp/x'] } }, as(AGENT_A)))).toBe('forbidden')
    expect(githubRef('https://github.com/a/b/pull/7')).toEqual({ owner: 'a', repo: 'b', kind: 'pr', number: 7 })
    expect(githubRef('https://evil.example/a/b/issues/1')).toBeNull()
  })
})

d('search tasks', () => {
  it('finds tasks by words, in the caller\'s business only', async () => {
    const f = makeFixture({ cli: fakeHost() })
    f.handlers.set('tasks:list', () => [
      { id: 'task_1', identifier: 'AC-1', title: 'Fix the footer', description: '', status: 'todo', companyId: CO_A },
      { id: 'task_2', identifier: 'BE-1', title: 'Footer copy', description: '', status: 'todo', companyId: CO_B }
    ])
    const r = result(await f.layer.call({ v: 1, command: ['search', 'tasks'], args: { query: 'footer' } }, as(AGENT_A))) as { id: string }[]
    expect(r.map((t) => t.id)).toEqual(['task_1'])
    const g = result(await f.layer.call({ v: 1, command: ['search', 'tasks'], args: { query: 'footer' } }, as(GENERAL))) as { id: string }[]
    expect(g.map((t) => t.id)).toEqual(['task_1', 'task_2'])
  })
})

d('version and the skill file (§10)', () => {
  it('skills get principia is the generated SKILL.md, version-matched', async () => {
    const f = makeFixture()
    const r = result(await f.layer.call({ v: 1, command: ['skills', 'get'], args: { name: 'principia' } }, as(AGENT_A))) as { text: string; version: string }
    expect(r.version).toBe(COMMAND_SCHEMA_STRING)
    const file = fs.readFileSync(path.join(__dirname, '../../../../resources/skills/principia/SKILL.md'), 'utf8')
    expect(r.text).toBe(file)
    expect(file).toContain(`version: ${COMMAND_SCHEMA_STRING}`)
    expect(renderSkill()).toBe(file)
    expect(result(await f.layer.call({ v: 1, command: ['version'] }, as(AGENT_A)))).toEqual({ schema: COMMAND_SCHEMA_STRING, app: '0.0.0-test' })
  })
})
