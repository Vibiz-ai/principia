import { PrincipiaError } from '@principia/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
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

let cleared = false
function setup(over: Record<string, (a: any) => unknown> = {}) {
  const done = agent({ id: 'agt_01MAZ03AZ80Q4X45GC2PFGQY6C' as never, name: 'old one', state: 'done' })
  cleared = false
  let items = [inboxItem({ kind: 'needs_input', body: 'Claude is waiting for your input' })]
  return mockClient({
    status: () => ({ inboxUnresolved: items.length }),
    'approval.list': () => page([]),
    'inbox.list': () => page(items),
    'agent.list': (a) => page(a.pinned ? [] : [agent({ state: 'needs_input', stateDetail: 'Claude is waiting for your input', clearedAt: cleared ? '2026-12-18T09:02:00.000Z' : null }), done]),
    'project.list': () => ({ items: [project, { ...project, id: 'prj_01MA7QZZN9QPAYZ8HKRX7F40XG', name: 'Ecom' }] }),
    'queue.status': () => queueOk,
    'agent.clear': () => ((items = []), (cleared = true), agent({ state: 'needs_input', clearedAt: '2026-12-18T09:02:00.000Z' })),
    'agent.launch': () => agent(),
    'agent.get': () => agent(),
    'agent.read': () => ({ items: [], lastSeq: -1 }),
    ...over,
  })
}

