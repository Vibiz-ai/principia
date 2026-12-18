import { PrincipiaError } from '@principia/protocol'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Inbox } from '../src/screens/Inbox.tsx'
import { approval, ids, inboxItem, queueOk } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const page = <T,>(items: T[]) => ({ items, next: null })

describe('Inbox', () => {
  it('shows pending approvals and approves with one tap and an idempotency key', async () => {
    let pending = [approval()]
    const m = mockClient({
      'approval.list': () => page(pending),
      'inbox.list': () => page([inboxItem({ id: ids.inbox2, kind: 'approval', approvalId: ids.approval, title: 'dup' }), inboxItem()]),
      'queue.status': () => queueOk,
      'approval.decide': (a) => {
        pending = []
        return approval({ status: a.decision === 'approve' ? 'approved' : 'denied', decidedAt: '2026-12-18T09:01:00.000Z' })
      },
    })
    renderWith(m.client, <Inbox />)
    const card = await screen.findByRole('article', { name: 'fix-bug wants to run Bash' })
    expect(within(card).getByText('rm -rf node_modules && pnpm install')).toBeTruthy()
    // the approval's own inbox item is not shown twice
    expect(screen.queryByText('dup')).toBeNull()
    expect(screen.getByRole('article', { name: 'fix-bug asks a question' })).toBeTruthy()

    const approve = within(card).getByRole('button', { name: 'Approve' })
    fireEvent.click(approve)
    fireEvent.click(approve) // double tap
    await waitFor(() => expect(screen.queryByRole('article', { name: 'fix-bug wants to run Bash' })).toBeNull())
    const decides = m.callsOf('approval.decide')
    expect(decides).toHaveLength(1)
    expect(decides[0]!.args).toEqual({ approvalId: ids.approval, decision: 'approve' })
    expect(decides[0]!.key).toMatch(/^web:/)
  })

  it('reuses the same idempotency key when a decision is retried after a dropped connection', async () => {
    let fail = true
    const m = mockClient({
      'approval.list': () => page([approval()]),
      'inbox.list': () => page([]),
      'queue.status': () => queueOk,
      'approval.decide': () => {
        if (fail) {
          fail = false
          throw new PrincipiaError('unavailable', 'principiad is not reachable')
        }
        return approval({ status: 'denied' })
      },
    })
    renderWith(m.client, <Inbox />)
    const deny = await screen.findByRole('button', { name: 'Deny' })
    fireEvent.click(deny)
    await screen.findByText('principiad is not reachable')
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(m.callsOf('approval.decide')).toHaveLength(2))
    const [a, b] = m.callsOf('approval.decide')
    expect(a!.key).toBe(b!.key)
  })

  it('does not approve risky actions from the web (Face ID on the phone), but can deny them', async () => {
    const m = mockClient({
      'approval.list': () => page([approval({ kind: 'risky_action', risky: true, title: 'Send invoice email', cmd: 'routine.delete' })]),
      'inbox.list': () => page([]),
      'queue.status': () => queueOk,
    })
    renderWith(m.client, <Inbox />)
    const card = await screen.findByRole('article', { name: 'Send invoice email' })
    const btn = within(card).getByRole('button', { name: 'Approve on phone' }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect((within(card).getByRole('button', { name: 'Deny' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows a peer request in full, marked untrusted', async () => {
    const text = 'Line one\n'.repeat(200) + 'LAST LINE'
    const m = mockClient({
      'approval.list': () => page([approval({ kind: 'peer_request', title: 'Ana asks researcher', detail: text, contactId: ids.contact })]),
      'inbox.list': () => page([]),
      'queue.status': () => queueOk,
    })
    renderWith(m.client, <Inbox />)
    const card = await screen.findByRole('article', { name: 'Ana asks researcher' })
    expect(within(card).getByText(/Untrusted text/)).toBeTruthy()
    expect(card.querySelector('pre')!.textContent).toBe(text)
  })

  it('resolves an item, shows a paused queue and refetches on events', async () => {
    let items = [inboxItem()]
    let paused = true
    const m = mockClient({
      'approval.list': () => page([]),
      'inbox.list': () => page(items),
      'queue.status': () => (paused ? { ...queueOk, paused: true, reason: 'usage_limit', resumeAt: '2026-12-18T14:00:00.000Z' } : queueOk),
      'inbox.resolve': () => {
        const done = { ...items[0]!, resolvedAt: '2026-12-18T09:02:00.000Z' }
        items = []
        return done
      },
      'queue.resume': () => {
        paused = false
        return queueOk
      },
    })
    renderWith(m.client, <Inbox />)
    expect(await screen.findByText(/Queue paused \(usage limit\)/)).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }))
    await screen.findByText('Inbox zero.')
    expect(m.callsOf('inbox.resolve')[0]!.args).toEqual({ itemId: ids.inbox })

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(screen.queryByText(/Queue paused/)).toBeNull())

    items = [inboxItem({ id: ids.inbox2, title: 'Login expired', kind: 'login_expired', agentId: null })]
    m.emit({ type: 'inbox.created', item: items[0]! })
    expect(await screen.findByRole('article', { name: 'Login expired' })).toBeTruthy()
  })
})
