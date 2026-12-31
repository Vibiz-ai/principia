import { newId } from '@principia/protocol'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { ServersContext, type ServersApi } from '../src/lib/servers.tsx'
import { Connect } from '../src/screens/Connect.tsx'
import { loadServerInfo } from '../src/screens/serverInfo.ts'
import { agent, queueOk } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const status = (inboxUnresolved: number) => ({
  protocol: '2.0',
  version: '2.0.0-dev',
  serverId: 'srv',
  startedAt: '2026-12-18T08:00:00.000Z',
  daemon: { ok: true, pid: 12, version: '2.0.0' },
  queue: queueOk,
  agents: { idle: 0, busy: 1, needs_input: 0, needs_permission: 0, compacting: 0, done: 0, failed: 0, interrupted: 0 },
  runtimes: [],
  lastBackupAt: null,
  inboxUnresolved,
})

/** a narrow window (the drawer) or a wide one (chats in the sidebar) */
const width = (px: number) => vi.stubGlobal('matchMedia', (q: string) => ({ matches: px >= Number(/(\d+)px/.exec(q)?.[1] ?? 0), addEventListener() {}, removeEventListener() {} }))
afterEach(() => vi.unstubAllGlobals())

describe('App shell', () => {
  it('shows the needs-you count in the sidebar and routes between screens by hash', async () => {
    width(500)
    const m = mockClient({
      status: () => status(3),
      'approval.list': () => ({ items: [], next: null }),
      'inbox.list': () => ({ items: [], next: null }),
      'queue.status': () => queueOk,
      'agent.list': () => ({ items: [agent()], next: null }),
      'project.list': () => ({ items: [] }),
      'routine.list': () => ({ items: [] }),
      'run.list': () => ({ items: [], next: null }),
      'agent.get': () => agent(),
      'agent.read': () => ({ items: [], lastSeq: -1 }),
      'account.list': () => ({ items: [] }),
      'device.list': () => ({ items: [] }),
      'contact.list': () => ({ items: [] }),
      'peer.list': () => ({ items: [], next: null }),
    })
    renderWith(m.client, <App onSignOut={() => {}} />)
    const nav = screen.getByRole('navigation', { name: 'Sections' })
    const chats = within(nav).getByRole('link', { name: /Chats/ })
    await waitFor(() => expect(within(chats).getByText('3')).toBeTruthy())
    expect(chats.getAttribute('aria-current')).toBe('page')
    expect(await screen.findByText('fix-bug')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open menu' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()

    const goTo = async (hash: string) =>
      act(() => {
        globalThis.location.hash = hash
        globalThis.dispatchEvent(new HashChangeEvent('hashchange'))
      })

    await goTo('#/schedule')
    expect(await screen.findByRole('heading', { name: 'Schedule', level: 1 })).toBeTruthy()
    expect(within(nav).getByRole('link', { name: /Schedule/ }).getAttribute('aria-current')).toBe('page')

    await goTo('#/connections')
    expect(await screen.findByRole('heading', { name: 'Connections', level: 1 })).toBeTruthy()

    // the old People address lands on Connections too
    await goTo('#/people')
    expect(await screen.findByRole('heading', { name: 'Connections', level: 1 })).toBeTruthy()

    await goTo(`#/agents/${agent().id}`)
    expect(await screen.findByRole('button', { name: 'Show terminal' })).toBeTruthy()
    expect(within(nav).getByRole('link', { name: /Chats/ }).getAttribute('aria-current')).toBe('page')
  })

  it('opens and closes the menu on narrow screens', async () => {
    const m = mockClient({ status: () => status(0), 'approval.list': () => ({ items: [], next: null }), 'inbox.list': () => ({ items: [], next: null }), 'queue.status': () => queueOk })
    const { container } = renderWith(m.client, <App />)
    const open = screen.getByRole('button', { name: 'Open menu' })
    expect(open.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(open)
    expect(container.querySelector('.app')!.classList.contains('drawer-open')).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(container.querySelector('.app')!.classList.contains('drawer-open')).toBe(false))
    fireEvent.click(open)
    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }))
    expect(container.querySelector('.app')!.classList.contains('drawer-open')).toBe(false)
  })

  it('asks before signing out', async () => {
    const empty = () => ({ items: [], next: null })
    const m = mockClient({ status: () => status(0), 'approval.list': empty, 'inbox.list': empty, 'agent.list': empty, 'project.list': empty, 'queue.status': () => queueOk })
    const out = vi.fn()
    renderWith(m.client, <App onSignOut={out} />)
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    open()
    const dialog = screen.getByRole('alertdialog', { name: 'Sign out?' })
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    open()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(out).not.toHaveBeenCalled()
    open()
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Sign out' }))
    expect(out).toHaveBeenCalledTimes(1)
  })

  it('tells the owner when the device token stopped working', async () => {
    const { PrincipiaError } = await import('@principia/protocol')
    const m = mockClient({
      status: () => {
        throw new PrincipiaError('revoked', 'device revoked')
      },
      'approval.list': () => ({ items: [], next: null }),
      'inbox.list': () => ({ items: [], next: null }),
      'queue.status': () => queueOk,
    })
    renderWith(m.client, <App onSignOut={() => {}} />)
    expect(await screen.findByText(/no longer works/)).toBeTruthy()
  })
})

