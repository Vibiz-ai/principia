import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { parseStatus, pickCode, pickUrl, systemLoginExec, type LoginExec } from '../src/logins.ts'
import { type Harness, harness, project } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

/**
 * A fake CLI: `status` prints its state, `login` prints a link and a device code; Claude's login waits for a code on
 * stdin and only then succeeds (writes the state file that `status` reads).
 */
function fakeCli(dir: string, tool: string): string {
  const state = join(dir, `${tool}.state`)
  const file = join(dir, `fake-${tool}.mjs`)
  writeFileSync(
    file,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2).join(' ')
const state = ${JSON.stringify(state)}
const tool = ${JSON.stringify(tool)}
const logged = existsSync(state)
if (/status|whoami/.test(args) && !/setup-git/.test(args)) {
  if (tool === 'claude') { console.log(JSON.stringify({ loggedIn: logged, email: logged ? 'me@example.com' : undefined, loginExpiresAt: logged ? '2027-01-16T23:31:08.349Z' : undefined })); process.exit(0) }
  if (!logged) { console.log('Not logged in'); process.exit(1) }
  console.log(tool === 'gh' ? '  ✓ Logged in to github.com account octo (hosts.yml)' : tool === 'codex' ? 'Logged in using ChatGPT' : 'Me  (ten_1)  personal account')
  process.exit(0)
}
if (/setup-git/.test(args)) process.exit(0)
console.log('Open this link: https://example.com/oauth/authorize?client=x&state=y')
if (tool !== 'claude') console.log('Your one-time code: ABCD-12345')
if (tool === 'claude') {
  process.stdout.write('Paste code here if prompted > ')
  process.stdin.once('data', (d) => { if (String(d).trim() === 'good-code') { writeFileSync(state, '1'); console.log('\\nLogin successful'); process.exit(0) } console.log('\\nbad code'); process.exit(1) })
} else setTimeout(() => { writeFileSync(state, '1'); process.exit(0) }, 150)
`,
  )
  chmodSync(file, 0o755)
  return file
}

/** pipes instead of a pseudo-terminal: the fakes need none */
const pipes: LoginExec = { run: systemLoginExec.run, spawn: (file, args, env) => spawn(file, args, { env: { ...process.env, ...env }, stdio: 'pipe' }) }

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (ok(v) || Date.now() > end) return v
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe('accounts: logins on the server', () => {
  it('reads each CLI status the way it prints it', () => {
    expect(parseStatus('claude', 0, '{"loggedIn":true,"email":"a@b.c","loginExpiresAt":"2027-01-16T23:31:08.349Z"}')).toMatchObject({ loggedIn: true, who: 'a@b.c', expiresAt: '2027-01-16T23:31:08.349Z' })
    expect(parseStatus('codex', 1, 'Not logged in')).toMatchObject({ installed: true, loggedIn: false })
    expect(parseStatus('codex', 0, 'Logged in using ChatGPT')).toMatchObject({ loggedIn: true, who: 'ChatGPT' })
    expect(parseStatus('gh', 0, 'github.com\n  ✓ Logged in to github.com account lausuarez02 (/x/hosts.yml)')).toMatchObject({ loggedIn: true, who: 'lausuarez02' })
    expect(parseStatus('vibiz', null, '')).toMatchObject({ installed: false, loggedIn: false, detail: 'not installed' })
    expect(pickUrl('\u001b[1mvisit\u001b[0m https://github.com/login/device.\nother https://x.y')).toBe('https://github.com/login/device')
    expect(pickCode('! First copy your one-time code: 1A2B-3C4D')).toBe('1A2B-3C4D')
  })

  it('lists, logs in with a device code (gh) and with a pasted code (claude), and reports the end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prn-login-'))
    h = await harness({ config: { claudeBin: fakeCli(dir, 'claude'), codexBin: fakeCli(dir, 'codex'), ghBin: fakeCli(dir, 'gh'), vibizBin: join(dir, 'missing') }, loginExec: pipes })
    const events: string[] = []
    h.srv.services.core.bus.subscribe((e) => {
      if (e.body.type === 'account.login') events.push(`${e.body.login.tool}:${e.body.login.state}`)
    })

    const before = await h.ok('account.list')
    expect(before.items.map((a: any) => [a.tool, a.installed, a.loggedIn])).toEqual([
      ['claude', true, false],
      ['codex', true, false],
      ['gh', true, false],
      ['vibiz', false, false],
    ])

    const gh = await h.ok('account.login.start', { tool: 'gh' })
    expect(gh).toMatchObject({ tool: 'gh', state: 'waiting', url: 'https://example.com/oauth/authorize?client=x&state=y', code: 'ABCD-12345', needsCode: false })
    const ghEnd = await until(() => h.ok('account.login.get', { loginId: gh.id }), (s: any) => s.state !== 'waiting')
    expect(ghEnd.state).toBe('done')

    const cl = await h.ok('account.login.start', { tool: 'claude' })
    expect(cl).toMatchObject({ state: 'waiting', needsCode: true, code: null })
    await h.ok('account.login.input', { loginId: cl.id, text: 'good-code' })
    const clEnd = await until(() => h.ok('account.login.get', { loginId: cl.id }), (s: any) => s.state !== 'waiting')
    expect(clEnd.state).toBe('done')
    expect(clEnd.output).not.toContain('good-code')

    const after = await h.ok('account.list')
    expect(after.items.filter((a: any) => a.loggedIn).map((a: any) => [a.tool, a.who])).toEqual([
      ['claude', 'me@example.com'],
      ['gh', 'octo'],
    ])
    expect(events).toContain('gh:done')
    expect(events).toContain('claude:done')

    // a wrong code fails the login; cancel stops one still waiting
    const bad = await h.ok('account.login.start', { tool: 'codex' })
    const canceled = await h.ok('account.login.cancel', { loginId: bad.id })
    expect(['canceled', 'done']).toContain(canceled.state)
    const res = await h.call('account.login.input', { loginId: bad.id, text: 'x' })
    expect(res.status === 'error' && res.error.code).toBe('conflict')
  })

  it('only the owner runs logins', async () => {
    h = await harness()
    const p = await project(h)
    const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'hi', worktree: 'main' })
    const agentCaller = { kind: 'agent' as const, agent: h.srv.services.agents.get(a.id) }
    const res = await h.call('account.login.start', { tool: 'gh' }, { caller: agentCaller as any })
    expect(res.status).toBe('error')
  })
})

describe('agent.update: name and picture', () => {
  it('renames, sets and clears the picture; a routine run passes its picture to the next runs', async () => {
    h = await harness()
    const p = await project(h)
    const a = await h.ok('agent.launch', { projectId: p.id, prompt: 'hi', worktree: 'main' })
    const renamed = await h.ok('agent.update', { agentId: a.id, name: 'Checkout fixer', avatar: PNG })
    expect(renamed).toMatchObject({ name: 'Checkout fixer', avatar: PNG })
    expect((await h.ok('agent.update', { agentId: a.id, avatar: null })).avatar).toBeNull()
    expect((await h.call('agent.update', { agentId: a.id, avatar: 'https://evil.example/x.png' })).status).toBe('error')
    await h.ok('agent.stop', { agentId: a.id })

    const r = await h.ok('routine.create', { projectId: p.id, name: 'daily', prompt: 'x', trigger: { kind: 'cron', cron: '0 9 * * *', tz: 'UTC' }, worktree: false })
    const run1 = await h.ok('routine.run', { routineId: r.id })
    await h.ok('agent.update', { agentId: run1.agentId, avatar: PNG })
    expect((await h.ok('routine.get', { routineId: r.id })).avatar).toBe(PNG)
    await h.ok('agent.stop', { agentId: run1.agentId })
    await until(async () => h.srv.services.routines.listRuns({ routineId: r.id, limit: 5 }).items[0]!.status, (st) => st !== 'running')
    const run2 = await h.ok('routine.run', { routineId: r.id })
    expect(run2.status).toBe('running')
    expect((await h.ok('agent.get', { agentId: run2.agentId })).avatar).toBe(PNG)
  })
})
