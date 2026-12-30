import { newId, PrincipiaError, type TranscriptItem } from '@principia/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AgentDetail } from '../src/screens/AgentDetail.tsx'
import { agent, approval, ids, project, routine } from './fixtures.ts'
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
// jsdom has no canvas: the crop/resize is the browser's; the screen's part is sending what it returns
const AVATAR = 'data:image/jpeg;base64,QUJD'
vi.mock('../src/screens/avatar.ts', () => ({ fileToAvatar: async () => AVATAR }))

const T = '2026-12-18T09:00:00.000Z'
const tr = (seq: number, role: TranscriptItem['role'], text: string, toolName: string | null = null): TranscriptItem => ({ seq, at: T, role, text, toolName })

function setup(over: Record<string, (a: any) => unknown> = {}) {
  let transcript = [tr(0, 'user', 'Fix the login bug'), tr(1, 'tool_use', 'grep -r login', 'Bash'), tr(2, 'tool_result', 'src/auth.ts: login()'), tr(3, 'assistant', 'Found it in auth.ts')]
  let current = agent({ state: 'idle' })
  let pending = [] as ReturnType<typeof approval>[]
  const m = mockClient({
    'agent.get': () => current,
    'agent.read': (a) => ({ items: transcript.filter((t) => t.seq > a.after), lastSeq: transcript.length - 1 }),
    'agent.send': (a) => {
      transcript = [...transcript, tr(transcript.length, 'user', a.text)]
      return { agent: (current = agent({ state: 'busy' })), delivery: 'delivered' }
    },
    'agent.update': (a) => (current = agent({ ...current, ...(a.name ? { name: a.name } : {}), ...(a.avatar !== undefined ? { avatar: a.avatar } : {}) })),
    'terminal.take': (a) => ({ agentId: ids.agent, writer: `conn:${a.connId}` }),
    'terminal.get': () => ({ agentId: ids.agent, writer: null, size: { cols: 120, rows: 40 } }),
    'agent.stop': () => (current = agent({ state: 'done', stateReason: 'stopped', endedAt: T })),
    'approval.list': () => ({ items: pending, next: null }),
    'approval.decide': (a) => {
      pending = []
      return approval({ status: a.decision === 'approve' ? 'approved' : 'denied' })
    },
    'project.get': () => project,
    'agent.later.list': () => ({ items: [] }),
    ...over,
  })
  return { m, push: (t: TranscriptItem) => (transcript = [...transcript, t]), setPending: (p: ReturnType<typeof approval>[]) => (pending = p) }
}

