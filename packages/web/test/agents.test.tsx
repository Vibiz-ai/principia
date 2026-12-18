import type { TranscriptItem } from '@principia/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AgentDetail } from '../src/screens/AgentDetail.tsx'
import { Agents } from '../src/screens/Agents.tsx'
import { agent, ids, project } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

// xterm needs a real canvas; the terminal is tested through the stream it drives
const written: string[] = []
let onDataFn: ((d: string) => void) | null = null
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 100
    rows = 30
    loadAddon() {}
    open() {}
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
const tr = (seq: number, role: TranscriptItem['role'], text: string, toolName: string | null = null): TranscriptItem => ({ seq, at: T, role, text, toolName })

describe('Agents list', () => {
  it('lists agents with their state and updates live from events', async () => {
    const m = mockClient({
      'agent.list': () => ({ items: [agent(), agent({ id: ids.agent2, name: 'old-job', state: 'done', endedAt: T })], next: null }),
      'project.list': () => ({ items: [project] }),
    })
    renderWith(m.client, <Agents />)
    const row = (await screen.findByText('fix-bug')).closest('a')!
    expect(row.getAttribute('href')).toBe(`#/agents/${ids.agent}`)
    expect(within(row).getByText('working')).toBeTruthy()
    expect(await within(row).findByText(/Principia · claude/)).toBeTruthy()
    expect(screen.getByText('Ended')).toBeTruthy()

    act(() => m.emit({ type: 'agent.updated', agent: agent({ state: 'needs_permission', stateDetail: 'Bash: pnpm test' }) }))
    expect(within(row).getByText('needs permission')).toBeTruthy()
    expect(within(row).getByText('Bash: pnpm test')).toBeTruthy()
  })
})

describe('Agent detail', () => {
  function setup() {
    let transcript = [tr(0, 'user', 'Fix the login bug'), tr(1, 'tool_use', 'grep -r login', 'Bash'), tr(2, 'assistant', 'Found it in auth.ts')]
    const m = mockClient({
      'agent.get': () => agent({ state: 'idle' }),
      'agent.read': (a) => {
        const items = transcript.filter((t) => t.seq > a.after)
        return { items, lastSeq: transcript.length - 1 }
      },
      'agent.send': (a) => {
        transcript = [...transcript, tr(transcript.length, 'user', a.text)]
        return { agent: agent({ state: 'busy' }), delivery: 'delivered' }
      },
      'terminal.take': (a) => ({ agentId: ids.agent, writer: `conn:${a.connId}` }),
      'terminal.get': () => ({ agentId: ids.agent, writer: null, size: { cols: 120, rows: 40 } }),
      'agent.stop': () => agent({ state: 'done', stateReason: 'stopped', endedAt: T }),
    })
    return { m, push: (t: TranscriptItem) => (transcript = [...transcript, t]) }
  }

  it('shows the transcript chat-style and fetches new items on agent.transcript', async () => {
    const { m, push } = setup()
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    expect(await screen.findByText('Fix the login bug')).toBeTruthy()
    expect(screen.getByText('Found it in auth.ts')).toBeTruthy()
    expect(screen.getByText(/Bash/)).toBeTruthy()

    push(tr(3, 'assistant', 'Tests pass now'))
    act(() => m.emit({ type: 'agent.transcript', agentId: ids.agent, lastSeq: 3 }))
    expect(await screen.findByText('Tests pass now')).toBeTruthy()
    const reads = m.callsOf('agent.read')
    expect(reads.at(-1)!.args.after).toBe(2)
  })

  it('sends a message with one idempotency key per message', async () => {
    const { m } = setup()
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByText('Fix the login bug')
    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Also add a test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(''))
    fireEvent.change(box, { target: { value: 'Thanks' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(m.callsOf('agent.send')).toHaveLength(2))
    const [a, b] = m.callsOf('agent.send')
    expect(a!.args).toEqual({ agentId: ids.agent, text: 'Also add a test' })
    expect(a!.key).not.toBe(b!.key)
    expect(await screen.findByText('working')).toBeTruthy()
  })

  it('stops an agent', async () => {
    const { m } = setup()
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    expect(await screen.findByRole('button', { name: 'Resume' })).toBeTruthy()
    expect(m.callsOf('agent.stop')[0]!.args).toEqual({ agentId: ids.agent })
  })

  it('shows the live terminal; input goes through only after taking over, and stops when someone else takes it', async () => {
    written.length = 0
    const { m } = setup()
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByText('Fix the login bug')
    fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }))
    const term = await screen.findByTestId('terminal')
    expect(term.getAttribute('data-writer')).toBe('no')
    await waitFor(() => expect(m.term(ids.agent)).toBeTruthy())

    act(() => m.term(ids.agent)!.onData(0, '$ pnpm test\r\n'))
    expect(written).toContain('$ pnpm test\r\n')

    // a viewer's keystrokes are not sent
    act(() => onDataFn!('x'))
    expect(m.termSent.filter((s) => s.kind === 'input')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Take over' }))
    await waitFor(() => expect(term.getAttribute('data-writer')).toBe('yes'))
    expect(m.callsOf('terminal.take')[0]!.key).toMatch(/^web:/)
    expect(m.callsOf('terminal.take')[0]!.args).toEqual({ agentId: ids.agent, connId: 'conn_me' })
    act(() => onDataFn!('y'))
    expect(m.termSent).toContainEqual({ agentId: ids.agent, kind: 'input', data: 'y' })
    expect(m.termSent.some((s) => s.kind === 'resize')).toBe(true)

    act(() => m.emit({ type: 'terminal.writer', agentId: ids.agent, writer: 'conn:c_phone', deviceId: ids.device }))
    await waitFor(() => expect(term.getAttribute('data-writer')).toBe('no'))
    expect(screen.getByText(/Someone else is the writer/)).toBeTruthy()
    act(() => onDataFn!('z'))
    expect(m.termSent.filter((s) => s.kind === 'input')).toHaveLength(1)
  })
})
