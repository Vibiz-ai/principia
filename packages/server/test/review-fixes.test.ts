/**
 * Regression tests for the v2 review findings: each one failed before its fix.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId } from '@principia/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { pasteSafe } from '../src/agents.ts'
import { detectAccountProblem } from '../src/account.ts'
import { Redactor } from '../src/redact.ts'
import { lastSlot } from '../src/routines.ts'
import { parseCron } from '../src/cron.ts'
import { agentCaller, FakeClock, flush, gitRepo, type Harness, harness, hook, pairPhone, project, transcriptFile } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

const state = (h: Harness, id: string) => h.srv.services.agents.get(id)
async function launch(h: Harness, over: Record<string, unknown> = {}) {
  const p = (over.project as any) ?? (await project(h))
  delete over.project
  return h.ok('agent.launch', { projectId: p.id, prompt: 'fix the bug', worktree: 'main', ...over })
}
const runsOf = (h: Harness, routineId: string) => h.srv.services.routines.listRuns({ routineId, limit: 500 }).items.reverse()

describe('terminal input and argv', () => {
  it('pasteSafe drops control bytes that could end the bracketed paste or drive the terminal', () => {
    expect(pasteSafe('a\u001b[201~\u001b[2Jb\r\nc\td\u0007\u009be')).toBe('a[201~[2Jb\nc\tde')
  })

  it('a message cannot break out of the bracketed paste', async () => {
    h = await harness()
    const a = await launch(h)
    await hook(h, a.id, { hook_event_name: 'Stop' })
    await h.ok('agent.send', { agentId: a.id, text: 'hi\u001b[201~\rrm -rf ~\r' })
    const w = h.daemon.procs.get(`${a.id}-g1`)!.written[0]!
    expect(w.startsWith('\u001b[200~')).toBe(true)
    expect(w.endsWith('\u001b[201~')).toBe(true)
    expect(w.slice(6, -6)).not.toMatch(/[\u001b\r]/)
  })

  it('a prompt that starts with a dash is not read as a CLI flag', async () => {
    h = await harness()
    await launch(h, { prompt: '--dangerously-skip-permissions' })
    const args = h.daemon.last().args
    expect(args.at(-2)).toBe('--')
    expect(args.at(-1)).toBe('--dangerously-skip-permissions')
  })
})

describe('hooks and account problems', () => {
  it('a transcript_path outside the Claude projects folder is ignored', async () => {
    h = await harness()
    const a = await launch(h)
    const outside = join(h.dir, `${a.sessionId}.jsonl`)
    writeFileSync(outside, JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'Claude AI usage limit reached|1800000000' }] } }) + '\n')
    await hook(h, a.id, { hook_event_name: 'Stop', transcript_path: outside })
    await flush()
    expect((await h.ok('queue.status', {})).paused).toBe(false)
    // the same file where Claude Code keeps it is read
    const inside = transcriptFile(h, a.id)
    writeFileSync(inside, JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'Claude AI usage limit reached|1800000000' }] } }) + '\n')
    await hook(h, a.id, { hook_event_name: 'Stop', transcript_path: inside })
    await flush()
    expect((await h.ok('queue.status', {})).paused).toBe(true)
  })

  it('agent prose about logins or rate limits does not pause the queue', async () => {
    expect(detectAccountProblem('users who are not logged in are redirected; retry on rate_limit_error', { strict: true })).toBeNull()
    h = await harness()
    const a = await launch(h)
    h.daemon.output(`${a.id}-g1`, 'Done: users who are not logged in are redirected; we retry on rate_limit_error.\n')
    h.daemon.exit(`${a.id}-g1`, { code: 1 })
    await flush()
    expect((await h.ok('queue.status', {})).paused).toBe(false)
    // a clean exit is never an account problem
    const b = await launch(h, { project: await project(h, 'B') })
    h.daemon.output(`${b.id}-g1`, 'Please run /login\n')
    h.daemon.exit(`${b.id}-g1`, { code: 0 })
    await flush()
    expect((await h.ok('queue.status', {})).paused).toBe(false)
  })

  it('a manual resume resolves the usage-limit inbox item and restarts the parked agent', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T08:00:00.000Z') })
    const a = await launch(h)
    const t = transcriptFile(h, a.id)
    const reset = Math.floor(Date.parse('2026-12-18T11:00:00.000Z') / 1000)
    writeFileSync(t, JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text: `Claude AI usage limit reached|${reset}` }] } }) + '\n')
    await hook(h, a.id, { hook_event_name: 'Stop', transcript_path: t })
    await flush()
    expect((await h.ok('inbox.list', {})).items.filter((i: any) => i.kind === 'usage_limit')).toHaveLength(1)
    await h.ok('queue.resume', {})
    await flush()
    expect((await h.ok('inbox.list', {})).items.filter((i: any) => i.kind === 'usage_limit')).toHaveLength(0)
    expect(h.daemon.last().procId).toBe(`${a.id}-g2`)
    expect(state(h, a.id).state).toBe('busy')
  })
})

describe('limits', () => {
  it('idle time does not count against wall time', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T08:00:00.000Z') })
    const a = await launch(h, { limits: { wallTimeMin: 30, stuckAfterMin: 600 } })
    h.clock.advance(10 * 60_000)
    await hook(h, a.id, { hook_event_name: 'Stop' }) // idle after 10 minutes of work
    for (let i = 0; i < 12; i++) {
      h.clock.advance(10 * 60_000)
      await h.srv.tick(h.clock.now())
    }
    expect(state(h, a.id).state).toBe('idle')
  })

  it('a worker cannot get looser limits than the agent that launched it', async () => {
    h = await harness()
    const p = await h.ok('project.add', { name: 'Repo', path: gitRepo(h.dir) })
    const parent = await launch(h, { project: p, worktree: 'new', limits: { wallTimeMin: 30, dailyBudgetUsd: 2 } })
    const child = await h.ok('agent.launch', { projectId: p.id, prompt: 'sub', worktree: 'new', limits: { wallTimeMin: 600, dailyBudgetUsd: 50 } }, { caller: agentCaller(h, parent.id) })
    expect(child.parentId).toBe(parent.id)
    expect(child.limits).toMatchObject({ wallTimeMin: 30, dailyBudgetUsd: 2 })
  })

  it('cost uses the built-in prices with cache reads at a tenth and cache writes at 1.25x', async () => {
    h = await harness()
    const a = await launch(h)
    const t = transcriptFile(h, a.id)
    const usage = { input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, output_tokens: 0 }
    writeFileSync(t, JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'a long enough normal reply' }], usage } }) + '\n')
    await hook(h, a.id, { hook_event_name: 'Stop', transcript_path: t })
    await flush()
    // 3 (input) + 0.3 (cache read) + 3.75 (cache write)
    expect(state(h, a.id).costUsdToday).toBeCloseTo(7.05, 5)
  })
})

describe('secrets', () => {
  it('terminal masking keeps byte lengths and covers secrets cut across chunks', () => {
    const r = new Redactor()
    r.setSecrets(['hunter2secret'])
    expect(r.mask('pw=hunter2secret!')).toBe('pw=*************!')
    expect(r.mask('pw=hunter2')).toBe('pw=*******')
    expect(r.mask('secret done')).toBe('****** done')
    expect(r.mask('nothing here')).toBe('nothing here')
  })

  it('an agent cannot send a project secret to a peer, even with approval', async () => {
    h = await harness()
    const p = await project(h)
    const secret = 'tok_live_abcdef123456'
    await h.ok('project.env.set', { projectId: p.id, key: 'API_TOKEN', value: secret })
    const a = await launch(h, { project: p })
    const r = await h.call('peer.send', { contactId: newId('contact'), toAgent: 'x', text: `here: ${secret}` }, { caller: agentCaller(h, a.id) })
    expect(r.status).toBe('error')
    expect((r as any).error.code).toBe('forbidden')
    expect((await h.ok('approval.list', {})).items).toHaveLength(0)
  })
})

describe('routines', () => {
  it('an every-minute routine down for 30 days catches up quickly with one skipped record', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const p = await project(h)
    const r = await h.ok('routine.create', { projectId: p.id, name: 'm', prompt: 'x', trigger: { kind: 'cron', cron: '* * * * *', tz: 'UTC' }, worktree: false, missedPolicy: 'skip' })
    h.clock.set('2027-01-17T07:00:30.000Z')
    const t0 = Date.now()
    await h.srv.tick(h.clock.now())
    expect(Date.now() - t0).toBeLessThan(3000)
    const runs = runsOf(h, r.id)
    expect(runs.filter((x) => x.status === 'skipped')).toHaveLength(1)
    expect(runs.filter((x) => x.status === 'running')).toHaveLength(1)
  })

  it('lastSlot finds the latest slot by search, not by walking every minute', () => {
    const spec = parseCron('*/5 * * * *')
    expect(lastSlot(spec, 'UTC', Date.parse('2026-01-01T00:00:00Z'), Date.parse('2026-03-01T00:07:00Z'))).toBe(Date.parse('2026-03-01T00:05:00Z'))
    expect(lastSlot(spec, 'UTC', Date.parse('2026-01-01T00:01:00Z'), Date.parse('2026-01-01T00:04:00Z'))).toBeNull()
  })

  it('disabling a routine cancels its queued runs', async () => {
    h = await harness({ clock: new FakeClock('2026-12-18T07:00:00.000Z') })
    const p = await project(h)
    const r = await h.ok('routine.create', { projectId: p.id, name: 'd', prompt: 'x', trigger: { kind: 'cron', cron: '0 8 * * *', tz: 'UTC' }, worktree: false })
    await h.ok('queue.pause', {})
    h.clock.set('2026-12-18T08:00:05.000Z')
    await h.srv.tick(h.clock.now())
    expect(runsOf(h, r.id).map((x) => x.status)).toEqual(['queued'])
    await h.ok('routine.disable', { routineId: r.id })
    await h.ok('queue.resume', {})
    expect(runsOf(h, r.id).map((x) => x.status)).toEqual(['canceled'])
    expect(h.daemon.spawns).toHaveLength(0)
  })
})

