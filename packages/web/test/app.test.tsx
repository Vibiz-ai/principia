import { newId } from '@principia/protocol'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App, Connect } from '../src/App.tsx'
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

describe('App shell', () => {
  it('shows the inbox badge and routes between screens by hash', async () => {
    const m = mockClient({
      status: () => status(3),
      'approval.list': () => ({ items: [], next: null }),
      'inbox.list': () => ({ items: [], next: null }),
      'queue.status': () => queueOk,
      'agent.list': () => ({ items: [agent()], next: null }),
      'project.list': () => ({ items: [] }),
      'agent.get': () => agent(),
      'agent.read': () => ({ items: [], lastSeq: -1 }),
    })
    renderWith(m.client, <App onSignOut={() => {}} />)
    const inboxLink = await screen.findByRole('link', { name: /Inbox/ })
    await waitFor(() => expect(inboxLink.textContent).toBe('Inbox3'))
    expect(inboxLink.getAttribute('aria-current')).toBe('page')

    act(() => {
      globalThis.location.hash = '#/agents'
      globalThis.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(await screen.findByText('fix-bug')).toBeTruthy()

    act(() => {
      globalThis.location.hash = `#/agents/${agent().id}`
      globalThis.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(await screen.findByRole('tab', { name: 'Terminal' })).toBeTruthy()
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
  })
})
