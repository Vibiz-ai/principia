/**
 * CLI-FIRST.md §13.6: the window's command door (`cmd:run`, src/main/handlers/cmd.ts) and the audit rule for the
 * window (dispatch.ts safeAudit: founder/ui reads that end ok are not recorded, on either door; its writes are).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Caller, CallResult } from '../../../shared/commands/types'
import { FOUNDER_CLI, FOUNDER_UI } from '../../../shared/commands/types'
import { COMMAND_SCHEMA_STRING } from '../../../shared/commands/version'
import { AGENT_A, CO_A, makeFixture, nativeOk, taskInput } from './fixture'

type Door = (req: Record<string, unknown>) => Promise<CallResult>
const doors = new Map<string, Door>()
let layerNow: { call: (...a: unknown[]) => Promise<CallResult> } | null = null

vi.mock('../../ipc', () => ({ handle: (ch: string, fn: Door) => void doors.set(ch, fn) }))
vi.mock('../hooks', () => ({ commandLayer: () => layerNow }))

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })

async function door(): Promise<Door> {
  const { registerCmdHandlers } = await import('../../handlers/cmd')
  registerCmdHandlers()
  return doors.get('cmd:run')!
}

describe('cmd:run (the window\'s door)', () => {
  beforeEach(() => {
    doors.clear()
    layerNow = null
  })

  it('always runs as founder/ui, whatever the request says, with its command split into words', async () => {
    const seen: unknown[][] = []
    layerNow = { call: async (...a) => (seen.push(a), { ok: true, result: 1, meta: {} } as unknown as CallResult) }
    const run = await door()
    await run({ command: 'task  show', args: { id: 't_1' }, caller: AGENT_A, via: { kind: 'token', token: 'x' }, requestId: 'ui_abcdef12', cursor: 'c1', limit: 5 })
    expect(seen).toHaveLength(1)
    const [env, via] = seen[0] as [Record<string, unknown>, unknown]
    expect(via).toEqual({ kind: 'caller', caller: FOUNDER_UI })
    expect(env).toEqual({ v: 1, schema: COMMAND_SCHEMA_STRING, command: ['task', 'show'], args: { id: 't_1' }, requestId: 'ui_abcdef12', cursor: 'c1', limit: 5 })
    // an array command passes as is; no args is {}
    await run({ command: ['business', 'list'] })
    expect(seen[1]![0]).toEqual({ v: 1, schema: COMMAND_SCHEMA_STRING, command: ['business', 'list'], args: {} })
  })

  it('answers unreachable (not a throw) when the command layer is not running', async () => {
    const run = await door()
    const r = await run({ command: 'task show', requestId: 'ui_12345678' })
    expect(r).toEqual({ ok: false, error: { code: 'unreachable', message: expect.any(String) }, meta: { command: 'task show', requestId: 'ui_12345678', caller: 'founder/ui', schema: COMMAND_SCHEMA_STRING } })
  })
})

d('cmd:run through the real layer (founder/ui)', () => {
  beforeEach(() => doors.clear())

  it('a replayed request id returns meta.replayed and runs the write once', async () => {
    const f = makeFixture()
    layerNow = f.layer as never
    let n = 0
    f.handlers.set('tasks:create', () => ({ id: `task_${++n}` }))
    const run = await door()
    const req = { command: 'task create', args: { task: taskInput('Ship it', { companyId: CO_A }) }, requestId: 'ui_replay_0001' }
    const a = await run(req)
    const b = await run(req)
    expect(a).toMatchObject({ ok: true, result: { id: 'task_1' }, meta: { caller: 'founder/ui' } })
    // §12.4: a window write keeps only its status, so its replay says it ran without repeating the answer
    expect(b).toMatchObject({ ok: true, result: null, meta: { replayed: true } })
    expect(n).toBe(1)
  })

  it('founder/ui reads that end ok write no audit row; its writes and its failed reads do', async () => {
    const f = makeFixture()
    layerNow = f.layer as never
    const run = await door()
    expect(await run({ command: 'task show', args: { id: 'task_other' } })).toMatchObject({ ok: true })
    expect(f.audit.list()).toHaveLength(0)
    // a write through call() as founder/ui is recorded, with its caller
    const w = await run({ command: 'business pause', args: { id: CO_A, paused: true }, requestId: 'ui_pause_0001' })
    expect(w.ok).toBe(true)
    const rows = f.audit.list()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ callerId: 'founder/ui', command: 'business pause', outcome: 'ok', requestId: 'ui_pause_0001' })
    // an unknown command is recorded too (it is an error, not an ok read)
    expect(await run({ command: 'nope nothing' })).toMatchObject({ ok: false, error: { code: 'unknown_command' } })
    expect(f.audit.list()).toHaveLength(2)
  })

  it('the same read from the CLI is recorded (only the window\'s own reads are skipped)', async () => {
    const f = makeFixture()
    await f.layer.call({ v: 1, command: ['task', 'show'], args: { id: 'task_other' } }, as(FOUNDER_CLI))
    await f.layer.call({ v: 1, command: ['task', 'show'], args: { id: 'task_other' } }, as(FOUNDER_UI))
    expect(f.audit.list().map((r) => r.callerId)).toEqual(['founder/cli'])
  })
})

d('the per-channel facade (CommandLayer.ui) takes the same steps as call() for the founder', () => {
  it('a window write gets a request id, recorded in Requests and on its audit row; a read gets none', async () => {
    const f = makeFixture()
    expect(await f.layer.ui('company:pause', { id: CO_A, paused: true }, () => 'paused')).toBe('paused')
    const row = f.audit.list()[0]!
    expect(row).toMatchObject({ callerId: 'founder/ui', command: 'business pause', companyId: CO_A, outcome: 'ok' })
    expect(row.requestId).toMatch(/^r_/)
    const req = f.requests.get('founder', row.requestId!)
    expect(req).toMatchObject({ command: 'business pause', status: 'done' })
    // §12.4: only the status is kept; the answer went to the window (statusOnly)
    expect(req!.outcome).toMatchObject({ ok: true, result: null, meta: { caller: 'founder/ui', requestId: row.requestId } })
    // a failed write is recorded as failed with its error code
    await expect(f.layer.ui('company:pause', { id: CO_A, paused: false }, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    const failed = f.audit.list().find((r) => r.outcome === 'error')!
    expect(f.requests.get('founder', failed.requestId!)).toMatchObject({ status: 'failed' })
    // reads: no audit row, no request
    await f.layer.ui('tasks:list', {}, () => [])
    expect(f.audit.list()).toHaveLength(2)
  })
})

d('the board\'s drops run as commands from the window (cmd: task assign / unpark / approve / update / start)', () => {
  it('each runs at once for founder/ui (no card) and reaches its channel with the window\'s request', async () => {
    const f = makeFixture()
    const cases: [string, string, Record<string, unknown>][] = [
      ['task assign', 'tasks:assign', { id: 'task_other', agentId: 'agent_1' }],
      ['task unpark', 'tasks:unpark', { id: 'task_other' }],
      ['task approve', 'tasks:approve', { id: 'task_other' }],
      ['task update', 'tasks:update', { id: 'task_other', patch: { status: 'todo' } }],
      ['task start', 'tasks:start', { id: 'task_other' }]
    ]
    for (const [path, channel, args] of cases) {
      const r = await f.layer.call({ v: 1, command: path.split(' '), args, requestId: `ui_${channel.replace(':', '_')}_1` }, as(FOUNDER_UI))
      expect(r, path).toMatchObject({ ok: true })
      expect('status' in r ? r.status : undefined, path).not.toBe('waiting_for_you')
      expect(f.calls.at(-1), path).toEqual({ channel, req: args })
    }
  })
})