describe('Agent chat', () => {
  it('shows the thread with tool steps folded into one line, and fetches new items on agent.transcript', async () => {
    const { m, push } = setup()
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    expect(await screen.findByText('Fix the login bug')).toBeTruthy()
    expect(screen.getByText('Found it in auth.ts')).toBeTruthy()
    expect(await screen.findByRole('heading', { name: 'fix-bug' })).toBeTruthy()
    expect(await screen.findByText(/· claude/)).toBeTruthy()

    // the two tool items are one line until opened
    const steps = screen.getByRole('button', { name: /1 command/ })
    expect(steps.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText(/grep -r login/)).toBeNull()
    fireEvent.click(steps)
    expect(screen.getByText('Bash grep -r login')).toBeTruthy()

    push(tr(4, 'assistant', 'Tests pass now'))
    act(() => m.emit({ type: 'agent.transcript', agentId: ids.agent, lastSeq: 4 }))
    expect(await screen.findByText('Tests pass now')).toBeTruthy()
    expect(m.callsOf('agent.read').at(-1)!.args.after).toBe(3)
  })

  it('shows a sent message at once and sends each message with its own idempotency key', async () => {
    const { m } = setup()
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByText('Fix the login bug')
    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Also add a test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect((box as HTMLTextAreaElement).value).toBe('')
    expect(screen.getByText('Also add a test')).toBeTruthy()
    expect(await screen.findByText('Sent')).toBeTruthy()
    // working now: the round button stops it while the box is empty
    expect(await screen.findByRole('button', { name: 'Stop the agent' })).toBeTruthy()
    fireEvent.change(box, { target: { value: 'Thanks' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(m.callsOf('agent.send')).toHaveLength(2))
    const [a, b] = m.callsOf('agent.send')
    expect(a!.args).toEqual({ agentId: ids.agent, text: 'Also add a test' })
    expect(a!.key).toMatch(/^web:/)
    expect(a!.key).not.toBe(b!.key)
    expect(screen.getAllByText('Working').length).toBeGreaterThan(0)
  })

  it('a message that did not go out says so and is sent again with the same key', async () => {
    let fail = true
    const { m } = setup({
      'agent.send': () => {
        if (fail) {
          fail = false
          throw new PrincipiaError('unavailable', 'principiad is not reachable')
        }
        return { agent: agent({ state: 'busy' }), delivery: 'queued' }
      },
    })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByText('Fix the login bug')
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'Deploy it' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText(/Not sent/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Queued · goes in when its turn ends')).toBeTruthy()
    const [a, b] = m.callsOf('agent.send')
    expect(a!.key).toBe(b!.key)
  })

  it('shows its approval inline; a note turns Deny into "Deny and send"', async () => {
    const { m, setPending } = setup()
    setPending([approval({ cmd: 'Bash', args: { command: 'rm -rf node_modules' } })])
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    const card = await screen.findByRole('article', { name: 'fix-bug wants to run Bash' })
    fireEvent.change(within(card).getByRole('textbox', { name: 'Note for the agent' }), { target: { value: 'use pnpm prune instead' } })
    fireEvent.click(within(card).getByRole('button', { name: 'Deny and send' }))
    await waitFor(() => expect(screen.queryByRole('article', { name: 'fix-bug wants to run Bash' })).toBeNull())
    expect(m.callsOf('approval.decide')[0]!.args).toEqual({ approvalId: ids.approval, decision: 'deny', note: 'use pnpm prune instead' })
  })

  it('stops and resumes', async () => {
    const { m } = setup({ 'agent.resume': () => agent({ state: 'busy' }) })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }))
    await screen.findByRole('button', { name: 'Stop' })
    expect(m.callsOf('agent.stop')[0]!.args).toEqual({ agentId: ids.agent })
    expect(m.callsOf('agent.resume')).toHaveLength(1)
  })

  it('renames the chat and sets its picture', async () => {
    const { m } = setup()
    const { container } = renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    // the name itself, or the menu
    fireEvent.click(await screen.findByTitle('Rename'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Chat options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const name = screen.getByRole('textbox', { name: 'Chat name' })
    fireEvent.change(name, { target: { value: 'login-fix' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('heading', { name: 'login-fix' })).toBeTruthy()
    expect(m.callsOf('agent.update')[0]!.args).toEqual({ agentId: ids.agent, name: 'login-fix' })

    const file = new File(['x'], 'me.png', { type: 'image/png' })
    fireEvent.change(screen.getByLabelText('Picture for this chat'), { target: { files: [file] } })
    await waitFor(() => expect(m.callsOf('agent.update')).toHaveLength(2))
    expect(m.callsOf('agent.update')[1]!.args).toEqual({ agentId: ids.agent, avatar: AVATAR })
    await waitFor(() => expect(container.querySelector('.chat-head img')?.getAttribute('src')).toBe(AVATAR))
  })

  it('shows the live terminal; input goes through only after taking over, and stops when someone else takes it', async () => {
    // a window in the back does not take the terminal by itself
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    written.length = 0
    const { m } = setup()
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByText('Fix the login bug')
    fireEvent.click(screen.getByRole('button', { name: 'Show terminal' }))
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
    expect(screen.getByText(/Open on another device/)).toBeTruthy()
    act(() => onDataFn!('z'))
    expect(m.termSent.filter((s) => s.kind === 'input')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Show chat' }))
    expect(await screen.findByText('Fix the login bug')).toBeTruthy()
  })
})

describe('Agent chat: pin, send later, repeat', () => {
  it('pins and unpins from the chat menu', async () => {
    let pinnedAt: string | null = null
    const { m } = setup({ 'agent.pin': (a) => agent({ state: 'idle', pinnedAt: (pinnedAt = a.pinned ? T : null) }) })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByRole('heading', { name: 'fix-bug' })
    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin' }))
    await waitFor(() => expect(m.callsOf('agent.pin')).toHaveLength(1))
    expect(m.callsOf('agent.pin')[0]!.args).toEqual({ agentId: ids.agent, pinned: true })
    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Unpin' }))
    await waitFor(() => expect(m.callsOf('agent.pin')).toHaveLength(2))
    expect(m.callsOf('agent.pin')[1]!.args.pinned).toBe(false)
    expect(pinnedAt).toBeNull()
  })

  it('sends a message later from the clock next to Send, shows it pending and cancels it', async () => {
    const laterId = newId('later')
    let laters: any[] = []
    const { m } = setup({
      'agent.later.list': () => ({ items: laters }),
      'agent.later': (a) => {
        laters = [{ id: laterId, agentId: a.agentId, text: a.text, at: a.at, status: 'pending', delivery: null, error: null, createdAt: T, doneAt: null }]
        return laters[0]
      },
      'agent.later.cancel': () => {
        const out = { ...laters[0], status: 'canceled', doneAt: T }
        laters = []
        return out
      },
    })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByText('Fix the login bug')
    expect(screen.queryByRole('button', { name: 'Send later' })).toBeNull()
    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Check the deploy' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send later' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Tomorrow 9:00' }))
    await waitFor(() => expect(m.callsOf('agent.later')).toHaveLength(1))
    const call = m.callsOf('agent.later')[0]!
    const at = new Date(call.args.at)
    expect([at.getHours(), at.getMinutes()]).toEqual([9, 0])
    expect(call.args.text).toBe('Check the deploy')
    expect(call.key).toMatch(/^web:/)
    expect((box as HTMLTextAreaElement).value).toBe('')
    expect(m.callsOf('agent.send')).toHaveLength(0)
    expect(await screen.findByText(/Later · Tomorrow 9:00/)).toBeTruthy()
    expect(screen.getByText('Check the deploy')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the message for Tomorrow 9:00' }))
    await waitFor(() => expect(screen.queryByText('Check the deploy')).toBeNull())
    expect(m.callsOf('agent.later.cancel')[0]!.args).toEqual({ laterId })
  })

  it('Repeat… turns the chat into a routine with its first message, project, CLI and mode', async () => {
    const { m } = setup({
      'agent.get': () => agent({ state: 'done', endedAt: T, permissionMode: 'auto', model: 'opus' }),
      'routine.preview': () => ({ times: ['2026-12-21T08:00:00.000Z'] }),
      'routine.create': (a) => routine({ name: a.name, prompt: a.prompt, trigger: a.trigger }),
    })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByText('Fix the login bug')
    fireEvent.click(await screen.findByRole('button', { name: 'Chat options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Repeat…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Repeat this chat' })
    expect((within(dialog).getByRole('textbox', { name: 'Prompt' }) as HTMLTextAreaElement).value).toBe('Fix the login bug')
    expect(within(dialog).getByText(/Auto permissions/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Weekly' }))
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Day' }), { target: { value: '1' } })
    fireEvent.change(within(dialog).getByLabelText('Time'), { target: { value: '07:30' } })
    expect(within(dialog).getByText('Every Monday at 7:30')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create routine' }))
    await waitFor(() => expect(m.callsOf('routine.create')).toHaveLength(1))
    expect(m.callsOf('routine.create')[0]!.args).toMatchObject({
      projectId: ids.project,
      name: 'fix-bug',
      prompt: 'Fix the login bug',
      trigger: { kind: 'cron', cron: '30 7 * * 1', tz: Intl.DateTimeFormat().resolvedOptions().timeZone },
      cli: 'claude',
      model: 'opus',
      permissionMode: 'auto',
      worktree: false,
    })
    await waitFor(() => expect(globalThis.location.hash).toBe('#/schedule'))
  })
})


describe('a chat opened while the VM is out of reach', () => {
  it('loads by itself once the connection is back', async () => {
    let up = false
    const down = () => {
      throw new PrincipiaError('unavailable', "Can't reach your VM right now (the VM is offline)")
    }
    const { m } = setup({
      'agent.get': () => (up ? agent({ state: 'idle' }) : down()),
      'agent.read': (a) => (up ? { items: [tr(0, 'assistant', 'Back again')].filter((t) => t.seq > a.after), lastSeq: 0 } : down()),
    })
    m.connection('connecting')
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByText(/Can't reach your VM/)
    up = true
    act(() => m.connection('open'))
    await screen.findByText('Back again')
    expect(screen.queryByText(/Can't reach your VM/)).toBeNull()
  })
})
