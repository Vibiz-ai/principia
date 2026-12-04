/**
 * The §11 command tree gaps the completeness check found (CLI-FIRST.md §8.2, §9, §11): `terminal wait`, `terminal
 * close`, `agent show`, the merged `search <q>`, `spend limits set` (founder, with undo), the positional forms
 * `business show <name>` and `keys set <name>`, and `watch` giving a business agent its own business's events.
 */
import { describe, expect, it } from 'vitest'
import type { CallResult, Caller } from '../../../shared/commands/types'
import { FOUNDER_CLI, FOUNDER_UI } from '../../../shared/commands/types'
import { parseArgv } from '../../../shared/commands/argv'
import { refusal } from '../../../shared/commands/access'
import { byPath } from '../../../shared/commands/registry'
import type { Session } from '../../../shared/types'
import { AGENT_A, AGENT_B, CO_A, CO_B, GENERAL, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)
const result = <T>(r: CallResult): T => {
  if (!r.ok || !('result' in r)) throw new Error(`not ok: ${JSON.stringify(r)}`)
  return r.result as T
}
const session = (id: string, companyId: string, status = 'running'): Session => ({ id, title: id, companyId, status }) as unknown as Session

describe('§11 the positional forms', () => {
  it('business show <name> and keys set <name>', () => {
    expect(parseArgv(['business', 'show', 'Acme']).envelope.args).toEqual({ business: 'Acme' })
    expect(parseArgv(['keys', 'set', 'STRIPE_KEY', '--business', 'Acme']).envelope.args).toEqual({ name: 'STRIPE_KEY', companyId: 'Acme' })
    expect(parseArgv(['terminal', 'wait', 's_x', '--for', 'idle']).envelope.args).toEqual({ id: 's_x', for: 'idle' })
    expect(parseArgv(['terminal', 'close', 's_x']).envelope.args).toEqual({ id: 's_x' })
    expect(parseArgv(['agent', 'show', 'Content', 'writer']).envelope.args).toEqual({ agent: 'Content writer' })
    expect(parseArgv(['search', 'refund', 'policy']).envelope.args).toEqual({ query: 'refund policy' })
    // the sub-searches are still themselves
    expect(parseArgv(['search', 'tasks', 'footer']).spec.path).toEqual(['search', 'tasks'])
    expect(parseArgv(['spend', 'limits', 'set', '--spend-usd-per-day', '40']).envelope.args).toEqual({ spendUsdPerDay: 40 })
  })
})

d('§11 business show <name> through the layer', () => {
  it('the positional is the business', async () => {
    const shown: string[] = []
    const f = makeFixture({
      business: {
        passport: (id: string) => (shown.push(id), { id, name: id === CO_A ? 'Acme' : 'Beta', mission: '', audience: '', products: '', goals: '', autopilot: false }),
        links: { list: () => [] },
        vibiz: { read: async () => null, forget: () => undefined },
        projects: async () => [],
        agents: async () => []
      } as never
    })
    expect(code(await f.layer.call({ v: 1, command: ['business', 'show'], args: { business: 'Acme' } }, as(FOUNDER_CLI)))).toBe('ok')
    expect(shown).toContain(CO_A)
    // a business agent naming another business: not found
    expect(code(await f.layer.call({ v: 1, command: ['business', 'show'], args: { business: 'Beta' } }, as(AGENT_A)))).toBe('not_found')
  })
})

d('§11 terminal wait and terminal close', () => {
  it('waits for exit or idle on the caller\'s own terminal; another business\'s is not found', async () => {
    const sessions: Record<string, Session> = { s_agenta: session('s_agenta', CO_A), s_agentb: session('s_agentb', CO_B) }
    let polls = 0
    let agent = 'working'
    const f = makeFixture({
      cli: {
        session: (id) => sessions[id] ?? null,
        rootAgentOf: () => ({ id: 'ag_1', status: agent }),
        sleep: async () => {
          if (++polls === 2) sessions.s_agenta = session('s_agenta', CO_A, 'exited')
        }
      }
    })
    const r = await f.layer.call({ v: 1, command: ['terminal', 'wait'], args: { id: 's_agenta', for: 'exit', timeout: 60 } }, as(AGENT_A))
    expect(result<{ met: boolean; session: string }>(r)).toMatchObject({ met: true, session: 'exited' })
    sessions.s_agenta = session('s_agenta', CO_A)
    agent = 'idle'
    expect(result<{ for: string }>(await f.layer.call({ v: 1, command: ['terminal', 'wait'], args: { id: 's_agenta', for: 'idle' } }, as(AGENT_A))).for).toBe('idle')
    expect(code(await f.layer.call({ v: 1, command: ['terminal', 'wait'], args: { id: 's_agentb' } }, as(AGENT_A)))).toBe('not_found')
    expect(code(await f.layer.call({ v: 1, command: ['terminal', 'wait'], args: { id: 's_agenta', for: 'done' } }, as(AGENT_A)))).toBe('bad_request')
    // times out with exit 7's code
    agent = 'working'
    expect(code(await f.layer.call({ v: 1, command: ['terminal', 'wait'], args: { id: 's_agenta', for: 'idle', timeout: 0 } }, as(AGENT_A)))).toBe('wait_timeout')
  })
  it('terminal close is sessions:kill on the caller\'s own terminal', async () => {
    const f = makeFixture({ handlers: { 'sessions:kill': () => ({ ok: true }) } })
    expect(code(await f.layer.call({ v: 1, command: ['terminal', 'close'], args: { id: 's_agenta' } }, as(AGENT_A)))).toBe('ok')
    expect(f.calls.filter((c) => c.channel === 'sessions:kill')).toEqual([{ channel: 'sessions:kill', req: { id: 's_agenta' } }])
    expect(code(await f.layer.call({ v: 1, command: ['terminal', 'close'], args: { id: 's_agentb' } }, as(AGENT_A)))).toBe('not_found')
  })
})

