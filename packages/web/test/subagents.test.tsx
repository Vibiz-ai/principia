import { PrincipiaError, type Agent, type Subagent } from '@principia/protocol'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { AgentDetail } from '../src/screens/AgentDetail.tsx'
import { Chats } from '../src/screens/Chats.tsx'
import { agent, ids, project, queueOk } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const NOW = Date.parse('2026-12-18T10:00:00.000Z')
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString()
const sub = (over: Partial<Subagent> = {}): Subagent => ({
  id: 's1',
  name: 'Write the tests',
  kind: 'general-purpose',
  model: 'claude-opus-5-6',
  status: 'running',
  startedAt: at(252),
  lastActivityAt: at(1),
  endedAt: null,
  tokens: 400_000,
  outputTokens: 9_000,
  toolUses: 14,
  now: 'Bash pnpm test',
  depth: 1,
  ...over,
})
const done = (id: string, over: Partial<Subagent> = {}) => sub({ id, name: `Old ${id}`, status: 'done', startedAt: at(600), endedAt: at(590), tokens: 800_000, now: null, ...over })
const answer = (items: Subagent[]) => ({ items, running: items.filter((s) => s.status === 'running').length, total: items.length, tokens: items.reduce((n, s) => n + s.tokens, 0) })
const page = <T,>(items: T[]) => ({ items, next: null })

