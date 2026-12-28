import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import type { LocalServerState } from '../src/lib/desktop.ts'
import { chooseActive, parseServerRoute, serverEntries, ServersContext, type ServersApi } from '../src/lib/servers.tsx'
import { ServersSection } from '../src/screens/Servers.tsx'
import { loadServerInfo, saveServerInfo, setServerInfoScope, vmServerName } from '../src/screens/serverInfo.ts'
import { queueOk } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const local = (over: Partial<LocalServerState> = {}): LocalServerState => ({
  enabled: true,
  status: 'running',
  url: 'http://127.0.0.1:7433',
  port: 7433,
  error: null,
  logFile: '/Users/me/Library/Application Support/Principia 2/server/principiad.log',
  cliShim: '/Users/me/Library/Application Support/Principia 2/server/bin/principia',
  deviceId: null,
  ...over,
})

describe('server list and choice', () => {
  it('lists the VM always and This Mac once it is turned on', () => {
    expect(serverEntries({ vmName: 'principia', vmPaired: true, local: null }).map((e) => e.id)).toEqual(['vm'])
    expect(serverEntries({ vmName: 'principia', vmPaired: true, local: local({ enabled: false, status: 'off' }) }).map((e) => e.id)).toEqual(['vm'])
    const both = serverEntries({ vmName: 'principia', vmPaired: true, local: local() })
    expect(both.map((e) => [e.id, e.name, e.tone])).toEqual([
      ['vm', 'principia', 'ok'],
      ['local', 'This Mac', 'ok'],
    ])
    expect(both[1]!.detail).toContain('7433')
    expect(serverEntries({ vmName: null, vmPaired: false, local: local({ status: 'error', error: 'boom' }) })[1]).toMatchObject({ tone: 'error', detail: 'Did not start: boom' })
  })
  it('keeps the saved choice while it exists; This Mac first only when the VM is not paired', () => {
    expect(chooseActive('local', { vmPaired: true, local: local() })).toBe('local')
    expect(chooseActive('local', { vmPaired: true, local: local({ enabled: false }) })).toBe('vm')
    expect(chooseActive('vm', { vmPaired: false, local: local() })).toBe('vm')
    expect(chooseActive(null, { vmPaired: false, local: local() })).toBe('local')
    expect(chooseActive(null, { vmPaired: true, local: local() })).toBe('vm')
    expect(chooseActive(null, { vmPaired: false, local: null })).toBe('vm')
  })
  it('reads server-named routes (notifications from the server not on screen)', () => {
    expect(parseServerRoute('@local/agents/agt_1')).toEqual({ server: 'local', route: 'agents/agt_1' })
    expect(parseServerRoute('@vm/')).toEqual({ server: 'vm', route: '' })
    expect(parseServerRoute('@vm')).toEqual({ server: 'vm', route: '' })
    expect(parseServerRoute('agents/agt_1')).toBeNull()
    expect(parseServerRoute('@other/x')).toBeNull()
  })
  it('keeps each server\'s info apart', () => {
    setServerInfoScope('vm')
    saveServerInfo({ serverName: 'principia-vm' })
    setServerInfoScope('local')
    expect(loadServerInfo().serverName).toBeNull()
    saveServerInfo({ serverName: 'This Mac' })
    expect(vmServerName()).toBe('principia-vm')
    expect(loadServerInfo().serverName).toBe('This Mac')
    setServerInfoScope(null)
    expect(loadServerInfo().serverName).toBe('principia-vm')
  })
})

const status = {
  protocol: '2.0',
  version: '2.0.0-dev',
  serverId: 'srv',
  startedAt: '2026-12-18T08:00:00.000Z',
  daemon: { ok: true, pid: 12, version: '2.0.0' },
  queue: queueOk,
  agents: { idle: 0, busy: 0, needs_input: 0, needs_permission: 0, compacting: 0, done: 0, failed: 0, interrupted: 0 },
  runtimes: [],
  lastBackupAt: null,
  inboxUnresolved: 0,
}

