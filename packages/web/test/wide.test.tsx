import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { agent, ids, inboxItem, project, queueOk } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const page = <T,>(items: T[]) => ({ items, next: null })
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  localStorage.clear()
  globalThis.location.hash = ''
})
afterEach(() => vi.unstubAllGlobals())

function setup(over: Record<string, (a: any) => unknown> = {}) {
  const done = agent({ id: 'agt_01MAZ03AZ80Q4X45GC2PFGQY6C' as never, name: 'old one', state: 'done' })
  let items = [inboxItem({ kind: 'needs_input', body: 'Claude is waiting for your input' })]
  return mockClient({
    status: () => ({ inboxUnresolved: items.length }),
    'approval.list': () => page([]),
    'inbox.list': () => page(items),
    'agent.list': (a) => page(a.pinned ? [] : [agent({ state: 'needs_input', stateDetail: 'Claude is waiting for your input' }), done]),
    'project.list': () => ({ items: [project, { ...project, id: 'prj_01MA7QZZN9QPAYZ8HKRX7F40XG', name: 'Ecom' }] }),
    'queue.status': () => queueOk,
    'inbox.resolve': () => ((items = []), inboxItem()),
    'agent.launch': () => agent(),
    'agent.get': () => agent(),
    'agent.read': () => ({ items: [], lastSeq: -1 }),
    ...over,
  })
}

describe('a wide window', () => {
  it('keeps every chat in the sidebar once, with finished ones folded', async () => {
    const m = setup()
    renderWith(m.client, <App />)
    const chats = screen.getByRole('navigation', { name: 'Chats' })
    const needs = await within(chats).findByRole('region', { name: 'Needs you' })
    expect(within(needs).getByText('Your turn')).toBeTruthy()
    expect(within(chats).getAllByText('fix-bug')).toHaveLength(1)
    expect(within(chats).queryByText('old one')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Finished/ }))
    expect(within(chats).getByText('old one')).toBeTruthy()
    // clearing moves it down, it does not lose the chat
    fireEvent.click(within(chats).getByRole('button', { name: 'Clear: fix-bug' }))
    await waitFor(() => expect(within(chats).queryByRole('region', { name: 'Needs you' })).toBeNull())
    expect(within(within(chats).getByRole('region', { name: 'Recent' })).getByText('fix-bug')).toBeTruthy()
  })

  it('starts a chat from the box in the middle with the chosen project, model and place', async () => {
    const m = setup()
    renderWith(m.client, <App />)
    fireEvent.change(await screen.findByLabelText('Project'), { target: { value: 'prj_01MA7QZZN9QPAYZ8HKRX7F40XG' } })
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'opus' } })
    fireEvent.change(screen.getByLabelText('Where it works'), { target: { value: 'main' } })
    const box = screen.getByLabelText('Task')
    fireEvent.change(box, { target: { value: 'ship it' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(globalThis.location.hash).toBe(`#/agents/${ids.agent}`))
    expect(m.callsOf('agent.launch').map((c) => c.args)).toEqual([{ projectId: 'prj_01MA7QZZN9QPAYZ8HKRX7F40XG', prompt: 'ship it', cli: 'claude', model: 'claude-opus-5-6', worktree: 'main' }])
    expect(JSON.parse(localStorage.getItem('principia.newChat')!)).toMatchObject({ choice: 'opus', worktree: 'main' })
  })

  it('⌘K goes to the chat search, which also finds finished chats', async () => {
    renderWith(setup().client, <App />)
    await screen.findByText('fix-bug')
    fireEvent.keyDown(document, { key: 'k', metaKey: true })
    const search = screen.getByLabelText('Search chats')
    expect(document.activeElement).toBe(search)
    fireEvent.change(search, { target: { value: 'old' } })
    expect(screen.getByText('old one')).toBeTruthy()
    expect(screen.queryByText('fix-bug')).toBeNull()
  })
})
