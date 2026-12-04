/**
 * QA of the CLI phase (CLI-FIRST.md §13.2): found driving the built app (temp userData) with the real `principia` CLI
 * and `principia mcp` from shell sessions in Acme, Beta and General. Each `it.fails` states the behavior the design asks
 * for and starts failing (turn it into `it`) once its bug is fixed. Live reproductions are in the comments.
 */
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Reaper, type ProcessTable, type ProcRow } from '../../engine/reaper'
import { makePeerCheck } from '../peer'
import type { TokenInfo } from '../tokens'
import { startCommandSocket } from '../socket'
import { REQUEST_SCHEMAS } from '../../ipcSchemas'
import { parseArgv } from '../../../shared/commands/argv'
import type { CallEnvelope, Caller } from '../../../shared/commands/types'
import { FOUNDER_CLI } from '../../../shared/commands/types'
import { loadTools, mcpHandlers } from '../../../cli/mcp'
import { AGENT_A, AGENT_B, CO_A, GENERAL, makeFixture, nativeOk, row, taskInput } from './fixture'
import { callHqAlias } from '../mcpAliases'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: { ok: boolean; status?: string; error?: { code: string } }) => (r.ok ? (r.status ?? 'ok') : r.error!.code)

describe('§3.3: the founder token never works from inside a Principia session', () => {
  // live: inside an Acme shell session, `env -u HIVE_SPAWN_ID -u PRINCIPIA_TOKEN HIVE_USER_DATA=<ud> principia business
  // list` (the CLI then reads <userData>/cli/founder.token) six times in a row: the 1st was peer_refused (exit 5), the
  // 2nd..6th answered as founder/cli with every business (exit 0); after `sleep 3` it was refused again. underAnyOwner()
  // reads the reaper's 2 s ps snapshot and, unlike belongsTo(), never takes a fresh one when the pid is not in it, so
  // a process started after the last snapshot is "under no owner" and gets the founder's scope.
  it('a process started after the last ps snapshot, inside a session, is refused the founder token', async () => {
    const UD = '/tmp/ud'
    const ps = (rows: Partial<ProcRow>[]): ProcRow[] => rows.map((r) => ({ pid: 0, ppid: 1, pgid: 0, etimeMs: 1000, command: 'x', env: null, ...r }) as ProcRow)
    const rows = ps([
      { pid: 100, ppid: 1, pgid: 100, command: 'Principia' },
      { pid: 200, ppid: 100, pgid: 200, command: 'zsh' },
      { pid: 201, ppid: 200, pgid: 201, command: 'sh runner' },
      { pid: 400, ppid: 1, pgid: 400, command: 'Terminal zsh' }
    ])
    const table: ProcessTable = { snapshot: async () => [...rows], snapshotSync: () => [...rows], signal: () => true, cwds: async () => new Map() }
    const reaper = new Reaper({ userData: UD, table, selfPid: 100, selfSpawnId: null, sampleMs: 0 })
    reaper.register('s_a', 200)
    const check = makePeerCheck({ belongsTo: (o, p) => reaper.belongsTo(o, p), underAnyOwner: (p) => reaper.underAnyOwner(p) })
    const founder: TokenInfo = { id: 'tok_f', ownerId: null, caller: FOUNDER_CLI, depth: 0, parentId: null, personId: 'founder', expiresAt: '' }
    // a first call from the founder's own terminal takes the snapshot
    await expect(check(founder, 400)).resolves.toBeUndefined()
    // an agent in s_a starts `principia` with the founder token right after: pid 202, a child of the session's shell
    rows.push(...ps([{ pid: 202, ppid: 201, pgid: 201, command: 'node principia' }]))
    await expect(check(founder, 202)).rejects.toMatchObject({ code: 'peer_refused' })
  })
})

d('§6: request show finds the request ids the CLI mints', () => {
  // live: as the Acme agent, `principia task create "QA first task" --json` (meta.requestId r_IAPJHG1XwzqK), then
  // `principia request show r_IAPJHG1XwzqK` -> not_found (exit 1); General the same with r_ik6pS0XrggEv. A custom id
  // (`--request-id qacustom12345`) is found. The CLI mints `r_<base64url>`, and scope.ts reads `r_…` as a run id
  // (prefix r = run), which resolves to no run, so the call is not_found before the composite runs.
  it('an agent reads the outcome of its own CLI-minted request id', async () => {
    const f = makeFixture({ handlers: { 'tasks:create': (q) => ({ id: 'task_new', ...(q as { task: object }).task }) } })
    const rid = 'r_IAPJHG1XwzqK'
    const w = await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('x') }, requestId: rid }, as(AGENT_A))
    expect(code(w)).toBe('ok')
    const r = await f.layer.call({ v: 1, command: ['request', 'show'], args: { id: rid } }, as(AGENT_A))
    expect(code(r)).toBe('ok')
    expect(r).toMatchObject({ result: { requestId: rid, status: 'done' } })
  })

  it('(control) an id with no known prefix is found', async () => {
    const f = makeFixture({ handlers: { 'tasks:create': (q) => ({ id: 'task_new', ...(q as { task: object }).task }) } })
    await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('x') }, requestId: 'qacustom12345' }, as(AGENT_A))
    const r = await f.layer.call({ v: 1, command: ['request', 'show'], args: { id: 'qacustom12345' } }, as(AGENT_A))
    expect(code(r)).toBe('ok')
  })
})

