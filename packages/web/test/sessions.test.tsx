import { newId, PrincipiaError, type SessionHit } from '@principia/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionDetail, Sessions } from '../src/screens/Sessions.tsx'
import { conflictAgentId, isSubmitKey, placeOf, searchArgs, sessionKeyFromRoute, sessionRoute, snippetSegments, timeAgo } from '../src/screens/sessions.ts'
import { agent, ids, project, T } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

function hit(over: Partial<SessionHit> = {}): SessionHit {
  return {
    key: 'server:claude:abc-123',
    machine: 'server',
    cli: 'claude',
    sessionId: 'abc-123',
    title: 'Fix the login bug',
    cwd: '/home/me/code/app',
    repo: 'github.com/acme/app',
    projectId: ids.project,
    agentId: null,
    startedAt: T,
    updatedAt: T,
    turns: 12,
    snippet: 'the [[login]] form <b>breaks</b>',
    resumable: true,
    ...over,
  }
}

describe('sessions logic', () => {
  it('parses [[hits]] into segments, leaving markup and unclosed markers as text', () => {
    expect(snippetSegments('fix the [[login]] bug')).toEqual([
      { text: 'fix the ', hit: false },
      { text: 'login', hit: true },
      { text: ' bug', hit: false },
    ])
    expect(snippetSegments('[[a]][[b]] c')).toEqual([
      { text: 'a', hit: true },
      { text: 'b', hit: true },
      { text: ' c', hit: false },
    ])
    expect(snippetSegments('x [[]] y [[open')).toEqual([{ text: 'x  y [[open', hit: false }])
    expect(snippetSegments('<img onerror=x> [[<script>]]')).toEqual([
      { text: '<img onerror=x> ', hit: false },
      { text: '<script>', hit: true },
    ])
    expect(snippetSegments('')).toEqual([])
  })

  it('turns the box and the chip into search args', () => {
    expect(searchArgs('  login   bug ', { kind: 'all' })).toEqual({ query: 'login bug', limit: 50 })
    expect(searchArgs('', { kind: 'cli', cli: 'codex' })).toEqual({ query: '', limit: 50, cli: 'codex' })
    expect(searchArgs('x', { kind: 'machine', machine: 'Mac' }, 10)).toEqual({ query: 'x', limit: 10, machine: 'Mac' })
  })

  it('says how long ago', () => {
    const now = new Date('2026-12-23T12:00:00Z')
    expect(timeAgo('2026-12-23T11:59:30Z', now)).toBe('just now')
    expect(timeAgo('2026-12-23T11:55:00Z', now)).toBe('5m ago')
    expect(timeAgo('2026-12-23T09:00:00Z', now)).toBe('3h ago')
    expect(timeAgo('2026-12-20T12:00:00Z', now)).toBe('3d ago')
    expect(timeAgo('2026-11-02T12:00:00Z', now)).toBe('2 Nov')
    expect(timeAgo('2025-11-02T12:00:00Z', now)).toBe('2 Nov 2025')
    expect(timeAgo(null, now)).toBe('')
  })

  it('names the place: the repo, else the cwd tail', () => {
    expect(placeOf({ repo: 'github.com/acme/app', cwd: '/x' })).toBe('acme/app')
    expect(placeOf({ repo: 'gitlab.com/a/b', cwd: null })).toBe('gitlab.com/a/b')
    expect(placeOf({ repo: null, cwd: '/Users/me/Projects/site/' })).toBe('Projects/site')
    expect(placeOf({ repo: null, cwd: null })).toBe('')
  })

  it('encodes the key as one route part and back', () => {
    const key = 'My Mac/2:codex:a b%c'
    const route = sessionRoute(key)
    expect(route.split('/')).toHaveLength(2)
    expect(sessionKeyFromRoute(route.split('/')[1])).toBe(key)
    expect(sessionKeyFromRoute('%E0%A4%A')).toBeNull()
    expect(sessionKeyFromRoute(undefined)).toBeNull()
  })

  it('finds the running agent in a conflict, and knows the continue key', () => {
    expect(conflictAgentId('Already running (it is running as agent agt_01ABCdef)', null)).toBe('agt_01ABCdef')
    expect(conflictAgentId('conflict', 'agt_x')).toBe('agt_x')
    expect(isSubmitKey({ key: 'Enter', metaKey: true, ctrlKey: false })).toBe(true)
    expect(isSubmitKey({ key: 'Enter', metaKey: false, ctrlKey: true })).toBe(true)
    expect(isSubmitKey({ key: 'Enter', metaKey: false, ctrlKey: false })).toBe(false)
    expect(isSubmitKey({ key: 'Enter', metaKey: true, ctrlKey: false, isComposing: true })).toBe(false)
  })
})

