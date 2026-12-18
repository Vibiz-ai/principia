import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { newId } from '@principia/protocol'
import { runHook, runNotify } from '../src/hook.ts'
import { startFake, type Fake } from './fake-server.ts'

let fake: Fake
beforeAll(async () => {
  fake = await startFake()
})
afterAll(async () => {
  await fake.close()
})
beforeEach(() => {
  fake.seen.length = 0
  fake.handle = () => ({ body: { ok: true } })
})

const agentId = newId('agent')
const env = () => ({ PRINCIPIA_URL: fake.url, PRINCIPIA_TOKEN: 'agent-tok', PRINCIPIA_AGENT_ID: agentId })

function hookIo(stdin: string, e: Record<string, string> = env(), budgetMs?: number) {
  const out = { stdout: '' }
  return { out, io: { env: e, readStdin: async () => stdin, write: (s: string) => void (out.stdout += s), ...(budgetMs ? { budgetMs } : {}) } }
}

describe('principia hook', () => {
  it('forwards the payload with the agent id and token, prints nothing', async () => {
    const { io, out } = hookIo(JSON.stringify({ session_id: 's1', hook_event_name: 'Stop', extra: 1 }))
    expect(await runHook('Stop', io)).toBe(0)
    expect(out.stdout).toBe('')
    expect(fake.seen).toHaveLength(1)
    const s = fake.seen[0]!
    expect(s.path).toBe('/v1/hook')
    expect(s.headers.authorization).toBe('Bearer agent-tok')
    expect(s.body).toEqual({ agentId, source: 'claude', payload: { session_id: 's1', hook_event_name: 'Stop', extra: 1 } })
  })

  it('fills hook_event_name from argv when the payload lacks it', async () => {
    const { io } = hookIo(JSON.stringify({ session_id: 's1' }))
    await runHook('PreCompact', io)
    expect(fake.seen[0]!.body.payload.hook_event_name).toBe('PreCompact')
  })

  it('fails open: no env, bad JSON, error answers', async () => {
    expect(await runHook('Stop', hookIo('{}', {}).io)).toBe(0)
    expect(await runHook('Stop', hookIo('not json').io)).toBe(0)
    expect(fake.seen).toHaveLength(0)
    fake.handle = () => ({ status: 500, body: { nope: true } })
    const h = hookIo(JSON.stringify({ session_id: 's', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {} }))
    expect(await runHook('PermissionRequest', h.io)).toBe(0)
    expect(h.out.stdout).toBe('')
  })

  it('gives up within its budget when principiad hangs', async () => {
    fake.handle = () => 'hang'
    const { io } = hookIo(JSON.stringify({ session_id: 's', hook_event_name: 'Stop' }), env(), 400)
    const t0 = Date.now()
    expect(await runHook('Stop', io)).toBe(0)
    expect(Date.now() - t0).toBeLessThan(600)
  })

  it('PermissionRequest prints allow/deny as the hook decision, and nothing for ask', async () => {
    const payload = JSON.stringify({ session_id: 's', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } })
    fake.handle = () => ({ body: { ok: true, permission: { behavior: 'allow' } } })
    const a = hookIo(payload)
    await runHook('PermissionRequest', a.io)
    expect(JSON.parse(a.out.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })

    fake.handle = () => ({ body: { ok: true, permission: { behavior: 'deny', message: 'owner said no' } } })
    const d = hookIo(payload)
    await runHook('PermissionRequest', d.io)
    expect(JSON.parse(d.out.stdout).hookSpecificOutput.decision).toEqual({ behavior: 'deny', message: 'owner said no' })

    fake.handle = () => ({ body: { ok: true, permission: { behavior: 'ask' } } })
    const k = hookIo(payload)
    await runHook('PermissionRequest', k.io)
    expect(k.out.stdout).toBe('')
  })

  it('never prints a decision for other events', async () => {
    fake.handle = () => ({ body: { ok: true, permission: { behavior: 'allow' } } })
    const { io, out } = hookIo(JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }))
    await runHook('PreToolUse', io)
    expect(out.stdout).toBe('')
  })
})

describe('principia notify (codex)', () => {
  it('forwards the last argv as a codex payload', async () => {
    const payload = { type: 'agent-turn-complete', 'turn-id': 't1', 'last-assistant-message': 'done' }
    expect(await runNotify([JSON.stringify(payload)], { env: env() })).toBe(0)
    expect(fake.seen[0]!.body).toEqual({ agentId, source: 'codex', payload })
  })

  it('fails open on garbage', async () => {
    expect(await runNotify(['{oops'], { env: env() })).toBe(0)
    expect(await runNotify([], { env: env() })).toBe(0)
  })
})

describe('the real binary', () => {
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url))
  const runBin = (args: string[], stdin: string, e: Record<string, string>) =>
    new Promise<{ code: number | null; ms: number; stdout: string }>((resolve) => {
      const t0 = Date.now()
      const child = spawn(process.execPath, [main, ...args], { env: { PATH: process.env.PATH ?? '', ...e }, stdio: ['pipe', 'pipe', 'ignore'] })
      let stdout = ''
      child.stdout.on('data', (c) => (stdout += c))
      child.on('exit', (code) => resolve({ code, ms: Date.now() - t0, stdout }))
      child.stdin.end(stdin)
    })

  it('exits 0 within 2s even when principiad never answers', async () => {
    fake.handle = () => 'hang'
    const r = await runBin(['hook', 'Stop'], JSON.stringify({ session_id: 's', hook_event_name: 'Stop' }), env())
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.ms).toBeLessThan(2500)
    expect(fake.seen).toHaveLength(1)
  })

  it('exits 0 at once with no server configured', async () => {
    const r = await runBin(['hook', 'SessionStart'], '{}', {})
    expect(r.code).toBe(0)
    expect(r.ms).toBeLessThan(2000)
  })
})