d('§4: another business\'s name never reads differently from one that does not exist', () => {
  // live: as the Beta agent, `principia version --business Nope --json` -> not_found, `principia version --business
  // Acme --json` -> ok; `principia watch --business Acme --json` -> ok with result.companyId "co_ff00ea13a0611bf2bcf1"
  // (Acme's id). Every scope-`any` command (status, version, skills, agent-context, watch) resolves --business against
  // all businesses and then skips the scope check, so an agent learns which other businesses exist, and their ids.
  it('`version --business <other business>` from an agent answers like an unknown name', async () => {
    const f = makeFixture()
    const other = await f.layer.call({ v: 1, command: ['version'], args: { companyId: 'Acme' } }, as(AGENT_B))
    const none = await f.layer.call({ v: 1, command: ['version'], args: { companyId: 'Nope' } }, as(AGENT_B))
    expect(code(other)).toBe(code(none))
    expect(JSON.stringify(other)).not.toContain(CO_A)
  })
})

describe('argv: a boolean flag never swallows the next word', () => {
  // live: `principia terminal send s_1rdi1ptsxb --enter 'echo MARKER_ONE' --json` -> ok, `sent: 1`: only Return was
  // typed, the text was lost (args.enter = 'echo MARKER_ONE', args.text unset). parseArgv takes the next word as the
  // value of any flag but --json/--yes/--no-*, without looking at the spec's flag types.
  it('`terminal send <id> --enter <text>` types the text and presses Return', () => {
    const p = parseArgv(['terminal', 'send', 's_x', '--enter', 'echo hi'])
    expect(p.envelope.args).toMatchObject({ id: 's_x', text: 'echo hi', enter: true })
  })
})

d('§11: the registry\'s own examples run', () => {
  // live: as General, `principia project add --paths /…/repos/qa-site --business Acme` -> bad_request "repos:add: paths:
  // Invalid input: expected array, received string" (exit 2); it only worked as --paths '["/…/qa-site"]'. That line is
  // the command's own example (`principia project add --help`). `project add <path>` (§11) is refused: no positionals.
  it('`project add --paths <one folder> --business Acme` adds the folder', async () => {
    const f = makeFixture({ handlers: { 'repos:add': (q) => [{ id: 'repo_1', ...(q as object) }] } })
    const p = parseArgv(['project', 'add', '--paths', '/Users/me/code/site', '--business', 'Acme'])
    const r = await f.layer.call(p.envelope, as(GENERAL))
    expect(code(r)).toBe('ok')
    expect(f.calls.find((c) => c.channel === 'repos:add')?.req).toMatchObject({ paths: ['/Users/me/code/site'] })
  })
})