describe('Sessions screen', () => {
  afterEach(() => vi.useRealTimers())

  it('searches as you type (debounced), filters by chip and renders hits bold as text', async () => {
    const m = mockClient({
      'session.machines': () => ({ items: [{ machine: 'server', sessions: 3, lastSyncAt: null }, { machine: 'Mac', sessions: 2, lastSyncAt: T }] }),
      'session.search': (a) => ({ items: a.query === 'nothing' ? [] : [hit()], indexing: false }),
    })
    renderWith(m.client, <Sessions />)
    expect(await screen.findByRole('heading', { name: 'Sessions', level: 1 })).toBeTruthy()
    const row = await screen.findByRole('link', { name: /Fix the login bug/ })
    expect(row.getAttribute('href')).toBe(`#/${sessionRoute('server:claude:abc-123')}`)
    const bold = within(row).getByText('login')
    expect(bold.tagName).toBe('STRONG')
    // the snippet's markup is text, never HTML
    expect(within(row).getByText('form <b>breaks</b>', { exact: false })).toBeTruthy()
    expect(row.querySelector('b')).toBeNull()
    expect(within(row).getByText(/acme\/app · Server · Claude · 12 turns/)).toBeTruthy()

    const radios = await screen.findAllByRole('radio')
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Mac' })).toBeTruthy())
    expect(radios.map((r) => r.textContent).slice(0, 3)).toEqual(['All', 'Claude', 'Codex'])
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }))
    await waitFor(() => expect(m.callsOf('session.search').at(-1)!.args).toMatchObject({ cli: 'codex', query: '' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Mac' }))
    await waitFor(() => expect(m.callsOf('session.search').at(-1)!.args).toMatchObject({ machine: 'Mac' }))
    expect(m.callsOf('session.search').at(-1)!.args.cli).toBeUndefined()

    const before = m.callsOf('session.search').length
    const box = screen.getByRole('searchbox', { name: 'Search sessions' })
    fireEvent.change(box, { target: { value: 'noth' } })
    fireEvent.change(box, { target: { value: 'nothing' } })
    expect(m.callsOf('session.search').length).toBe(before)
    expect(await screen.findByText(/No sessions match “nothing”/)).toBeTruthy()
    expect(m.callsOf('session.search').length).toBe(before + 1)
    expect(m.callsOf('session.search').at(-1)!.args).toMatchObject({ query: 'nothing', machine: 'Mac' })
  })

  it('says it is still reading sessions, and when there are none', async () => {
    let indexing = true
    const m = mockClient({
      'session.machines': () => ({ items: [] }),
      'session.search': () => ({ items: [], indexing }),
    })
    renderWith(m.client, <Sessions />)
    expect(await screen.findByText('Still reading sessions…')).toBeTruthy()
    expect(screen.queryByText(/No sessions yet/)).toBeNull()
    indexing = false
    expect(await screen.findByText(/No sessions yet/, undefined, { timeout: 5000 })).toBeTruthy()
    expect(screen.queryByText('Still reading sessions…')).toBeNull()
  })
})

describe('Session detail', () => {
  const messages = [
    { role: 'user' as const, text: 'Fix the login\n  bug please', at: T },
    { role: 'assistant' as const, text: 'Done: patched auth.ts', at: T },
  ]

  it('shows the conversation and continues it with Cmd+Enter into the new agent', async () => {
    const go = vi.fn()
    const m = mockClient({
      'session.get': () => ({ session: hit(), messages, truncated: true }),
      'session.continue': () => agent({ id: ids.agent2 }),
    })
    renderWith(m.client, <SessionDetail sessionKey="server:claude:abc-123" go={go} />)
    expect(await screen.findByRole('heading', { name: 'Fix the login bug' })).toBeTruthy()
    const user = screen.getByText(/Fix the login\s+bug please/)
    expect(user.className).toBe('bubble')
    expect(screen.getByText('Done: patched auth.ts').className).toBe('said')
    expect(screen.getByText(/Older messages are left out/)).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Open chat' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull()

    const box = screen.getByRole('textbox', { name: 'What should it do next?' })
    fireEvent.change(box, { target: { value: 'Now add a test' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(m.callsOf('session.continue')).toHaveLength(0)
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(go).toHaveBeenCalledWith(`agents/${ids.agent2}`))
    const call = m.callsOf('session.continue')[0]!
    expect(call.args).toEqual({ key: 'server:claude:abc-123', prompt: 'Now add a test' })
    expect(call.key).toBeTruthy()
  })

  it('asks for a project when none matches, and offers the running agent on a conflict', async () => {
    const go = vi.fn()
    const m = mockClient({
      'session.get': () => ({ session: hit({ projectId: null, machine: 'Mac', key: 'Mac:codex:x', cli: 'codex', resumable: false }), messages, truncated: false }),
      'project.list': () => ({ items: [project, { ...project, id: newId('project'), name: 'Site', slug: 'site' }] }),
      'session.continue': () => {
        throw new PrincipiaError('conflict', 'This session is already running', { hint: `it is running as agent ${ids.agent}` })
      },
    })
    renderWith(m.client, <SessionDetail sessionKey="Mac:codex:x" go={go} />)
    const pick = (await screen.findByRole('combobox', { name: 'Project' })) as HTMLSelectElement
    expect(screen.getByText(/From Mac: a new agent starts/)).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'What should it do next?' }), { target: { value: 'Go on' } })
    const btn = screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    await waitFor(() => expect(pick.options.length).toBe(3))
    fireEvent.change(pick, { target: { value: ids.project } })
    expect(btn.disabled).toBe(false)
    await act(async () => fireEvent.click(btn))
    expect(m.callsOf('session.continue')[0]!.args).toEqual({ key: 'Mac:codex:x', prompt: 'Go on', projectId: ids.project })
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open chat' }).getAttribute('href')).toBe(`#/agents/${ids.agent}`)
    expect(go).not.toHaveBeenCalled()
  })

  it('shows Open chat instead of the composer while its agent runs', async () => {
    const m = mockClient({
      'session.get': () => ({ session: hit({ agentId: ids.agent }), messages, truncated: false }),
      'agent.get': () => agent({ state: 'busy' }),
    })
    renderWith(m.client, <SessionDetail sessionKey="server:claude:abc-123" go={() => {}} />)
    expect(await screen.findByText(/It is running as agent/)).toBeTruthy()
    expect(screen.getAllByRole('link', { name: 'Open chat' }).every((a) => a.getAttribute('href') === `#/agents/${ids.agent}`)).toBe(true)
    expect(screen.queryByRole('textbox', { name: 'What should it do next?' })).toBeNull()
  })
})