describe('Connect', () => {
  const inMacApp = (over: Partial<ServersApi> = {}) => {
    const servers: ServersApi = { entries: [], active: 'vm', switchTo: vi.fn(), local: null, setLocalEnabled: vi.fn(async () => {}), otherNeeds: 0, ...over }
    const { client } = mockClient({})
    renderWith(
      client,
      <ServersContext.Provider value={servers}>
        <Connect client={client} relayUrl="https://relay.test" onToken={() => {}} />
      </ServersContext.Provider>,
    )
    return servers
  }

  it('asks the Mac app first where agents run, and needs no VM for this Mac', async () => {
    const servers = inMacApp()
    expect(screen.getByRole('heading', { name: 'Where should your agents run?' })).toBeTruthy()
    expect(screen.queryByLabelText('Pairing link')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^On this Mac.*No VM/ }))
    await waitFor(() => expect(servers.switchTo).toHaveBeenCalledWith('local'))
    expect(servers.setLocalEnabled).toHaveBeenCalledWith(true)
  })

  it('goes on to the VM only for the cloud: a new one or the one you have, and back', () => {
    inMacApp()
    fireEvent.click(screen.getByRole('button', { name: /In the cloud.*Uses a VM/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Your own Google Cloud/ }))
    expect(screen.getByRole('button', { name: 'Copy command' })).toBeTruthy()
    expect(screen.getByLabelText('Pairing link')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: /^I already have a VM/ }))
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Pair with your VM' }))
    expect(screen.queryByRole('button', { name: 'Copy command' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('heading', { name: 'Where should your agents run?' })).toBeTruthy()
  })

  it('starts at the VM when this Mac already runs agents, and in a browser', () => {
    inMacApp({ local: { enabled: true, status: 'running', url: 'http://127.0.0.1:1', port: 1, error: null, logFile: '', cliShim: '', deviceId: null } })
    expect(screen.getByRole('heading', { name: 'In the cloud' })).toBeTruthy()
    cleanup()
    const { client } = mockClient({})
    renderWith(client, <Connect client={client} relayUrl="https://relay.test" onToken={() => {}} />)
    expect(screen.getByRole('heading', { name: 'Connect to your VM' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
  })

  it('offers one command that makes a VM, through this relay', async () => {
    const writeText = vi.fn(async (_: string) => {})
    vi.stubGlobal('navigator', { ...globalThis.navigator, clipboard: { writeText } })
    const { client } = mockClient({})
    renderWith(client, <Connect client={client} relayUrl="https://relay.test" onToken={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /^Your own Google Cloud/ }))
    // Cloud Shell opens with no project chosen, and vm.sh stops without one
    const steps = screen.getAllByRole('listitem').map((li) => li.textContent)
    expect(steps[1]).toContain('gcloud config set project PROJECT_ID')
    expect(steps[2]).toContain('scripts/vm.sh')
    fireEvent.change(screen.getByLabelText('Size'), { target: { value: 'large' } })
    fireEvent.change(screen.getByLabelText('Where'), { target: { value: 'europe-west1-b' } })
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }))
    await screen.findByRole('button', { name: 'Copied' })
    expect(writeText.mock.calls[0]![0]).toMatch(/scripts\/vm\.sh\) --relay https:\/\/relay\.test --size large --zone europe-west1-b$/)
  })

  it('opens Principia Cloud in the browser for a VM we run', () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)
    const { client } = mockClient({})
    renderWith(client, <Connect client={client} relayUrl="https://relay.test" onToken={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /^Principia Cloud/ }))
    expect(open.mock.calls[0]![0]).toMatch(/^https:\/\/principia-cloud-/)
    vi.unstubAllGlobals()
  })

  it('pairs this browser from a pairing link with real public keys', async () => {
    const qr = {
      v: 1,
      serverId: 'srv',
      serverName: 'principia',
      serverSignPublicKey: 'A'.repeat(43),
      serverBoxPublicKey: 'A'.repeat(43),
      relayUrl: null,
      tailnetUrl: null,
      pairingId: newId('pairing'),
      secret: 'S'.repeat(43),
      expiresAt: '2099-01-01T00:00:00.000Z',
    }
    const d = btoa(JSON.stringify(qr)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const m = mockClient({
      'device.pair.complete': (a) => ({
        device: {
          id: newId('device'),
          name: a.name,
          platform: 'web',
          signPublicKey: a.signPublicKey,
          boxPublicKey: a.boxPublicKey,
          pushRegistered: false,
          pairedAt: '2026-12-18T09:00:00.000Z',
          lastSeenAt: null,
          revokedAt: null,
        },
        token: 'T'.repeat(40),
      }),
    })
    let token = ''
    renderWith(m.client, <Connect client={m.client} onToken={(t) => (token = t)} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Pairing link' }), { target: { value: `principia://pair?d=${d}` } })
    fireEvent.click(screen.getByRole('button', { name: 'Change name' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Device name' }), { target: { value: 'MacBook' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    await waitFor(() => expect(token).toBe('T'.repeat(40)))
    const call = m.callsOf('device.pair.complete')[0]!
    expect(call.args.platform).toBe('web')
    expect(call.args.name).toBe('MacBook')
    expect(call.args.pairingId).toBe(qr.pairingId)
    expect(call.args.signPublicKey).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(call.args.boxPublicKey).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(call.args.signPublicKey).not.toBe(call.args.boxPublicKey)
    // the server's name and addresses, and this browser's device id, are kept for the sidebar and Connections
    expect(loadServerInfo()).toMatchObject({ serverId: 'srv', serverName: 'principia', tailnetUrl: null, deviceId: expect.stringMatching(/^dev_/) })
  })
})