d('flags the command does not take are never dropped silently', () => {
  // live: as the Acme agent, `principia task list --status done --limit 3` -> exit 0 with three `todo` tasks: --status
  // (in §11's `task list [--status] [--agent]`) is not a flag of the command and tasks:list's schema strips unknown keys,
  // so an agent that asked for done tasks is told about todo ones and cannot tell.
  it('`task list --status done` lists only done tasks, or refuses the flag', async () => {
    const rows = [{ id: 'task_1', companyId: CO_A, status: 'todo' }, { id: 'task_2', companyId: CO_A, status: 'done' }]
    // the handler filters (handlers/company.ts); the fake does what it does with the request it gets
    const f = makeFixture({ handlers: { 'tasks:list': (q) => rows.filter((t) => !(q as { status?: string })?.status || t.status === (q as { status: string }).status) } })
    const r = await f.layer.call({ v: 1, command: ['task', 'list'], args: { status: 'done' } }, as(AGENT_A))
    if (r.ok) expect(((r as { result?: unknown }).result as { status: string }[]).every((t) => t.status === 'done')).toBe(true)
    else expect(r.error.code).toBe('bad_request')
    expect(f.calls.find((c) => c.channel === 'tasks:list')?.req).toMatchObject({ status: 'done', companyId: CO_A })
  })

  it('a flag the command does not take is bad_request naming it', async () => {
    const f = makeFixture()
    const r = await f.layer.call({ v: 1, command: ['task', 'list'], args: { bogusFilter: 'x' } }, as(AGENT_A))
    expect(r).toMatchObject({ ok: false, error: { code: 'bad_request' } })
    expect((r as { error: { message: string } }).error.message).toContain('--bogus-filter')
    expect(f.calls.some((c) => c.channel === 'tasks:list')).toBe(false)
    // a composite's flags too
    const w = await f.layer.call({ v: 1, command: ['wait'], args: { for: 'done', chatId: 's_x', nope: 1 } }, as(GENERAL))
    expect(w).toMatchObject({ ok: false, error: { code: 'bad_request' } })
  })

  it('`--limit abc` is refused, not ignored', async () => {
    expect(() => parseArgv(['task', 'list', '--limit', 'abc'])).toThrow(/limit/)
    const f = makeFixture()
    const r = await f.layer.call({ v: 1, command: ['task', 'list'], args: {}, limit: Number.NaN }, as(AGENT_A))
    expect(r).toMatchObject({ ok: false, error: { code: 'bad_request' } })
  })
})

d('§10: principia mcp pages every list', () => {
  // live: the Acme agent's `principia mcp` tools/list: 46 tools (principia_task_list, _chat_list, _business_list,
  // _project_list, _worktree_list, _memory_note, …) have inputSchema {properties: {args: …}} with no limit, cursor or
  // request_id, because their zod request is optional (anyOf object|null). tools/call principia_task_list {"limit": 3}
  // returned 50 rows and a nextCursor that no argument can send back: an MCP agent never sees past the first 50.
  // (src/cli/mcp.test.ts passes only because its fake requestSchema makes tasks:list a plain object.)
  it('principia_task_list takes limit and cursor with the real tasks:list schema', async () => {
    const real = (ch: string): Record<string, unknown> | null => {
      const s = (REQUEST_SCHEMAS as Record<string, z.ZodType>)[ch]
      if (!s) return null
      const v = z.toJSONSchema(s, { unrepresentable: 'any', io: 'input' }) as Record<string, unknown>
      delete v.$schema
      return v
    }
    const rows = Array.from({ length: 120 }, (_, i) => ({ id: `task_${i}`, companyId: CO_A, status: 'todo' }))
    const f = makeFixture({ cli: { hq: { overview: () => ({}), call: vi.fn() } }, requestSchema: real, handlers: { 'tasks:list': () => rows } })
    const call = (env: CallEnvelope) => f.layer.call(env, as(AGENT_A))
    const loaded = await loadTools(call, null)
    const tool = loaded.tools.find((t) => t.name === 'principia_task_list')!
    expect(tool.inputSchema).toMatchObject({ properties: { limit: { type: 'integer' }, cursor: { type: 'string' } } })
    const r = await mcpHandlers(call, null, loaded).callTool('principia_task_list', { limit: 5 })
    expect((JSON.parse(r.content[0]!.text) as { result: unknown[] }).result).toHaveLength(5)
  })
})

d('§11: a General command that fails leaves nothing half done', () => {
  // live: as General, `principia worktree create qa-site --title "QA dark mode" --prompt noop --profile-id
  // prof_rgd95m9obj` (the Shell profile) -> bad_request "Choose Claude, Codex, Cursor, or Gemini to work on this task"
  // (exit 2), and task AC-123 "QA dark mode" stayed on Acme's board in todo. Each retry with a new request id files one
  // more task.
  it('a failed worktree create leaves no open task behind', async () => {
    const created = new Set<string>()
    const f = makeFixture({
      cli: {},
      handlers: {
        'repos:list': () => [{ id: 'repo_1', name: 'qa-site', companyId: CO_A, path: '/tmp/qa-site', exists: true }],
        'tasks:create': (q) => {
          const id = `task_wt${created.size}`
          created.add(id)
          return { id, identifier: 'AC-1', ...(q as { task: object }).task }
        },
        'tasks:update': (q) => {
          const u = q as { id: string; patch: { status?: string } }
          if (u.patch?.status === 'canceled') created.delete(u.id)
          return { id: u.id }
        },
        'taskWork:start': () => {
          throw Object.assign(new Error('Choose Claude, Codex, Cursor, or Gemini to work on this task'), { code: 'bad_request' })
        }
      }
    })
    const r = await f.layer.call({ v: 1, command: ['worktree', 'create'], args: { project: 'qa-site', title: 'QA dark mode', prompt: 'noop', profileId: 'prof_shell' } }, as(GENERAL))
    expect(r.ok).toBe(false)
    expect([...created]).toEqual([])
  })
})