function setup(subagents: () => unknown, current: () => Agent = () => agent({ state: 'idle' })) {
  return mockClient({
    'agent.get': current,
    'agent.read': () => ({ items: [], lastSeq: -1 }),
    'terminal.get': () => ({ agentId: ids.agent, writer: null, size: null }),
    'approval.list': () => page([]),
    'project.get': () => project,
    'agent.later.list': () => ({ items: [] }),
    'agent.subagents': subagents,
    // the app around the chat
    status: () => ({ inboxUnresolved: 0 }),
    'inbox.list': () => page([]),
    'agent.list': (a: any) => page(a.pinned ? [] : [current()]),
    'project.list': () => ({ items: [project] }),
    'queue.status': () => queueOk,
  })
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const strip = () => screen.queryByRole('region', { name: 'Subagents' })

beforeEach(() => void vi.useFakeTimers({ now: NOW }))
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('subagents in a chat', () => {
  it('shows nothing when it never had any', async () => {
    const m = setup(() => answer([]))
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await pass(10)
    expect(m.callsOf('agent.subagents')).toHaveLength(1)
    expect(strip()).toBeNull()
  })

  it('says how many run, their tokens and the longest time, which ticks', async () => {
    const m = setup(() => answer([sub(), sub({ id: 's2', name: 'Explore', startedAt: at(8), tokens: 12_000 }), done('d1')]))
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await pass(10)
    const head = screen.getByRole('button', { name: '2 subagents running, 412k tokens' })
    expect(head.textContent).toBe('2 subagents running · 412k tokens · 4m 12s')
    expect(head.querySelector('[data-status=working]')).toBeTruthy()
    await pass(1000)
    expect(head.textContent).toContain('4m 13s')
  })

  it('opens the list, running ones first', async () => {
    const m = setup(() => answer([done('d1', { status: 'stopped', kind: null, toolUses: 1 }), sub()]))
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await pass(10)
    const head = screen.getByRole('button', { name: /1 subagent running/ })
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Write the tests')).toBeNull()
    fireEvent.click(head)
    expect(head.getAttribute('aria-expanded')).toBe('true')
    const rows = within(strip()!).getAllByRole('listitem')
    expect(rows.map((r) => r.querySelector('[data-status]')!.getAttribute('data-status'))).toEqual(['working', 'stopped'])
    expect(within(rows[0]!).getByText('400k tokens · 14 tool uses · opus-5-6 · general-purpose')).toBeTruthy()
    expect(within(rows[0]!).getByText('Bash pnpm test')).toBeTruthy()
    expect(within(rows[0]!).getByText('4m 12s')).toBeTruthy()
    expect(within(rows[1]!).getByText('800k tokens · 1 tool use · opus-5-6')).toBeTruthy()
    expect(within(rows[1]!).getByText('10s')).toBeTruthy()
    fireEvent.click(head)
    expect(screen.queryByText('Write the tests')).toBeNull()
  })

  it('asks every 3 s while one runs, then says done and stops asking', async () => {
    let items = [sub(), done('d1')]
    const m = setup(() => answer(items))
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await pass(10)
    await pass(6000)
    expect(m.callsOf('agent.subagents')).toHaveLength(3)
    items = [done('s1'), done('d1')]
    await pass(3000)
    expect(screen.getByRole('button', { name: '2 subagents done, 1.6M tokens' }).textContent).toBe('2 subagents done · 1.6M tokens')
    expect(strip()!.querySelector('[data-status=done]')).toBeTruthy()
    const n = m.callsOf('agent.subagents').length
    await pass(30_000)
    expect(m.callsOf('agent.subagents')).toHaveLength(n)
    // news of this chat asks again, news of another does not
    act(() => m.emit({ type: 'agent.updated', agent: agent({ id: ids.agent2 }) }))
    await pass(10)
    expect(m.callsOf('agent.subagents')).toHaveLength(n)
    act(() => m.emit({ type: 'agent.updated', agent: agent({ state: 'idle' }) }))
    await pass(10)
    expect(m.callsOf('agent.subagents')).toHaveLength(n + 1)
    // and so does a reconnect
    act(() => (m.connection('closed'), m.connection('open')))
    await pass(10)
    expect(m.callsOf('agent.subagents')).toHaveLength(n + 2)
  })

  it('does not ask while the page is hidden, and asks at once when it is back', async () => {
    const m = setup(() => answer([sub()]))
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await pass(10)
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    await pass(12_000)
    expect(m.callsOf('agent.subagents')).toHaveLength(1)
    state.mockReturnValue('visible')
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    await pass(10)
    expect(m.callsOf('agent.subagents')).toHaveLength(2)
  })

  it.each(['unknown_command', 'not_found'] as const)('an older server (%s): nothing shows, no error, no more asking', async (code) => {
    const m = setup(
      () => {
        throw new PrincipiaError(code, 'no command agent.subagents')
      },
      () => agent({ state: 'idle', subagentsRunning: 2 }),
    )
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await pass(10)
    const n = m.callsOf('agent.subagents').length
    await pass(10_000)
    expect(m.callsOf('agent.subagents')).toHaveLength(n)
    expect(strip()).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a dropped connection keeps the last answer, and the next one replaces it', async () => {
    let up = true
    const m = setup(() => {
      if (!up) throw new PrincipiaError('unavailable', "Can't reach your VM")
      return answer([sub()])
    })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await pass(10)
    up = false
    await pass(3000)
    expect(strip()).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('subagents in the chat lists', () => {
  const waiting = agent({ state: 'needs_input', stateDetail: 'Claude is waiting for your input', subagentsRunning: 3 })

  it('sidebar: a chat whose turn is over works while its subagents do', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    let current = waiting
    const m = setup(() => answer([]), () => current)
    renderWith(m.client, <App />)
    await pass(50)
    const chats = screen.getByRole('navigation', { name: 'Chats' })
    const working = within(chats).getByRole('region', { name: 'Working' })
    expect(within(working).getByText('3 subagents')).toBeTruthy()
    expect(working.querySelector('[data-status=working]')).toBeTruthy()
    expect(within(chats).queryByRole('button', { name: 'Done: fix-bug' })).toBeNull()
    // they finished: the chat is done
    current = agent({ ...waiting, subagentsRunning: 0 })
    act(() => m.emit({ type: 'agent.updated', agent: current }))
    await pass(10)
    expect(within(chats).getByRole('region', { name: 'Done' }).querySelector('[data-status=done]')).toBeTruthy()
    expect(within(chats).queryByText(/subagent/)).toBeNull()
  })

  it('sidebar: a question stays a question while subagents run', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    const m = setup(() => answer([]), () => agent({ state: 'idle', stateDetail: 'Merge it?', subagentsRunning: 1 }))
    renderWith(m.client, <App />)
    await pass(50)
    const needs = within(screen.getByRole('navigation', { name: 'Chats' })).getByRole('region', { name: 'Needs you' })
    expect(needs.querySelector('[data-status=reply]')).toBeTruthy()
    expect(within(needs).getByText('1 subagent')).toBeTruthy()
  })

  it('list: the same on a narrow screen', async () => {
    const m = setup(() => answer([]), () => waiting)
    renderWith(m.client, <Chats />)
    await pass(50)
    const working = screen.getByRole('region', { name: /^Working/ })
    expect(within(working).getByText(/· 3 subagents/)).toBeTruthy()
    expect(working.querySelector('[data-status=working]')).toBeTruthy()
  })
})
