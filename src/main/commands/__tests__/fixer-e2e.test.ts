/**
 * Fixer of the end-to-end QA of feat/cli-first: the founder token from a forked-away agent, the native confirm that
 * froze main after an approval, `task work start` / `agent open` under the limits, `business setup` saying only what
 * it made, `business show` naming its business over MCP, a vibiz key inside a longer string, and untracked files in
 * `worktree diff`. The QA reproductions are in qa-business-phase-3, qa-cli-phase-3 and qa-e2e.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Reaper, type ProcessTable, type ProcRow } from '../../engine/reaper'
import { makePeerCheck } from '../peer'
import type { TokenInfo } from '../tokens'
import { currentCall } from '../context'
import { liftBusiness } from '../dispatch'
import { inputSchemaOf } from '../flags'
import { byPath } from '../../../shared/commands/registry'
import type { CallResult, Caller } from '../../../shared/commands/types'
import { FOUNDER_CLI, FOUNDER_UI } from '../../../shared/commands/types'
import { VibizReader } from '../../business/vibiz'
import type { CliHost } from '../composite/cli'
import { AGENT_A, CO_A, makeFixture, nativeOk, row } from './fixture'

const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)

describe('§3.3: the founder token is not taken from a process that only looks like an app launchd started', () => {
  const UD = '/tmp/ud'
  const ps = (rows: Partial<ProcRow>[]): ProcRow[] => rows.map((r) => ({ pid: 0, ppid: 1, pgid: 0, etimeMs: 1000, command: 'x', env: null, ...r }) as ProcRow)
  const rows = ps([
    { pid: 100, ppid: 1, pgid: 100, command: 'Principia' },
    { pid: 200, ppid: 100, pgid: 200, command: 'zsh', env: ` HIVE_SPAWN_ID=s_a HIVE_USER_DATA=${UD} ` },
    // a double fork that exec'd an app's binary as a script interpreter, which then runs principia
    { pid: 300, ppid: 1, pgid: 300, command: '/Applications/Cursor.app/Contents/MacOS/Cursor -e …', env: ' ELECTRON_RUN_AS_NODE=1 HOME=/Users/me ' },
    { pid: 301, ppid: 300, pgid: 300, command: 'principia business list' },
    // a tool that lives inside an app bundle but is not its app (Xcode's python)
    { pid: 400, ppid: 1, pgid: 400, command: '/Applications/Xcode.app/Contents/Developer/usr/bin/python3 x.py' },
    { pid: 401, ppid: 400, pgid: 400, command: 'principia business list' },
    // the real thing: an app (Claude) running the CLI
    { pid: 800, ppid: 1, pgid: 800, command: '/Applications/Claude.app/Contents/MacOS/Claude', env: ' HOME=/Users/me ' },
    { pid: 801, ppid: 800, pgid: 801, command: 'principia business list' }
  ])
  const exe: Record<number, string> = {
    300: '/Applications/Cursor.app/Contents/MacOS/Cursor',
    400: '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
    800: '/Applications/Claude.app/Contents/MacOS/Claude'
  }
  const t: ProcessTable = {
    snapshot: async () => rows,
    snapshotSync: () => rows,
    signal: () => true,
    cwds: async () => new Map(),
    ttys: async (pids) => new Map(pids.map((p) => [p, p === 200 ? 'ttys005' : '??'])),
    exePath: async (p) => exe[p] ?? null
  }
  const reaper = new Reaper({ userData: UD, table: t, selfPid: 100, selfSpawnId: null, sampleMs: 0 })
  reaper.register('s_a', 200)
  const check = makePeerCheck({ belongsTo: (o, p) => reaper.belongsTo(o, p), underAnyOwner: (p) => reaper.underAnyOwner(p), escapedOwner: (p) => reaper.escapedOwner(p) })
  const founder: TokenInfo = { id: 'tok_f', ownerId: null, caller: FOUNDER_CLI, depth: 0, parentId: null, personId: 'founder', expiresAt: '' }

  it('an app binary run as a script interpreter (ELECTRON_RUN_AS_NODE) is not an app', async () => {
    await expect(check(founder, 301)).rejects.toMatchObject({ code: 'peer_refused' })
  })
  it('a binary inside a bundle that is not the app\'s own executable is not an app', async () => {
    await expect(check(founder, 401)).rejects.toMatchObject({ code: 'peer_refused' })
  })
  it('an app launchd started still runs the CLI as the founder', async () => {
    await expect(check(founder, 801)).resolves.toBeUndefined()
  })
})

const d = nativeOk ? describe : describe.skip

d('§5: an approved or --yes irreversible call is confirmed once, by the command layer', () => {
  const seen: (boolean | undefined)[] = []
  const handlers = { 'taskWork:remove': () => (seen.push(currentCall()?.confirmed), { id: 'task_parent' }) }

  it('an agent\'s card approved on the Mac runs the handler confirmed (no second, native confirm)', async () => {
    seen.length = 0
    const f = makeFixture({ handlers })
    const asked = await f.layer.call({ v: 1, command: ['task', 'work', 'remove'], args: { id: 'task_parent' }, requestId: 'fix-twrm-0001' }, as(AGENT_A))
    expect(code(asked)).toBe('waiting_for_you')
    expect(seen).toEqual([])
    const ap = (asked as { approval: { id: string } }).approval.id
    expect((await f.approvals.decide(ap, 'approve', 'ui')).status).toBe('approved')
    expect(seen).toEqual([true])
  })
  it('the founder\'s --yes is the confirm; without it nothing runs; the window\'s own call is not pre-confirmed', async () => {
    seen.length = 0
    const f = makeFixture({ handlers })
    expect(code(await f.layer.call({ v: 1, command: ['task', 'work', 'remove'], args: { id: 'task_parent' } }, as(FOUNDER_CLI)))).toBe('confirm_required')
    expect(seen).toEqual([])
    expect(code(await f.layer.call({ v: 1, command: ['task', 'work', 'remove'], args: { id: 'task_parent' }, yes: true }, as(FOUNDER_CLI)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['task', 'work', 'remove'], args: { id: 'task_parent' } }, as(FOUNDER_UI)))).toBe('ok')
    expect(seen).toEqual([true, undefined])
  })
})

d('§8.2: task work start counts against the business\'s limits', () => {
  it('an agent past its concurrency gets limit_reached from task work start, like task start', async () => {
    const f = makeFixture()
    const max = f.limits.values(CO_A).concurrency
    const held: (() => void)[] = []
    for (let i = 0; i < max; i++) held.push(f.limits.reserve(CO_A))
    const r = await f.layer.call({ v: 1, command: ['task', 'work', 'start'], args: { id: 'task_parent', profileId: 'prof_1' } }, as(AGENT_A))
    expect(code(r)).toBe('limit_reached')
    expect(f.calls.some((c) => c.channel === 'taskWork:start')).toBe(false)
    for (const h of held) h()
  })
})

describe('§10: a business-scoped composite takes its business as a tool argument', () => {
  it('business show\'s MCP schema has `business`, and dispatch reads it as --business', () => {
    const spec = byPath(['business', 'show'])!
    const schema = inputSchemaOf(spec) as { properties: Record<string, unknown> }
    expect(schema.properties.business).toBeDefined()
    expect(schema.properties.fresh).toBeDefined()
    expect(liftBusiness(spec, { business: 'Acme', fresh: true })).toEqual({ companyId: 'Acme', fresh: true })
    // a named companyId wins; a command whose own flag is not a business is untouched
    expect(liftBusiness(spec, { business: 'Acme', companyId: 'co_x' })).toEqual({ business: 'Acme', companyId: 'co_x' })
  })
})

describe('§12.1: a vibiz key is cut out of every part of a JSON answer', () => {
  it('inside a value, inside a key, and another key-shaped secret or Bearer credential', async () => {
    const key = 'vz_sk_live_qa_111111111111111111'
    const reader = new VibizReader({
      exec: async (argv) => ({
        code: 0,
        stdout: argv.includes('payments')
          ? JSON.stringify({ [`k ${key}`]: 1, url: `https://x.example/?k=${key}`, other: 'try sk_live_abcdefghijklmnop now', auth: 'Authorization: Bearer abcdefghijklmnopqrstuv', ok: 'balance 12 usd' })
          : '{}',
        stderr: ''
      }),
      keyOf: () => key,
      baseEnv: () => ({ PATH: '/usr/bin:/bin', HOME: '/tmp' })
    })
    const v = await reader.read('co_a', 'acme-shop')
    const s = JSON.stringify(v)
    expect(s).not.toContain(key)
    expect(s).not.toContain('sk_live_abcdefghijklmnop')
    expect(s).not.toContain('abcdefghijklmnopqrstuv')
    expect(s).toContain('balance 12 usd')
  })
})

function git(cwd: string, ...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-c', 'user.email=qa@example.com', '-c', 'user.name=qa', ...args], { cwd }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    )
  })
}

d('§11 worktree diff: untracked files', () => {
  it('--stat lists a new file with its line count, ignored files stay out, a changed file keeps its patch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wt-diff-'))
    try {
      await git(dir, 'init', '-q')
      fs.writeFileSync(path.join(dir, 'README.md'), '# app\n')
      fs.writeFileSync(path.join(dir, '.gitignore'), 'build/\n')
      await git(dir, 'add', '.')
      await git(dir, 'commit', '-qm', 'init')
      const base = (await git(dir, 'rev-parse', 'HEAD')).stdout.trim()
      fs.writeFileSync(path.join(dir, 'README.md'), '# app\nmore\n')
      fs.mkdirSync(path.join(dir, 'src'))
      fs.writeFileSync(path.join(dir, 'src', 'new file.ts'), 'a\nb\n')
      fs.mkdirSync(path.join(dir, 'build'))
      fs.writeFileSync(path.join(dir, 'build', 'out.js'), 'x\n')
      const host: Omit<CliHost, 'appVersion'> = { sleep: async () => undefined, exec: (_f, args, cwd) => git(cwd, ...args), worktreeBaseSha: () => base }
      const f = makeFixture({ cli: host })
      row(f.db, 'repos', { id: 'repo_acme', name: 'acme-app', path: dir, added_at: 'x' })
      row(f.db, 'company_repos', { repo_id: 'repo_acme', company_id: CO_A })
      row(f.db, 'worktrees', { id: 'wt_one', run_id: 'task_parent', repo_id: 'repo_acme', repo_path: dir, path: dir, branch: 'hive/x', base: 'main', status: 'active', created_at: 'x' })
      f.handlers.set('worktrees:list', () => [{ id: 'wt_one', path: dir, branch: 'hive/x', status: 'active' }])
      const stat = await f.layer.call({ v: 1, command: ['worktree', 'diff'], args: { id: 'wt_one', stat: true } }, as(FOUNDER_CLI))
      expect((stat as { result: unknown }).result).toEqual([
        { path: 'README.md', added: 1, removed: 0 },
        { path: 'src/new file.ts', added: 2, removed: 0, untracked: true }
      ])
      const full = (await f.layer.call({ v: 1, command: ['worktree', 'diff'], args: { id: 'wt_one' } }, as(AGENT_A))) as { result: { path: string; patch: string | null }[] }
      expect(full.result.find((x) => x.path === 'README.md')!.patch).toContain('+more')
      expect(full.result.find((x) => x.path === 'src/new file.ts')!.patch).toContain('+b')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