describe('restarts', () => {
  it('daemon procs no agent owns are stopped on startup', async () => {
    h = await harness()
    const a = await launch(h)
    // a proc spawned for an agent row that no longer exists (e.g. the server died between spawn and commit)
    await h.daemon.request('spawn', { ...h.daemon.last(), procId: 'ag_gone-g1', meta: { agentId: 'ag_gone' } } as any)
    await h.restart()
    await flush()
    expect(h.daemon.procs.get('ag_gone-g1')!.signals.length).toBeGreaterThan(0)
    expect(h.daemon.procs.get(`${a.id}-g1`)!.signals).toEqual([])
  })
})


describe('stream', () => {
  function virtual(h: Harness, caller: any) {
    const got: any[] = []
    const v = h.srv.stream.attachVirtual(caller, (t) => got.push(JSON.parse(t)))
    v.receive(JSON.stringify({ t: 'hello', protocol: '2.0' }))
    return { v, got }
  }

  it('output that arrives while a terminal attach replays is neither lost nor sent twice', async () => {
    h = await harness()
    const a = await launch(h)
    const procId = `${a.id}-g1`
    h.daemon.output(procId, 'one ')
    const real = h.daemon.request.bind(h.daemon)
    let injected = false
    ;(h.daemon as any).request = async (m: string, p: any) => {
      const r = await real(m as any, p)
      if (m === 'read' && !injected) {
        injected = true
        h.daemon.output(procId, 'two ') // lands during the replay
      }
      return r
    }
    const { v, got } = virtual(h, { kind: 'owner', deviceId: null })
    v.receive(JSON.stringify({ t: 'term.attach', agentId: a.id, from: 0 }))
    await flush()
    h.daemon.output(procId, 'three')
    await flush()
    const data = got.filter((m) => m.t === 'term.data')
    expect(data.map((m) => m.data).join('')).toBe('one two three')
    for (let i = 1; i < data.length; i++) expect(data[i].start).toBe(data[i - 1].start + data[i - 1].data.length)
    v.close()
  })

  it('terminal bytes reach a non-owner viewer with secrets masked to the same length', async () => {
    h = await harness()
    const p = await project(h)
    const secret = 'pg_pass_9f8e7d6c5b'
    await h.ok('project.env.set', { projectId: p.id, key: 'DB_PASSWORD', value: secret })
    const a = await launch(h, { project: p })
    h.daemon.output(`${a.id}-g1`, `env: DB_PASSWORD=${secret}\n`)
    const { v, got } = virtual(h, agentCaller(h, a.id))
    v.receive(JSON.stringify({ t: 'term.attach', agentId: a.id, from: 0 }))
    await flush()
    const data = got.filter((m) => m.t === 'term.data').map((m) => m.data).join('')
    expect(data).toBe(`env: DB_PASSWORD=${'*'.repeat(secret.length)}\n`)
    v.close()
  })

  it('revoking a device closes its open stream at once', async () => {
    h = await harness()
    const { port } = await h.srv.listen()
    const phone = await pairPhone(h)
    const { WebSocket } = await import('ws')
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/stream`, { headers: { authorization: `Bearer ${phone.token}` } })
    await new Promise((r) => ws.once('open', r))
    const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)))
    await h.ok('device.revoke', { deviceId: phone.deviceId })
    expect(await closed).toBe(4001)
  })
})
