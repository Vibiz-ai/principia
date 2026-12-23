import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeSlug } from '../src/agents.ts'
import { ftsQuery, handoffPrompt } from '../src/sessions/index.ts'
import { isInjected, normalizeRepo, parseClaudeSession, stripInjectedPrefix, toDigest } from '../src/sessions/parse.ts'
import { gitRepo, type Harness, harness, pairPhone } from './helpers.ts'

let h: Harness | null = null
let root: string | null = null
afterEach(async () => {
  await h?.close()
  h = null
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

const CLAUDE_ID = '11111111-1111-4111-8111-111111111111'
const CODEX_ID = '22222222-2222-4222-8222-222222222222'
const ARCHIVED_ID = '33333333-3333-4333-8333-333333333333'

const jsonl = (lines: unknown[]): string => lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
const write = (path: string, body: string): void => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}

function claudeLines(cwd: string, id = CLAUDE_ID): unknown[] {
  const base = { cwd, sessionId: id }
  return [
    { type: 'user', ...base, timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'Fix the login bug in the café module' } },
    { type: 'user', ...base, timestamp: '2026-12-01T10:00:01.000Z', message: { role: 'user', content: '<system-reminder>injected zebra</system-reminder>' } },
    {
      type: 'assistant',
      ...base,
      timestamp: '2026-12-01T10:00:02.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'I fixed the login bug.' }, { type: 'tool_use', name: 'Bash', input: { command: 'echo hippo' } }] },
    },
    { type: 'user', ...base, timestamp: '2026-12-01T10:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'tool output walrus' }] } },
    { type: 'user', ...base, isSidechain: true, timestamp: '2026-12-01T10:00:04.000Z', message: { role: 'user', content: 'sidechain giraffe' } },
    { type: 'user', ...base, timestamp: '2026-12-01T10:00:05.000Z', message: { role: 'user', content: 'Thanks, now add a test' } },
  ]
}

function codexLines(id: string, cwd: string, said: string, at = '2026-12-02T09:00:00.000Z'): unknown[] {
  const msg = (role: string, type: string, text: string) => ({ timestamp: at, type: 'response_item', payload: { type: 'message', role, content: [{ type, text }] } })
  return [
    { timestamp: at, type: 'session_meta', payload: { id, cwd, timestamp: at } },
    msg('user', 'input_text', '<environment_context>cwd octopus</environment_context>'),
    msg('user', 'input_text', said),
    msg('assistant', 'output_text', `Done: ${said.toLowerCase()}`),
  ]
}

/** a temp dir with Claude Code and Codex session files, and a harness that indexes them */
async function setup(o: { claudeCwd?: string; codexCwd?: string } = {}) {
  root = mkdtempSync(join(tmpdir(), 'prn-sess-'))
  const projectsDir = join(root, 'claude-projects')
  const codexHome = join(root, 'codex')
  const claudeCwd = o.claudeCwd ?? '/work/app'
  const claudeFile = join(projectsDir, claudeSlug(claudeCwd), `${CLAUDE_ID}.jsonl`)
  write(claudeFile, jsonl(claudeLines(claudeCwd)))
  // subagents' files are not sessions of their own
  write(join(projectsDir, claudeSlug(claudeCwd), 'subagents', 'agent-a.jsonl'), jsonl([{ type: 'user', cwd: claudeCwd, sessionId: 'sub', message: { content: 'subagent pelican' } }]))
  write(join(projectsDir, claudeSlug(claudeCwd), CLAUDE_ID, 'subagents', 'agent-b.jsonl'), jsonl([{ type: 'user', cwd: claudeCwd, sessionId: 'sub2', message: { content: 'subagent pelican' } }]))
  // a file with no user message (hooks only) is no session
  write(join(projectsDir, claudeSlug(claudeCwd), '44444444-4444-4444-8444-444444444444.jsonl'), jsonl([{ type: 'summary', summary: 'empty heron' }]))
  const codexFile = join(codexHome, 'sessions', '2026', '12', '02', `rollout-2026-12-02T09-00-00-${CODEX_ID}.jsonl`)
  write(codexFile, jsonl(codexLines(CODEX_ID, o.codexCwd ?? '/work/web', 'Add a dark mode toggle')))
  const archivedFile = join(codexHome, 'archived_sessions', `rollout-2026-11-01T09-00-00-${ARCHIVED_ID}.jsonl`)
  write(archivedFile, jsonl(codexLines(ARCHIVED_ID, '/work/old', 'Rename the billing table', '2026-11-01T09:00:00.000Z')))
  h = await harness({ dir: root, config: { claudeProjectsDir: projectsDir, codexHome, indexSessions: true } })
  await h.srv.services.sessions.index()
  return { h, projectsDir, codexHome, claudeFile, codexFile, archivedFile }
}

const search = (h: Harness, query = '', more: Record<string, unknown> = {}) => h.ok('session.search', { query, ...more })

describe('session index', () => {
  it('indexes Claude Code and Codex sessions, without injected text, tool output, sidechains or subagents', async () => {
    const { h } = await setup()
    const r = await search(h)
    expect(r.indexing).toBe(false)
    // newest first
    expect(r.items.map((i: any) => i.key)).toEqual([`server:codex:${CODEX_ID}`, `server:claude:${CLAUDE_ID}`, `server:codex:${ARCHIVED_ID}`])
    const claude = r.items[1]
    expect(claude).toMatchObject({
      machine: 'server',
      cli: 'claude',
      sessionId: CLAUDE_ID,
      title: 'Fix the login bug in the café module',
      cwd: '/work/app',
      turns: 3,
      snippet: 'Thanks, now add a test',
      resumable: true,
      agentId: null,
      projectId: null,
      startedAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:05.000Z',
    })
    for (const word of ['zebra', 'walrus', 'giraffe', 'pelican', 'octopus', 'hippo', 'heron']) expect((await search(h, word)).items, word).toEqual([])
    expect((await h.ok('session.machines')).items).toEqual([{ machine: 'server', sessions: 3, lastSyncAt: expect.any(String) }])
  })

  it('re-reads only changed files and forgets deleted ones', async () => {
    const { h, claudeFile, archivedFile } = await setup()
    const { db } = h.srv.core
    // an unchanged file is not read again: a title changed in the index stays
    db.run(`UPDATE sessions SET title = 'kept' WHERE key = :k`, { k: `server:codex:${CODEX_ID}` })
    appendFileSync(claudeFile, jsonl([{ type: 'user', cwd: '/work/app', sessionId: CLAUDE_ID, timestamp: '2026-12-03T10:00:00.000Z', message: { content: 'also migrate the flamingo table' } }]))
    utimesSync(claudeFile, new Date('2026-12-03T10:00:00Z'), new Date('2026-12-03T10:00:00Z'))
    unlinkSync(archivedFile)
    await h.srv.services.sessions.index()
    const all = await search(h)
    expect(all.items.map((i: any) => i.key)).toEqual([`server:claude:${CLAUDE_ID}`, `server:codex:${CODEX_ID}`])
    expect(all.items[1].title).toBe('kept')
    expect(all.items[0]).toMatchObject({ turns: 4, snippet: 'also migrate the flamingo table' })
    expect((await search(h, 'flamingo')).items).toHaveLength(1)
    expect((await search(h, 'billing')).items).toHaveLength(0)
    // the FTS index follows deletes (external content kept in sync)
    expect(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions_fts WHERE sessions_fts MATCH '"rename"'`)!.n).toBe(0)
  })

  it('a copy of a transcript (made for session.continue) does not make a second session; the newest file holds it', async () => {
    const { h, projectsDir, claudeFile } = await setup()
    const copy = join(projectsDir, claudeSlug('/work/app-2'), `${CLAUDE_ID}.jsonl`)
    write(copy, readFileSync(claudeFile, 'utf8'))
    utimesSync(copy, new Date('2030-01-01T00:00:00Z'), new Date('2030-01-01T00:00:00Z'))
    await h.srv.services.sessions.index()
    const rows = h.srv.core.db.all<{ path: string }>(`SELECT path FROM sessions WHERE session_id = :id`, { id: CLAUDE_ID })
    expect(rows.map((r) => r.path)).toEqual([copy])
    // the copy goes: the original holds the session again
    unlinkSync(copy)
    await h.srv.services.sessions.index()
    await h.srv.services.sessions.index()
    expect(h.srv.core.db.all<{ path: string }>(`SELECT path FROM sessions WHERE session_id = :id`, { id: CLAUDE_ID }).map((r) => r.path)).toEqual([claudeFile])
  })
})

describe('session.search', () => {
  it('every word must match, each as a prefix, accents ignored; hits come in [[ ]]', async () => {
    const { h } = await setup()
    expect((await search(h, 'log')).items.map((i: any) => i.cli)).toEqual(['claude'])
    expect((await search(h, 'login fixed')).items).toHaveLength(1)
    expect((await search(h, 'login dark')).items).toHaveLength(0)
    expect((await search(h, 'cafe')).items).toHaveLength(1)
    expect((await search(h, 'CAFÉ')).items).toHaveLength(1)
    const hit = (await search(h, 'toggle')).items[0]
    expect(hit.key).toBe(`server:codex:${CODEX_ID}`)
    expect(hit.snippet).toContain('[[toggle]]')
  })

  it('quotes, punctuation and FTS5 operators in the query are plain text', async () => {
    const { h } = await setup()
    for (const q of ['"', 'login"', '"login', 'AND', 'login OR', 'NOT login', 'login*', '(login)', 'title:login', 'NEAR(login bug)', '-login', '^login', '{login}', "l'login", '***', '.']) {
      const r = await h.call('session.search', { query: q })
      expect(r.status, q).toBe('ok')
    }
    expect((await search(h, '(login)')).items).toHaveLength(1)
    expect((await search(h, 'title:login')).items).toHaveLength(0)
    // no words at all: the newest
    expect((await search(h, '***')).items).toHaveLength(3)
    expect(ftsQuery('a "b" c*')).toBe('"a"* """b"""* "c*"*')
  })

  it('filters by cli, machine and project', async () => {
    const repo = gitRepo(mkdtempSync(join(tmpdir(), 'prn-repo-')))
    const { h } = await setup({ claudeCwd: join(repo, 'src') })
    expect((await search(h, '', { cli: 'codex' })).items.map((i: any) => i.sessionId)).toEqual([CODEX_ID, ARCHIVED_ID])
    expect((await search(h, '', { machine: 'server' })).items).toHaveLength(3)
    expect((await search(h, '', { machine: 'Mac' })).items).toHaveLength(0)
    const p = await h.ok('project.add', { name: 'App', path: repo })
    const mine = await search(h, '', { projectId: p.id })
    expect(mine.items.map((i: any) => i.sessionId)).toEqual([CLAUDE_ID])
    expect(mine.items[0].projectId).toBe(p.id)
    expect((await search(h, 'login', { projectId: p.id })).items).toHaveLength(1)
    expect((await search(h, 'toggle', { projectId: p.id })).items).toHaveLength(0)
    rmSync(repo, { recursive: true, force: true })
  })
})

const digest = (over: Record<string, unknown> = {}) => ({
  cli: 'claude',
  sessionId: 'mac-1',
  title: 'Mac work on the checkout page',
  cwd: '/Users/me/shop',
  repo: 'github.com/me/shop',
  startedAt: '2026-12-05T10:00:00.000Z',
  updatedAt: '2026-12-05T11:00:00.000Z',
  messages: [
    { role: 'user', text: 'Make the checkout page faster', at: '2026-12-05T10:00:00.000Z' },
    { role: 'assistant', text: 'I cached the cart totals', at: '2026-12-05T10:30:00.000Z' },
    { role: 'user', text: 'Now the receipts', at: '2026-12-05T11:00:00.000Z' },
  ],
  ...over,
})

describe('session.import', () => {
  it('stores another machine’s sessions: searchable, with their state and machine', async () => {
    const { h } = await setup()
    expect(await h.ok('session.import', { machine: 'Mac', items: [digest(), digest({ sessionId: 'mac-2', title: 'Other', updatedAt: '2026-12-06T00:00:00Z', messages: [{ role: 'user', text: 'Something else', at: null }] })] })).toEqual({ imported: 2 })
    expect(await h.ok('session.import.state', { machine: 'Mac' })).toEqual({ machine: 'Mac', items: { 'mac-1': '2026-12-05T11:00:00.000Z', 'mac-2': '2026-12-06T00:00:00.000Z' } })
    const machines = (await h.ok('session.machines')).items
    expect(machines.map((m: any) => [m.machine, m.sessions])).toEqual([['server', 3], ['Mac', 2]])
    expect(machines[1].lastSyncAt).toBe('2026-12-18T08:00:00.000Z')
    const hit = (await search(h, 'cart')).items
    expect(hit).toHaveLength(1)
    expect(hit[0]).toMatchObject({ key: 'Mac:claude:mac-1', machine: 'Mac', resumable: false, turns: 3, snippet: expect.stringContaining('[[cart]]') })
    expect((await search(h, '', { machine: 'Mac' })).items.map((i: any) => i.sessionId)).toEqual(['mac-2', 'mac-1'])
    // a new import of the session replaces its text
    await h.ok('session.import', { machine: 'Mac', items: [digest({ messages: [{ role: 'user', text: 'Only the invoices now', at: null }] })] })
    expect((await search(h, 'cart')).items).toHaveLength(0)
    expect((await h.ok('session.get', { key: 'Mac:claude:mac-1' })).messages).toEqual([{ role: 'user', text: 'Only the invoices now', at: null }])
  })

  it('names the machine after the calling device, and never "server"', async () => {
    const { h } = await setup()
    const phone = await pairPhone(h)
    await h.ok('session.import', { items: [digest()] }, { caller: { kind: 'owner', deviceId: phone.deviceId } })
    expect((await h.ok('session.import.state', {}, { caller: { kind: 'owner', deviceId: phone.deviceId } })).machine).toBe('iPhone')
    await h.ok('session.import', { items: [digest()] })
    expect((await h.ok('session.import.state', {})).machine).toBe('device')
    for (const machine of ['server', 'Server', ' SERVER ']) {
      const r = (await h.call('session.import', { machine, items: [digest()] })) as any
      expect(r.error?.code, machine).toBe('invalid_args')
    }
    expect(((await h.call('session.import.state', { machine: 'server' })) as any).error.code).toBe('invalid_args')
  })
})

describe('session.get', () => {
  it('reads a server session from its file, newest `limit` messages', async () => {
    const { h } = await setup()
    const r = await h.ok('session.get', { key: `server:claude:${CLAUDE_ID}` })
    expect(r.truncated).toBe(false)
    expect(r.messages.map((m: any) => [m.role, m.text])).toEqual([
      ['user', 'Fix the login bug in the café module'],
      ['assistant', 'I fixed the login bug.'],
      ['user', 'Thanks, now add a test'],
    ])
    expect(r.session.snippet).toBe('Thanks, now add a test')
    const last = await h.ok('session.get', { key: `server:claude:${CLAUDE_ID}`, limit: 1 })
    expect(last).toMatchObject({ truncated: true, messages: [{ role: 'user', text: 'Thanks, now add a test' }] })
    expect(((await h.call('session.get', { key: 'server:claude:nope' })) as any).error.code).toBe('not_found')
  })

  it('reads an imported session from what was sent', async () => {
    const { h } = await setup()
    await h.ok('session.import', { machine: 'Mac', items: [digest()] })
    const r = await h.ok('session.get', { key: 'Mac:claude:mac-1', limit: 2 })
    expect(r).toMatchObject({ truncated: true, session: { machine: 'Mac', title: 'Mac work on the checkout page' } })
    expect(r.messages.map((m: any) => m.text)).toEqual(['I cached the cart totals', 'Now the receipts'])
  })
})

describe('session.continue', () => {
  it('resumes a server Claude session in a new worktree, its transcript copied under the new cwd', async () => {
    const repo = gitRepo(mkdtempSync(join(tmpdir(), 'prn-repo-')))
    const { h, projectsDir, claudeFile } = await setup({ claudeCwd: join(repo, 'src') })
    const p = await h.ok('project.add', { name: 'App', path: repo })
    const a = await h.ok('session.continue', { key: `server:claude:${CLAUDE_ID}`, prompt: 'carry on with the tests' })
    expect(a).toMatchObject({ projectId: p.id, sessionId: CLAUDE_ID, cli: 'claude', name: 'Fix the login bug in the café module' })
    expect(a.worktreeId).not.toBeNull()
    const spec = h.daemon.last()
    const wt = await h.ok('worktree.list', { projectId: p.id })
    expect(spec.cwd).toBe(wt.items[0].path)
    expect(spec.args.slice(spec.args.indexOf('--resume'), spec.args.indexOf('--resume') + 2)).toEqual(['--resume', CLAUDE_ID])
    expect(spec.args).not.toContain('--session-id')
    expect(spec.args.slice(-2)).toEqual(['--', 'carry on with the tests'])
    const copy = join(projectsDir, claudeSlug(spec.cwd), `${CLAUDE_ID}.jsonl`)
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(claudeFile, 'utf8'))
    // the past turns are not read into the new agent's transcript (nor priced) again
    expect(h.srv.core.db.get<any>('SELECT transcript_path, transcript_offset FROM agents WHERE id = :id', { id: a.id })).toEqual({ transcript_path: copy, transcript_offset: readFileSync(copy).length })
    // the session now shows its agent, which is live: continuing again opens it instead
    expect((await search(h, 'login')).items[0].agentId).toBe(a.id)
    const again = (await h.call('session.continue', { key: `server:claude:${CLAUDE_ID}`, prompt: 'x' })) as any
    expect(again.error).toMatchObject({ code: 'conflict', hint: expect.stringContaining(a.id) })
    rmSync(repo, { recursive: true, force: true })
  })

  it('resumes a session of the main checkout there (no copy), and a Codex one with codex resume', async () => {
    const { h, projectsDir } = await setup({ claudeCwd: '/placeholder' })
    const appDir = join(h.dir, 'app')
    const webDir = join(h.dir, 'web')
    mkdirSync(appDir)
    mkdirSync(webDir)
    // sessions that ran in the projects' own folders
    write(join(projectsDir, claudeSlug(appDir), '55555555-5555-4555-8555-555555555555.jsonl'), jsonl(claudeLines(appDir, '55555555-5555-4555-8555-555555555555')))
    write(join(h.config.codexHome, 'sessions', '2026', '12', '09', 'rollout-2026-12-09T00-00-00-66666666-6666-4666-8666-666666666666.jsonl'), jsonl(codexLines('66666666-6666-4666-8666-666666666666', webDir, 'Ship the beta')))
    await h.srv.services.sessions.index()
    const app = await h.ok('project.add', { name: 'App', path: appDir })
    const web = await h.ok('project.add', { name: 'Web', path: webDir })

    const a = await h.ok('session.continue', { key: 'server:claude:55555555-5555-4555-8555-555555555555', prompt: 'go on' })
    expect(a).toMatchObject({ projectId: app.id, worktreeId: null, sessionId: '55555555-5555-4555-8555-555555555555' })
    expect(h.daemon.last()).toMatchObject({ cwd: appDir, file: 'claude' })
    expect(h.daemon.last().args).toContain('--resume')

    const c = await h.ok('session.continue', { key: 'server:codex:66666666-6666-4666-8666-666666666666', prompt: 'next step', permissionMode: 'plan' })
    expect(c).toMatchObject({ projectId: web.id, cli: 'codex', sessionId: '66666666-6666-4666-8666-666666666666' })
    const spec = h.daemon.last()
    expect(spec.file).toBe('codex')
    expect(spec.args.slice(-4)).toEqual(['resume', '66666666-6666-4666-8666-666666666666', '--', 'next step'])
  })

  it('a session no project matches needs projectId', async () => {
    const { h } = await setup()
    const r = (await h.call('session.continue', { key: `server:claude:${CLAUDE_ID}`, prompt: 'x' })) as any
    expect(r.error.code).toBe('invalid_args')
  })

  it('hands another machine’s session to a new agent with its conversation as context', async () => {
    const { h } = await setup()
    await h.ok('session.import', { machine: 'Mac', items: [digest()] })
    // no project has its repo: projectId is required
    expect(((await h.call('session.continue', { key: 'Mac:claude:mac-1', prompt: 'finish it' })) as any).error.code).toBe('invalid_args')

    // a project whose checkout's origin is the session's repo matches it
    const repo = gitRepo(h.dir)
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:me/shop.git'], { cwd: repo })
    const p = await h.ok('project.add', { name: 'Shop', path: repo })
    expect((await search(h, 'cart')).items[0].projectId).toBe(p.id)
    const a = await h.ok('session.continue', { key: 'Mac:claude:mac-1', prompt: 'finish it' })
    expect(a).toMatchObject({ projectId: p.id, cli: 'claude' })
    expect(a.sessionId).not.toBe('mac-1')
    expect(a.worktreeId).not.toBeNull()
    const prompt = h.daemon.last().args.at(-1)!
    expect(prompt).toBe(
      'finish it\n\n---\nContext: this continues a claude session from Mac ("Mac work on the checkout page", /Users/me/shop). The conversation so far (user and assistant messages, oldest first, tools left out):\n\n' +
        'User: Make the checkout page faster\n\nAssistant: I cached the cart totals\n\nUser: Now the receipts',
    )
    expect(h.daemon.last().args).not.toContain('--resume')
  })

  it('the handoff keeps the newest messages within its budget', () => {
    const msgs = Array.from({ length: 400 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', text: `message ${i} ${'x'.repeat(1000)}`, at: null }))
    const p = handoffPrompt('go', { cli: 'codex', machine: 'Mac', title: 't', cwd: null }, msgs)
    expect(p.length).toBeLessThan(151_000)
    expect(Buffer.byteLength(p)).toBeLessThanOrEqual(120_000)
    expect(p).toContain('[older messages left out]')
    expect(p).toContain('message 399 ')
    expect(p).not.toContain('message 0 ')
    // one huge message: its end
    const one = handoffPrompt('go', { cli: 'claude', machine: 'Mac', title: 't', cwd: '/x' }, [{ role: 'user', text: `${'é'.repeat(300_000)}END`, at: null }])
    expect(Buffer.byteLength(one)).toBeLessThanOrEqual(120_000)
    expect(one.endsWith('END')).toBe(true)
  })
})

describe('parse', () => {
  it('knows the CLIs’ injected text', () => {
    expect(isInjected('  <system-reminder>x')).toBe(true)
    expect(isInjected('<environment_context>')).toBe(true)
    expect(isInjected('# AGENTS.md instructions for /x')).toBe(true)
    expect(isInjected('please fix <system-reminder> handling')).toBe(false)
    expect(stripInjectedPrefix('<principia-passport company="x">\nnotes\n</principia-passport>\n\nFix the build')).toBe('Fix the build')
    expect(stripInjectedPrefix('<principia-passport company="x">never closed')).toBe('')
    expect(stripInjectedPrefix('Fix <principia-passport> parsing')).toBe('Fix <principia-passport> parsing')
  })

  it('normalizes git remotes', () => {
    expect(normalizeRepo('https://github.com/Me/Shop.git')).toBe('github.com/me/shop')
    expect(normalizeRepo('git@github.com:me/shop.git')).toBe('github.com/me/shop')
    expect(normalizeRepo('ssh://git@github.com/me/shop')).toBe('github.com/me/shop')
    expect(normalizeRepo('https://user:token@gitlab.com/g/sub/r.git/')).toBe('gitlab.com/g/sub/r')
    expect(normalizeRepo('')).toBeNull()
    expect(normalizeRepo('not a url')).toBeNull()
  })

  it('a custom title names a Claude session; a digest keeps the newest text and the first message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prn-parse-'))
    try {
      const f = join(dir, `${CLAUDE_ID}.jsonl`)
      write(f, jsonl([...claudeLines('/w'), { type: 'custom-title', customTitle: 'Login fix' }]))
      const s = (await parseClaudeSession(f))!
      expect(s.title).toBe('Login fix')
      const d = toDigest({ ...s, messages: [s.messages[0]!, ...Array.from({ length: 10 }, (_, i) => ({ role: 'assistant' as const, text: `${i}`.repeat(100), at: null }))] }, null, 350)
      expect(d.messages[0]!.text).toBe('Fix the login bug in the café module')
      expect(d.messages.at(-1)!.text).toBe('9'.repeat(100))
      expect(d.messages.length).toBe(4)
      expect(existsSync(f)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