describe('a wide window', () => {
  it('opened while the VM is out of reach: once the connection is back the chats load and the error goes away', async () => {
    let up = false
    const gate = <T,>(fn: (a: any) => T) => (a: any) => {
      if (!up) throw new PrincipiaError('unavailable', "Can't reach your VM right now (the VM is offline)")
      return fn(a)
    }
    const m = setup({
      'approval.list': gate(() => page([])),
      'inbox.list': gate(() => page([])),
      'agent.list': gate((a) => page(a.pinned ? [] : [agent()])),
      'project.list': gate(() => ({ items: [project] })),
      'queue.status': gate(() => queueOk),
    })
    m.connection('connecting')
    renderWith(m.client, <App />)
    expect((await screen.findAllByText(/Can't reach your VM/)).length).toBeGreaterThan(0)
    up = true
    act(() => m.connection('open'))
    await waitFor(() => expect(screen.queryByText(/Can't reach your VM/)).toBeNull())
    await within(screen.getByRole('navigation', { name: 'Chats' })).findAllByText('fix-bug')
    await waitFor(() => expect(m.callsOf('project.list').length).toBeGreaterThan(1))
    // what loaded fine is not asked again on the next reconnect: missed events are replayed
    const before = m.callsOf('project.list').length
    act(() => (m.connection('closed'), m.connection('open')))
    await new Promise((r) => setTimeout(r, 30))
    expect(m.callsOf('project.list')).toHaveLength(before)
  })

  it('a single read that did not get through is tried again while the connection is fine', async () => {
    let n = 0
    const m = setup({
      'inbox.list': () => {
        if (n++ === 0) throw new PrincipiaError('unavailable', "Can't reach your VM right now (closed)")
        return page([])
      },
    })
    renderWith(m.client, <App />)
    await screen.findAllByText(/Can't reach your VM/)
    await waitFor(() => expect(screen.queryByText(/Can't reach your VM/)).toBeNull(), { timeout: 4500 })
  }, 8000)

  it('keeps every chat in the sidebar once, with finished ones folded', async () => {
    const m = setup()
    renderWith(m.client, <App />)
    const chats = screen.getByRole('navigation', { name: 'Chats' })
    // a finished turn is done, with its green check: it does not need you
    const ready = await within(chats).findByRole('region', { name: 'Done' })
    expect(ready.querySelector('[data-status=done]')).toBeTruthy()
    expect(within(chats).queryByRole('region', { name: 'Needs you' })).toBeNull()
    expect(within(chats).getAllByText('fix-bug')).toHaveLength(1)
    expect(within(chats).queryByText('old one')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Older/ }))
    expect(within(chats).getByText('old one')).toBeTruthy()
    // done moves it to Older, it does not lose the chat
    fireEvent.click(within(chats).getByRole('button', { name: 'Done: fix-bug' }))
    await waitFor(() => expect(within(chats).queryByRole('region', { name: 'Done' })).toBeNull())
    expect(within(chats).getByText('fix-bug')).toBeTruthy()
    expect(m.callsOf('agent.clear')).toHaveLength(1)
  })

  it('right-click on a chat: rename, pin, done; no extra buttons on the row', async () => {
    const m = setup({ 'agent.pin': () => agent({ pinnedAt: '2026-12-18T09:02:00.000Z' }) })
    renderWith(m.client, <App />)
    const chats = screen.getByRole('navigation', { name: 'Chats' })
    const row = (await within(chats).findByText('fix-bug')).closest('a')!
    expect(within(chats).queryByRole('button', { name: /Rename/ })).toBeNull()
    fireEvent.contextMenu(row, { clientX: 40, clientY: 90 })
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Rename', 'Pin', 'Done'])
    expect(document.activeElement?.textContent).toBe('Rename')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.contextMenu(row)
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.contextMenu(row)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin' }))
    await waitFor(() => expect(m.callsOf('agent.pin').map((c) => c.args)).toEqual([{ agentId: ids.agent, pinned: true }]))
    fireEvent.contextMenu(row)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Done' }))
    await waitFor(() => expect(m.callsOf('agent.clear')).toHaveLength(1))
  })

  it('renames a chat from the sidebar: Enter or a click elsewhere saves, Escape does not', async () => {
    let name = 'fix-bug'
    const m = setup({ 'agent.list': (a) => page(a.pinned ? [] : [agent({ name })]), 'agent.update': (a) => agent({ name: (name = a.name) }) })
    renderWith(m.client, <App />)
    const chats = screen.getByRole('navigation', { name: 'Chats' })
    const type = async (from: string, to: string) => {
      fireEvent.contextMenu(await within(chats).findByText(from))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
      const box = within(chats).getByRole('textbox', { name: `New name for ${from}` })
      expect(document.activeElement).toBe(box)
      fireEvent.change(box, { target: { value: to } })
      return box
    }
    fireEvent.keyDown(await type('fix-bug', 'nope'), { key: 'Escape' })
    expect(within(chats).queryByRole('textbox', { name: /New name/ })).toBeNull()
    fireEvent.keyDown(await type('fix-bug', '  Login page '), { key: 'Enter' })
    await within(chats).findByText('Login page')
    fireEvent.blur(await type('Login page', 'Sign in'))
    await within(chats).findByText('Sign in')
    expect(m.callsOf('agent.update').map((c) => c.args)).toEqual([
      { agentId: ids.agent, name: 'Login page' },
      { agentId: ids.agent, name: 'Sign in' },
    ])
  })

  it('says which chat works, asks, is done or failed', async () => {
    const mk = (n: number, over: Parameters<typeof agent>[0]) => agent({ id: `agt_01MAZ03AZ80Q4X45GC2PFGQY6${n}` as never, ...over })
    const list = [mk(1, { name: 'w', state: 'busy' }), mk(2, { name: 'q', state: 'idle', stateDetail: 'Merge it?' }), mk(3, { name: 'd', state: 'idle' }), mk(4, { name: 'f', state: 'failed', stateReason: 'memory_cap' })]
    const m = setup({ 'agent.list': (a) => page(a.pinned ? [] : list), 'inbox.list': () => page([inboxItem({ kind: 'failed', agentId: list[3]!.id, body: 'x' }), inboxItem({ kind: 'failed', agentId: list[2]!.id, body: 'old' })]) })
    renderWith(m.client, <App />)
    const chats = screen.getByRole('navigation', { name: 'Chats' })
    const status = async (region: string) => [...(await within(chats).findByRole('region', { name: region })).querySelectorAll('[data-status]')].map((e) => e.getAttribute('data-status')).sort()
    expect(await status('Needs you')).toEqual(['failed', 'reply'])
    expect(await status('Working')).toEqual(['working'])
    expect(await status('Done')).toEqual(['done'])
    expect(within(chats).getByText('Needs your reply')).toBeTruthy()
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