function api(over: Partial<ServersApi> = {}): ServersApi {
  const l = over.local === undefined ? local() : over.local
  return {
    entries: serverEntries({ vmName: 'principia', vmPaired: true, local: l }),
    active: 'vm',
    switchTo: vi.fn(),
    local: l,
    setLocalEnabled: vi.fn(async () => {}),
    otherNeeds: 0,
    ...over,
  }
}

describe('the switcher', () => {
  it('makes the server name at the top of the sidebar a switcher between VM and This Mac', async () => {
    const m = mockClient({ status: () => status, 'approval.list': () => ({ items: [], next: null }), 'inbox.list': () => ({ items: [], next: null }), 'queue.status': () => queueOk })
    const servers = api()
    renderWith(
      m.client,
      <ServersContext.Provider value={servers}>
        <App />
      </ServersContext.Provider>,
    )
    const btn = screen.getByRole('button', { name: /Agents run on: principia/ })
    fireEvent.click(btn)
    const menu = screen.getByRole('menu', { name: 'Where agents run' })
    const items = within(menu).getAllByRole('menuitemradio')
    expect(items.map((i) => i.textContent)).toEqual([expect.stringContaining('principia'), expect.stringContaining('This Mac')])
    expect(items[0]!.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(items[1]!)
    expect(servers.switchTo).toHaveBeenCalledWith('local')
  })
  it('names This Mac when it is on screen', () => {
    const m = mockClient({ status: () => status, 'approval.list': () => ({ items: [], next: null }), 'inbox.list': () => ({ items: [], next: null }), 'queue.status': () => queueOk })
    renderWith(
      m.client,
      <ServersContext.Provider value={api({ active: 'local' })}>
        <App />
      </ServersContext.Provider>,
    )
    expect(screen.getByRole('button', { name: /Agents run on: This Mac/ })).toBeTruthy()
  })
  it('keeps the plain server name outside the Mac app', () => {
    const m = mockClient({ status: () => status, 'approval.list': () => ({ items: [], next: null }), 'inbox.list': () => ({ items: [], next: null }), 'queue.status': () => queueOk })
    renderWith(m.client, <App />)
    expect(screen.queryByRole('button', { name: /Agents run on:/ })).toBeNull()
  })
})

describe('Connections → Servers', () => {
  it('turns "Run agents on this Mac" on', async () => {
    const m = mockClient({ status: () => status })
    const servers = api({ local: local({ enabled: false, status: 'off', url: null, port: null }) })
    renderWith(
      m.client,
      <ServersContext.Provider value={servers}>
        <ServersSection />
      </ServersContext.Provider>,
    )
    expect(screen.getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['principia'])
    const sw = screen.getByRole('switch', { name: 'Run agents on this Mac' }) as HTMLInputElement
    expect(sw.checked).toBe(false)
    fireEvent.click(sw)
    await waitFor(() => expect(servers.setLocalEnabled).toHaveBeenCalledWith(true))
  })
  it('lists both servers with a Switch button and the log path once on', () => {
    const m = mockClient({ status: () => status })
    const servers = api()
    renderWith(
      m.client,
      <ServersContext.Provider value={servers}>
        <ServersSection />
      </ServersContext.Provider>,
    )
    const row = screen.getByRole('listitem', { name: 'This Mac' })
    fireEvent.click(within(row).getByRole('button', { name: 'Switch' }))
    expect(servers.switchTo).toHaveBeenCalledWith('local')
    expect(screen.getByText(/principiad\.log/)).toBeTruthy()
    expect((screen.getByRole('switch', { name: 'Run agents on this Mac' }) as HTMLInputElement).checked).toBe(true)
  })
  it('is not there in a plain browser', () => {
    const m = mockClient({ status: () => status })
    const { container } = renderWith(m.client, <ServersSection />)
    expect(container.textContent).toBe('')
  })
})
