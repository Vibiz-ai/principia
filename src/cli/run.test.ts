/** CLI-FIRST.md §13.2: the principia CLI: argv, token from the env (never argv), output, exit codes, versions. */
import { describe, expect, it } from 'vitest'
import type { CallEnvelope, CallResult } from '../shared/commands/types'
import { EXIT } from '../shared/commands/types'
import { COMMAND_SCHEMA, COMMAND_SCHEMA_STRING } from '../shared/commands/version'
import { humanResult, run, timeoutFor, type CliIo } from './run'
import { byPath } from '../shared/commands/registry'

const meta = { command: 'x', requestId: null, caller: 'agent:co_a/s_1', schema: COMMAND_SCHEMA_STRING }

function io(reply: CallResult | ((env: CallEnvelope) => CallResult | Promise<CallResult>) | Error, env: Record<string, string> = { PRINCIPIA_SOCKET: '/tmp/p.sock', PRINCIPIA_TOKEN: 'pct_abc', HIVE_SPAWN_ID: 's_1', PRINCIPIA_SCHEMA: COMMAND_SCHEMA_STRING }) {
  const out: string[] = []
  const err: string[] = []
  const sent: { socket: string; env: CallEnvelope; ms: number }[] = []
  const x: CliIo & { out: (s: string) => void } = {
    env,
    out: (s) => void out.push(s),
    err: (s) => void err.push(s),
    call: async (socket, e, ms) => {
      sent.push({ socket, env: e, ms })
      if (reply instanceof Error) throw reply
      return typeof reply === 'function' ? reply(e) : reply
    },
    stream: async (socket, e, onReply, onLine) => {
      sent.push({ socket, env: e, ms: 0 })
      onReply(reply as CallResult)
      onLine({ at: 't', event: 'ask:updated', companyId: 'co_a', payload: { id: 'ask_1' } })
    },
    founderToken: () => 'pct_founder'
  }
  return { io: x, out, err, sent }
}