d('§3.3: the socket answers a client that half-closes after its request', () => {
  // live: `(printf '<envelope>\n') | nc -U $PRINCIPIA_SOCKET` from inside a session printed nothing; the same envelope
  // with stdin held open (`; sleep 3`) got its answer. The server is created without allowHalfOpen, so the client's
  // end() closes the server side before the (peer-checked, async) reply is written.
  it('a request followed by end() still gets its one reply line', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phalf-'))
    const sock = path.join(dir, 'p.sock')
    const s = await startCommandSocket({
      path: sock,
      handle: async () => {
        await new Promise((res) => setTimeout(res, 50))
        return { ok: true, result: 'pong', meta: { command: 'version', requestId: null, caller: 'x', schema: '1.1' } }
      }
    })
    try {
      const got = await new Promise<string>((resolve) => {
        const c = net.createConnection(sock)
        let buf = ''
        c.setEncoding('utf8')
        c.on('connect', () => {
          c.write(`${JSON.stringify({ v: 1, command: ['version'] })}\n`)
          c.end()
        })
        c.on('data', (x: string) => (buf += x))
        c.on('close', () => resolve(buf))
        c.on('error', () => resolve(buf))
      })
      expect(got).toContain('"pong"')
    } finally {
      await s.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

d('§8.2: General\'s starts count against the business it names by name or by project', () => {
  const live = (f: ReturnType<typeof makeFixture>): void => {
    for (let i = 0; i < 4; i++) row(f.db, 'sessions', { id: `s_live${i}`, title: 't', profile_id: 'p', adapter: 'claude', cwd: '/', status: 'running', cols: 80, rows: 24, started_at: 'x', artifacts_dir: '/', log_path: '/', company_id: CO_A, cmd_started_by: 's_general', cmd_depth: 1 })
  }
  it('`business ask Acme …` and hq_start_chat at the limit are limit_reached, and nothing starts', async () => {
    const hqCall = vi.fn(async () => ({ session_id: 's_new' }))
    const f = makeFixture({ cli: { hq: { overview: () => ({}), call: hqCall } } })
    live(f)
    const byName = await f.layer.call({ v: 1, command: ['business', 'ask'], args: { business: 'Acme', prompt: 'Write it' } }, as(GENERAL))
    expect(code(byName)).toBe('limit_reached')
    await expect(callHqAlias(f.layer, 's_general', 'hq_start_chat', { company: 'Acme', prompt: 'Write it' })).rejects.toThrow(/agent-started/)
    expect(hqCall).not.toHaveBeenCalled()
  })

  it('`worktree create <project>` counts against the project\'s business', async () => {
    const f = makeFixture({ cli: {}, handlers: { 'repos:list': () => [{ id: 'repo_1', name: 'qa-site', companyId: CO_A, path: '/tmp/qa-site', exists: true }] } })
    live(f)
    const r = await f.layer.call({ v: 1, command: ['worktree', 'create'], args: { project: 'qa-site', title: 'x', prompt: 'y' } }, as(GENERAL))
    expect(code(r)).toBe('limit_reached')
    expect(f.calls.some((c) => c.channel === 'tasks:create')).toBe(false)
  })
})

d('§9: a wait stops when its caller goes away', () => {
  it('wait and chat result end (canceled) once the caller\'s signal aborts, long before their timeout', async () => {
    const t = 0
    const f = makeFixture({
      cli: {
        session: () => ({ id: 's_agenta', status: 'running', title: 't', companyId: CO_A }) as never,
        chat: () => ({ turn: 'working', items: [] }) as never,
        // the clock never moves: only the caller going away can end these waits
        now: () => t,
        sleep: () => new Promise((r) => setTimeout(r, 1))
      }
    })
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 5)
    const started = Date.now()
    const w = await f.layer.call({ v: 1, command: ['wait'], args: { for: 'done', chatId: 's_agenta', timeout: 3300 } }, { kind: 'caller', caller: AGENT_A, signal: ac.signal })
    expect(code(w)).toBe('canceled')
    const ac2 = new AbortController()
    ac2.abort()
    const c = await f.layer.call({ v: 1, command: ['chat', 'result'], args: { id: 's_agenta', waitS: 600 } }, { kind: 'caller', caller: AGENT_A, signal: ac2.signal })
    expect(code(c)).toBe('canceled')
    expect(Date.now() - started).toBeLessThan(5000)
  })
})