d('§11 agent show <agent>', () => {
  it('the seat by name or id, with its live chat; another business\'s seat is not found', async () => {
    const seats = [
      { id: 'agt_writer', companyId: CO_A, name: 'Content writer', kind: 'profile', refId: 'prof_1', departmentId: null, archivedAt: null, pausedAt: null, createdAt: '', updatedAt: '', data: {} },
      { id: 'agt_beta', companyId: CO_B, name: 'Beta writer', kind: 'profile', refId: 'prof_1', departmentId: null, archivedAt: null, pausedAt: null, createdAt: '', updatedAt: '', data: {} }
    ]
    const f = makeFixture({
      handlers: {
        'companyAgents:list': (req) => seats.filter((s) => !(req as { companyId?: string }).companyId || s.companyId === (req as { companyId?: string }).companyId),
        'agents:list': () => [{ id: 'ag_live' }],
        'agents:get': () => ({ agent: { id: 'ag_live', status: 'idle' }, descendants: [], events: [], asks: [] })
      }
    })
    f.db.prepare("UPDATE sessions SET company_agent_id = 'agt_writer' WHERE id = 's_agenta'").run()
    const r = result<{ agent: { id: string }; chat: string; live: { agent: { id: string } } }>(await f.layer.call({ v: 1, command: ['agent', 'show'], args: { agent: 'content writer' } }, as(AGENT_A)))
    expect(r.agent.id).toBe('agt_writer')
    expect(r.chat).toBe('s_agenta')
    expect(r.live.agent.id).toBe('ag_live')
    expect(code(await f.layer.call({ v: 1, command: ['agent', 'show'], args: { agent: 'agt_beta' } }, as(AGENT_A)))).toBe('not_found')
    expect(code(await f.layer.call({ v: 1, command: ['agent', 'show'], args: { agent: 'Beta writer' } }, as(AGENT_A)))).toBe('not_found')
    // the founder names the business
    expect(result<{ agent: { id: string } }>(await f.layer.call({ v: 1, command: ['agent', 'show'], args: { agent: 'Beta writer', companyId: 'Beta' } }, as(FOUNDER_CLI))).agent.id).toBe('agt_beta')
    // "writer" is in both: General is asked which
    expect(code(await f.layer.call({ v: 1, command: ['agent', 'show'], args: { agent: 'writer' } }, as(GENERAL)))).toBe('bad_request')
  })
})

d('§11 search <q>: every search the caller may run, merged and paged', () => {
  it('rows say their source; an agent\'s merged search stays in its business; a source that fails is skipped, not fatal', async () => {
    const f = makeFixture({
      handlers: {
        'history:search': () => ({ hits: [{ id: 'h1', title: 'refund chat' }], scanned: 1, truncated: false }),
        'tasks:list': () => [
          { id: 'task_a1', identifier: 'AC-1', title: 'Refund policy', description: '', status: 'todo', companyId: CO_A, updatedAt: '' },
          { id: 'task_b1', identifier: 'BE-1', title: 'Refund flow', description: '', status: 'todo', companyId: CO_B, updatedAt: '' }
        ],
        'forum:search': () => {
          throw new Error('forum is off')
        },
        'slack:search': () => [],
        'memory:search': () => ({ items: [{ id: 'm1', text: 'refunds in 14 days' }] })
      }
    })
    const r = result<{ items: { source: string; id: string }[]; skipped: { source: string }[] }>(await f.layer.call({ v: 1, command: ['search'], args: { query: 'refund' } }, as(AGENT_A)))
    const sources = r.items.map((x) => `${x.source}:${x.id}`)
    expect(sources).toContain('tasks:task_a1')
    expect(sources).not.toContain('tasks:task_b1')
    expect(sources).toContain('memory:m1')
    expect(r.skipped.map((s) => s.source)).toContain('forum')
    // paged like any list
    const p1 = await f.layer.call({ v: 1, command: ['search'], args: { query: 'refund' }, limit: 1 }, as(AGENT_A))
    expect(result<{ items: unknown[] }>(p1).items).toHaveLength(1)
    expect(p1.ok && p1.meta.nextCursor).toBeTruthy()
    // General may not search memory (§4): it is named as skipped
    const g = result<{ skipped: { source: string }[] }>(await f.layer.call({ v: 1, command: ['search'], args: { query: 'refund' } }, as(GENERAL)))
    expect(g.skipped.map((s) => s.source)).toContain('memory')
  })
})

