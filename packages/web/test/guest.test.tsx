import { newId, PrincipiaError, type TranscriptItem } from '@principia/protocol'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { GuestView, parseGuestLink } from '../src/screens/Guest.tsx'
import { agent, ids } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const written: string[] = []
let onDataFn: ((d: string) => void) | null = null
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 100
    rows = 30
    loadAddon() {}
    open() {}
    resize() {}
    write(d: string) {
      written.push(d)
    }
    onData(fn: (d: string) => void) {
      onDataFn = fn
      return { dispose: () => (onDataFn = null) }
    }
    dispose() {}
  },
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }))

const T = '2026-12-18T09:00:00.000Z'
const SHARE = newId('share')
const tr = (seq: number, role: TranscriptItem['role'], text: string): TranscriptItem => ({ seq, at: T, role, text, toolName: null })
/** the agent as principiad shows it to a guest (server guest.ts) */
const guestAgent = (over = {}) => agent({ procId: null, sessionId: null, model: null, costUsdToday: 0, ...over })

function setup(mode: 'watch' | 'work') {
  let items = [tr(0, 'user', 'Please fix the build'), tr(1, 'assistant', 'Looking at the failing test now')]
  const m = mockClient({
    'share.self': () => ({ shareId: SHARE, mode, expiresAt: '2026-12-19T09:00:00.000Z', agent: guestAgent() }),
    'agent.read': (a) => ({ items: items.filter((i) => i.seq > a.after), lastSeq: items.length - 1 }),
    'agent.send': () => ({ agent: guestAgent({ state: 'busy' }), delivery: 'delivered' }),
  })
  return { m, push: (it: TranscriptItem) => (items = [...items, it]) }
}

describe('guest link parsing', () => {
  it('takes the share id from the path and the token from the fragment only', () => {
    expect(parseGuestLink({ pathname: `/guest/s/${SHARE}`, hash: '#abcdefghijklmnopqrstuvwxyz_-0123456789ABCDEFG' })).toEqual({
      shareId: SHARE,
      token: 'abcdefghijklmnopqrstuvwxyz_-0123456789ABCDEFG',
      relay: null,
    })
    expect(parseGuestLink({ pathname: `/guest/s/${SHARE}`, hash: '' })).toBeNull()
    expect(parseGuestLink({ pathname: '/', hash: '#/agents' })).toBeNull()
    expect(parseGuestLink({ pathname: `/guest/s/../../v1/cmd`, hash: '#abcdefghijklmnopqrstuvwxyz' })).toBeNull()
  })

  it('the relay shape: everything in the fragment, and all four parts must be there and well formed', () => {
    const dev = newId('device')
    const k = 'K'.repeat(43)
    const t = 'abcdefghijklmnopqrstuvwxyz_-0123456789ABCDEFG'
    expect(parseGuestLink({ pathname: '/guest', hash: `#t=${t}&s=srvid_0123456789abcdef&g=${dev}&k=${k}` })).toEqual({
      shareId: null,
      token: t,
      relay: { serverId: 'srvid_0123456789abcdef', guestId: dev, serverBoxPublicKey: k },
    })
    expect(parseGuestLink({ pathname: '/guest/', hash: `#t=${t}&s=srvid_0123456789abcdef&g=${dev}&k=${k}` })).not.toBeNull()
    expect(parseGuestLink({ pathname: '/guest', hash: `#t=${t}&s=srvid_0123456789abcdef&g=${dev}` })).toBeNull()
    expect(parseGuestLink({ pathname: '/guest', hash: `#t=${t}&s=srvid_0123456789abcdef&g=agt_x&k=${k}` })).toBeNull()
    expect(parseGuestLink({ pathname: '/guest', hash: `#t=short&s=srvid_0123456789abcdef&g=${dev}&k=${k}` })).toBeNull()
    expect(parseGuestLink({ pathname: '/guest', hash: '' })).toBeNull()
  })
})

describe('GuestView', () => {
  it('Watch: the live transcript, no composer, and only the shared agent’s commands are ever called', async () => {
    const { m, push } = setup('watch')
    renderWith(m.client, <GuestView />)
    expect(await screen.findByText('Looking at the failing test now')).toBeTruthy()
    expect(screen.getByText('Watch')).toBeTruthy()
    expect(screen.getByText('fix-bug')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull()
    expect(screen.getByText(/Watch only/)).toBeTruthy()

    // a new transcript entry arrives live
    push(tr(2, 'assistant', 'Fixed: the import path was wrong'))
    act(() => m.emit({ type: 'agent.transcript', agentId: ids.agent, lastSeq: 2 }))
    expect(await screen.findByText('Fixed: the import path was wrong')).toBeTruthy()
    // events about anything else are ignored
    act(() => m.emit({ type: 'agent.updated', agent: guestAgent({ id: ids.agent2, name: 'other-agent' }) }))
    expect(screen.queryByText('other-agent')).toBeNull()

    expect(new Set(m.calls.map((c) => c.cmd))).toEqual(new Set(['share.self', 'agent.read']))
    for (const c of m.callsOf('agent.read')) expect(c.args.agentId).toBe(ids.agent)
  })

  it('Work here: sends messages to that one agent with an idempotency key', async () => {
    const { m } = setup('work')
    renderWith(m.client, <GuestView />)
    await screen.findByText('Looking at the failing test now')
    expect(screen.getByText('Work here')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'Also run the linter' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(m.callsOf('agent.send')).toHaveLength(1))
    expect(m.callsOf('agent.send')[0]!.args).toEqual({ agentId: ids.agent, text: 'Also run the linter' })
    expect(m.callsOf('agent.send')[0]!.key).toMatch(/^web:/)
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).value).toBe(''))
  })

  it('the terminal is view-only for guests: output shows, keystrokes go nowhere, no take-over', async () => {
    written.length = 0
    const { m } = setup('work')
    renderWith(m.client, <GuestView />)
    await screen.findByText('Looking at the failing test now')
    fireEvent.click(screen.getByRole('button', { name: 'Show terminal' }))
    const term = await screen.findByTestId('terminal')
    expect(term.getAttribute('data-writer')).toBe('no')
    await waitFor(() => expect(m.term(ids.agent)).toBeTruthy())
    act(() => m.term(ids.agent)!.onData(0, '$ pnpm build\r\n'))
    expect(written).toContain('$ pnpm build\r\n')
    act(() => onDataFn!('rm -rf /\r'))
    expect(m.termSent).toEqual([])
    expect(screen.queryByRole('button', { name: 'Take over' })).toBeNull()
    expect(m.callsOf('terminal.take')).toHaveLength(0)
  })

  it('a revoked or expired link says so and shows nothing', async () => {
    const m = mockClient({
      'share.self': () => {
        throw new PrincipiaError('revoked', 'this share was revoked')
      },
    })
    renderWith(m.client, <GuestView />)
    expect(await screen.findByText(/revoked or has expired/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Show terminal' })).toBeNull()
  })
})