describe('principia CLI', () => {
  it('sends one envelope with the session token from the env, prints the result, exit 0', async () => {
    const t = io({ ok: true, result: [{ id: 'task_1', title: 'Fix', status: 'todo' }], meta })
    expect(await run(['task', 'list', '--limit', '5'], t.io)).toBe(EXIT.ok)
    expect(t.sent[0]).toMatchObject({ socket: '/tmp/p.sock', env: { command: ['task', 'list'], token: 'pct_abc', limit: 5, schema: COMMAND_SCHEMA_STRING } })
    expect(t.out.join('\n')).toBe('task_1  Fix  [todo]')
  })

  it('a write gets a request id before it leaves, so a lost answer can be retried safely', async () => {
    const t = io(new Error('connect ENOENT'))
    expect(await run(['task', 'comment', '--id', 'task_1', '--text', 'hi'], t.io)).toBe(EXIT.unreachable)
    const id = t.sent[0]!.env.requestId!
    expect(id).toMatch(/^r_/)
    expect(t.err.join('\n')).toContain(`--retry-request ${id}`)
    const again = io({ ok: true, result: null, meta: { ...meta, replayed: true } })
    await run(['task', 'comment', '--id', 'task_1', '--text', 'hi', '--retry-request', id], again.io)
    expect(again.sent[0]!.env.requestId).toBe(id)
  })

  it('--json prints the whole envelope', async () => {
    const r: CallResult = { ok: true, result: { a: 1 }, meta }
    const t = io(r)
    await run(['status', '--json'], t.io)
    expect(JSON.parse(t.out.join('\n'))).toEqual(r)
  })

  it('exit codes: waiting 3, forbidden 5, version 4, wait timeout 7, denied 8, usage 2, not reachable 6', async () => {
    const cases: [CallResult, number][] = [
      [{ ok: true, status: 'waiting_for_you', approval: { id: 'ap_1', kind: 'delete', summary: 'An agent wants to remove x', expiresAt: 'later', askId: null }, meta }, EXIT.waiting],
      [{ ok: false, error: { code: 'forbidden', message: 'no' }, meta }, EXIT.forbidden],
      [{ ok: false, error: { code: 'version_mismatch', message: 'v2' }, meta }, EXIT.version],
      [{ ok: false, error: { code: 'wait_timeout', message: 'still' }, meta }, EXIT.timeout],
      [{ ok: false, error: { code: 'approval_denied', message: 'no' }, meta }, EXIT.denied]
    ]
    for (const [r, code] of cases) expect(await run(['status'], io(r).io)).toBe(code)
    const w = io(cases[0]![0])
    await run(['status'], w.io)
    expect(w.out.join('\n')).toMatch(/Waiting for the founder: An agent wants to remove x[\s\S]*principia wait --for approval --approval ap_1/)
    expect(await run(['nope', 'nothing'], io(cases[1]![0]).io)).toBe(EXIT.usage)
    expect(await run(['task', 'list'], io(cases[1]![0], {}).io)).toBe(EXIT.unreachable)
  })

  it('refuses a session of another major schema (exit 4) and warns on a minor one', async () => {
    const major = io({ ok: true, result: null, meta }, { PRINCIPIA_SOCKET: '/s', PRINCIPIA_SCHEMA: `${COMMAND_SCHEMA.major + 1}.0` })
    expect(await run(['status'], major.io)).toBe(EXIT.version)
    expect(major.sent).toEqual([])
    const minor = io({ ok: true, result: null, meta }, { PRINCIPIA_SOCKET: '/s', PRINCIPIA_SCHEMA: `${COMMAND_SCHEMA.major}.${COMMAND_SCHEMA.minor + 7}` })
    expect(await run(['status'], minor.io)).toBe(EXIT.ok)
    expect(minor.err.join('\n')).toMatch(/warning/)
    // the app's own warning (meta.warning) goes to stderr too
    const w = io({ ok: true, result: null, meta: { ...meta, warning: 'Client schema 1.0, Principia 1.1' } })
    await run(['status'], w.io)
    expect(w.err.join('\n')).toMatch(/Client schema/)
  })

  it('the founder\'s paired token is used only outside every Principia session', async () => {
    const outside = io({ ok: true, result: null, meta }, { PRINCIPIA_SOCKET: '/s' })
    await run(['status'], outside.io)
    expect(outside.sent[0]!.env.token).toBe('pct_founder')
    const inside = io({ ok: true, result: null, meta }, { PRINCIPIA_SOCKET: '/s', HIVE_SPAWN_ID: 's_9' })
    await run(['status'], inside.io)
    expect(inside.sent[0]!.env.token).toBeUndefined()
  })

  it('help: top level, a noun, and one command from agent-context', async () => {
    const top = io({ ok: true, result: null, meta })
    expect(await run(['--help'], top.io)).toBe(EXIT.ok)
    expect(top.out.join('\n')).toMatch(/principia agent-context --json/)
    const noun = io({ ok: true, result: null, meta })
    expect(await run(['worktree', '--help'], noun.io)).toBe(EXIT.ok)
    expect(noun.out.join('\n')).toMatch(/worktree create/)
    const one = io({ ok: true, result: { commands: [{ usage: 'principia wait --for <for>', summary: 'Wait', flags: [{ flag: '--for', type: 'string', required: true, description: 'What' }], examples: [], risk: 'read', approval: null }] }, meta })
    expect(await run(['wait', '--help'], one.io)).toBe(EXIT.ok)
    expect(one.out.join('\n')).toMatch(/Usage: principia wait --for <for>[\s\S]*--for\s+string, required/)
    expect(one.sent[0]!.env).toMatchObject({ command: ['agent-context'], args: { command: 'wait' } })
  })

  it('watch streams one line per event', async () => {
    const t = io({ ok: true, result: { watching: true }, meta })
    expect(await run(['watch', '--json'], t.io)).toBe(EXIT.ok)
    expect(t.out.map((l) => JSON.parse(l))).toEqual([{ ok: true, result: { watching: true }, meta }, { at: 't', event: 'ask:updated', companyId: 'co_a', payload: { id: 'ask_1' } }])
  })

  it('waits as long as the command does', () => {
    expect(timeoutFor(byPath('wait')!, { v: 1, command: ['wait'], args: { timeout: 120 } })).toBe(150_000)
    expect(timeoutFor(byPath('task list')!, { v: 1, command: ['task', 'list'] })).toBe(60_000)
  })

  it('prints terminal lines and skill text as they are', () => {
    expect(humanResult({ id: 's_1', lines: ['a', 'b'], nextCursor: null })).toBe('a\nb')
    expect(humanResult({ name: 'principia', version: '1.1', text: '# skill' })).toBe('# skill')
    expect(humanResult([])).toBe('(none)')
  })
})