d('§8.2 spend limits set (founder only, with undo)', () => {
  it('sets the defaults or one business\'s, refuses agents and bad values, and undoes', async () => {
    const f = makeFixture()
    expect(refusal(byPath('spend limits set')!, AGENT_A)).toBeTruthy()
    expect(code(await f.layer.call({ v: 1, command: ['spend', 'limits', 'set'], args: { spendUsdPerDay: 40 } }, as(AGENT_A)))).toBe('forbidden')
    expect(code(await f.layer.call({ v: 1, command: ['spend', 'limits', 'set'], args: { depth: 0 } }, as(FOUNDER_UI)))).toBe('bad_request')
    expect(code(await f.layer.call({ v: 1, command: ['spend', 'limits', 'set'], args: {} }, as(FOUNDER_UI)))).toBe('bad_request')
    const r = await f.layer.call({ v: 1, command: ['spend', 'limits', 'set'], args: { spendUsdPerDay: 40, companyId: 'Acme' } }, as(FOUNDER_UI))
    expect(result<{ limits: { spendUsdPerDay: number } }>(r).limits.spendUsdPerDay).toBe(40)
    expect(f.limits.values(CO_A).spendUsdPerDay).toBe(40)
    expect(f.limits.values(CO_B).spendUsdPerDay).toBe(20)
    await f.layer.call({ v: 1, command: ['spend', 'limits', 'set'], args: { concurrency: 6 } }, as(FOUNDER_UI))
    expect(f.limits.values(CO_B).concurrency).toBe(6)
    // the agent's own view shows it
    expect(result<{ limits: { spendUsdPerDay: number } }>(await f.layer.call({ v: 1, command: ['spend', 'limits', 'show'] }, as(AGENT_A))).limits.spendUsdPerDay).toBe(40)
    // undo puts Acme back on the default
    const undone = await f.layer.call({ v: 1, command: ['activity', 'undo'], args: { id: r.meta.auditId! } }, as(FOUNDER_UI))
    expect(code(undone)).toBe('ok')
    expect(f.limits.values(CO_A).spendUsdPerDay).toBe(20)
    expect(f.limits.values(CO_A).concurrency).toBe(6)
    // reset drops a business's own
    await f.layer.call({ v: 1, command: ['spend', 'limits', 'set'], args: { depth: 2, companyId: CO_B } }, as(FOUNDER_UI))
    expect(f.limits.values(CO_B).depth).toBe(2)
    await f.layer.call({ v: 1, command: ['spend', 'limits', 'set'], args: { reset: true, companyId: CO_B } }, as(FOUNDER_UI))
    expect(f.limits.values(CO_B).depth).toBe(3)
  })
})

d('§9 watch: a business agent hears its own business\'s events', () => {
  it('a task created in Acme (from the window, the CLI or another agent) reaches Acme\'s agent, never Beta\'s', async () => {
    const listeners: ((e: string, p: unknown) => void)[] = []
    const f = makeFixture({
      handlers: { 'tasks:create': () => ({ id: 'task_new' }) },
      cli: {
        onEvent: (fn) => {
          listeners.push(fn)
          return () => listeners.splice(listeners.indexOf(fn), 1)
        }
      }
    })
    const open = async (caller: Caller) => {
      const lines: { event: string; companyId: string; payload: Record<string, unknown> }[] = []
      const closes: (() => void)[] = []
      const r = await f.layer.call({ v: 1, command: ['watch'] }, { kind: 'caller', caller, stream: { write: (l) => void lines.push(l as never), onClose: (fn) => void closes.push(fn) } })
      expect(code(r)).toBe('ok')
      return { lines, close: () => closes.splice(0).forEach((fn) => fn()) }
    }
    const a = await open(AGENT_A)
    const b = await open(AGENT_B)
    // the window's own event names no business: it alone would reach nobody
    for (const fn of listeners) fn('data:changed', { domain: 'tasks' })
    expect(a.lines).toEqual([])
    expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'Fix the footer', companyId: CO_A } }, as(FOUNDER_UI)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'From an agent' } }, as(AGENT_A)))).toBe('ok')
    expect(a.lines.filter((l) => l.event === 'command:done').map((l) => [l.companyId, l.payload.command, l.payload.by])).toEqual([
      [CO_A, 'task create', 'founder'],
      [CO_A, 'task create', 'agent']
    ])
    expect(a.lines.every((l) => !JSON.stringify(l).includes('Fix the footer'))).toBe(true)
    expect(b.lines).toEqual([])
    // reads are not events
    await f.layer.call({ v: 1, command: ['task', 'list'] }, as(AGENT_A))
    expect(a.lines).toHaveLength(2)
    // a closed stream hears nothing more
    a.close()
    await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'later' } }, as(AGENT_A))
    expect(a.lines).toHaveLength(2)
    b.close()
  })
})
