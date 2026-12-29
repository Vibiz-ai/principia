import { newId, PrincipiaError } from '@principia/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Chats } from '../src/screens/Chats.tsx'
import { agent, approval, ids, inboxItem, project, queueOk } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const page = <T,>(items: T[]) => ({ items, next: null })
const T = '2026-12-18T09:00:00.000Z'

function base(over: Record<string, (a: any) => unknown> = {}) {
  return mockClient({
    'approval.list': () => page([]),
    'inbox.list': () => page([]),
    'agent.list': () => page([agent()]),
    'project.list': () => ({ items: [project] }),
    'queue.status': () => queueOk,
    'inbox.read': (a) => ({ updated: a.itemIds.length }),
    ...over,
  })
}

describe('Chats: needs you', () => {
  it('lists a pending approval once with an Approve chip that decides with one idempotency key', async () => {
    let pending = [approval()]
    const m = base({
      'approval.list': () => page(pending),
      'inbox.list': () => page([inboxItem({ id: ids.inbox2, kind: 'approval', approvalId: ids.approval, title: 'dup' }), inboxItem()]),
      'approval.decide': (a) => {
        pending = []
        return approval({ status: a.decision === 'approve' ? 'approved' : 'denied', decidedAt: '2026-12-18T09:01:00.000Z' })
      },
    })
    renderWith(m.client, <Chats />)
    expect(await screen.findByRole('heading', { name: 'Needs you · 2' })).toBeTruthy()
    // the approval's own inbox item is not shown twice
    expect(screen.queryByText('dup')).toBeNull()
    // the question has an Answer chip that opens its chat
    expect(screen.getByRole('link', { name: 'Answer: fix-bug asks a question' }).getAttribute('href')).toBe(`#/agents/${ids.agent}`)

    const chip = screen.getByRole('button', { name: 'Approve: fix-bug wants to run Bash' })
    fireEvent.click(chip)
    fireEvent.click(chip) // double click
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve: fix-bug wants to run Bash' })).toBeNull())
    const decides = m.callsOf('approval.decide')
    expect(decides).toHaveLength(1)
    expect(decides[0]!.args).toEqual({ approvalId: ids.approval, decision: 'approve' })
    expect(decides[0]!.key).toMatch(/^web:/)
  })

  it('opens an approval in full; a retried Deny reuses its idempotency key', async () => {
    let fail = true
    const m = base({
      'approval.list': () => page([approval()]),
      'approval.decide': () => {
        if (fail) {
          fail = false
          throw new PrincipiaError('unavailable', 'principiad is not reachable')
        }
        return approval({ status: 'denied' })
      },
    })
    renderWith(m.client, <Chats />)
    const open = await screen.findByRole('button', { name: /fix-bug wants to run Bash/, expanded: false })
    fireEvent.click(open)
    const card = screen.getByRole('article', { name: 'fix-bug wants to run Bash' })
    expect(within(card).getByText('rm -rf node_modules && pnpm install')).toBeTruthy()
    fireEvent.click(within(card).getByRole('button', { name: 'Deny' }))
    await within(card).findByText('principiad is not reachable')
    fireEvent.click(within(card).getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(m.callsOf('approval.decide')).toHaveLength(2))
    const [a, b] = m.callsOf('approval.decide')
    expect(a!.key).toBe(b!.key)
  })

  it('does not approve risky actions from the web (Face ID on the phone), but can deny them', async () => {
    const m = base({ 'approval.list': () => page([approval({ kind: 'risky_action', risky: true, title: 'Send invoice email', cmd: 'routine.delete' })]) })
    renderWith(m.client, <Chats />)
    const chip = (await screen.findByRole('button', { name: 'Approve on phone: Send invoice email' })) as HTMLButtonElement
    expect(chip.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /Send invoice email/, expanded: false }))
    const card = screen.getByRole('article', { name: 'Send invoice email' })
    expect((within(card).getByRole('button', { name: 'Approve on phone' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(card).getByRole('button', { name: 'Deny' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows a peer request in full, marked untrusted', async () => {
    const text = 'Line one\n'.repeat(200) + 'LAST LINE'
    const m = base({ 'approval.list': () => page([approval({ kind: 'peer_request', title: 'Ana asks researcher', detail: text, contactId: ids.contact, agentId: null })]) })
    renderWith(m.client, <Chats />)
    fireEvent.click(await screen.findByRole('button', { name: /Ana asks researcher/, expanded: false }))
    const card = screen.getByRole('article', { name: 'Ana asks researcher' })
    expect(within(card).getByText(/Untrusted text/)).toBeTruthy()
    expect(card.querySelector('pre.detail')!.textContent).toBe(text)
  })

  it('marks what it shows read, clears an item, shows a paused queue and refetches on events', async () => {
    let items = [inboxItem({ kind: 'stuck', title: 'fix-bug looks stuck' })]
    let paused = true
    const m = base({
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
    renderWith(m.client, <Chats />)
    expect(await screen.findByText(/Queue paused \(usage limit\)/)).toBeTruthy()
    await waitFor(() => expect(m.callsOf('inbox.read')[0]?.args).toEqual({ itemIds: [ids.inbox] }))
    expect(m.callsOf('inbox.read')[0]!.key).toMatch(/^web:/)

    fireEvent.click(await screen.findByRole('button', { name: 'Clear: fix-bug looks stuck' }))
    await waitFor(() => expect(screen.queryByText('fix-bug looks stuck')).toBeNull())
    expect(m.callsOf('inbox.resolve')[0]!.args).toEqual({ itemId: ids.inbox })

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(screen.queryByText(/Queue paused/)).toBeNull())

    items = [inboxItem({ id: ids.inbox2, title: 'Login expired', body: 'Claude Code needs a new login', kind: 'login_expired', agentId: null })]
    act(() => m.emit({ type: 'inbox.created', item: items[0]! }))
    expect(await screen.findByRole('button', { name: 'Clear: Login expired' })).toBeTruthy()
  })
})

describe('Chats: agents', () => {
  it('lists agents by status with the live step as preview, and updates from events', async () => {
    const m = base({
      'agent.list': () => page([agent({ stateDetail: 'Bash: pnpm test' }), agent({ id: ids.agent2, name: 'old-job', state: 'done', endedAt: T, report: 'Shipped the fix' })]),
    })
    renderWith(m.client, <Chats />)
    expect(await screen.findByRole('heading', { name: 'Working · 1' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Earlier' })).toBeTruthy()
    const row = (await screen.findByText('fix-bug')).closest('a')!
    expect(row.getAttribute('href')).toBe(`#/agents/${ids.agent}`)
    expect(within(row).getByText('Working')).toBeTruthy()
    expect(within(row).getByText('Bash: pnpm test')).toBeTruthy()
    expect(await within(row).findByText(/Principia/)).toBeTruthy()
    const old = screen.getByText('old-job').closest('a')!
    expect(within(old).getByText('Shipped the fix')).toBeTruthy()

    act(() => m.emit({ type: 'agent.updated', agent: agent({ state: 'needs_permission', stateDetail: 'wants to run Bash' }) }))
    const asking = within(screen.getByRole('region', { name: 'Needs you · 1' }))
    expect(asking.getByText('Needs your reply')).toBeTruthy()
    expect(asking.getByText('wants to run Bash')).toBeTruthy()

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'old' } })
    expect(screen.queryByText('fix-bug')).toBeNull()
    expect(screen.getByText('old-job')).toBeTruthy()
  })
})

describe('Chats: pinned', () => {
  it('shows pinned chats right after Needs you and before Working, without repeating them, even old ones', async () => {
    const pinnedOld = agent({ id: ids.agent2, name: 'old-pinned', state: 'done', endedAt: T, pinnedAt: T })
    const m = base({
      'inbox.list': () => page([inboxItem()]),
      'agent.list': (a) =>
        a.pinned
          ? page([pinnedOld, agent({ name: 'fix-bug', pinnedAt: '2026-12-18T10:00:00.000Z' })])
          : page([agent({ name: 'fix-bug', pinnedAt: '2026-12-18T10:00:00.000Z' }), agent({ id: newId('agent'), name: 'other-job' })]),
    })
    renderWith(m.client, <Chats />)
    expect(await screen.findByRole('heading', { name: 'Pinned · 2' })).toBeTruthy()
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings).toEqual(['Needs you · 1', 'Pinned · 2', 'Working · 1'])
    const pinned = screen.getByRole('region', { name: 'Pinned · 2' })
    // the most recently pinned first
    expect(within(pinned).getAllByRole('link').map((l) => l.textContent)).toEqual([expect.stringContaining('fix-bug'), expect.stringContaining('old-pinned')])
    const working = screen.getByRole('region', { name: 'Working · 1' })
    expect(within(working).getByText('other-job')).toBeTruthy()
    expect(within(working).queryByText('fix-bug')).toBeNull()
    expect(screen.getAllByText('old-pinned')).toHaveLength(1)
    expect(m.callsOf('agent.list').some((c) => c.args.pinned === true)).toBe(true)

    act(() => m.emit({ type: 'agent.updated', agent: agent({ name: 'fix-bug', pinnedAt: null }) }))
    expect(await screen.findByRole('heading', { name: 'Pinned · 1' })).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'Working · 2' })).getByText('fix-bug')).toBeTruthy()
  })
})

