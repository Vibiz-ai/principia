import { PrincipiaError, withImages } from '@principia/protocol'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentDetail } from '../src/screens/AgentDetail.tsx'
import { Connections } from '../src/screens/Connections.tsx'
import { agent, approval, ids } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const page = <T,>(items: T[]) => ({ items, next: null })
const ID = 'img_0123456789abcdef0123.jpg'
const PATH = `/home/me/.principia/images/${ID}`
vi.mock('../src/screens/Terminal.tsx', () => ({ TerminalView: () => <div data-testid="terminal" /> }))

beforeEach(() => {
  vi.stubGlobal('createImageBitmap', async () => ({ width: 3000, height: 1000, close() {} }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect() {}, drawImage() {} } as never)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(`data:image/jpeg;base64,${'A'.repeat(100_000)}`)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function setup(over: Record<string, (a: any) => unknown> = {}) {
  return mockClient({
    'agent.get': () => agent({ state: 'idle' }),
    'agent.read': () => ({ items: [], lastSeq: -1 }),
    'agent.later.list': () => ({ items: [] }),
    'approval.list': () => page([]),
    'project.get': () => ({ id: ids.project, name: 'Principia' }),
    'terminal.get': () => ({ writer: null }),
    'image.upload': (a) => ({ path: a.part === a.parts - 1 ? PATH : null }),
    'image.get': () => ({ mime: 'image/jpeg', part: 0, parts: 1, data: 'QUJD' }),
    'agent.send': () => ({ agent: agent({ state: 'busy' }), delivery: 'delivered' }),
    ...over,
  })
}

describe('pictures', () => {
  it('uploads a pasted picture in parts, sends its path, and shows it instead of the path', async () => {
    const m = setup()
    const { container } = renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    const box = await screen.findByRole('textbox', { name: 'Message' })
    fireEvent.paste(box, { clipboardData: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } })
    await screen.findByRole('img', { name: 'Picture 1' })
    expect(m.callsOf('image.upload').map((c) => [c.args.part, c.args.parts, c.args.data.length])).toEqual([
      [0, 2, 96_000],
      [1, 2, 4_000],
    ])
    fireEvent.change(box, { target: { value: 'what is this?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(m.callsOf('agent.send')).toHaveLength(1))
    expect(m.callsOf('agent.send')[0]!.args.text).toBe(withImages('what is this?', [PATH]))
    expect((await screen.findByRole('img', { name: 'Picture you sent' })).getAttribute('src')).toBe('data:image/jpeg;base64,QUJD')
    expect(container.textContent).not.toContain('/home/me')
    expect(screen.queryByRole('list', { name: 'Pictures in this message' })).toBeNull()
  })

  it('says so when a picture cannot be added, and sends one without words', async () => {
    let ok = false
    const m = setup({
      'image.upload': () => {
        if (!ok) throw new PrincipiaError('too_large', 'no room')
        return { path: PATH }
      },
    })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    const input = await screen.findByLabelText('Pictures to send')
    const pick = () => fireEvent.change(input, { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } })
    pick()
    expect(await screen.findByText(/Picture not added/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)
    ok = true
    pick()
    await screen.findByRole('img', { name: 'Picture 1' })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(m.callsOf('agent.send')[0]?.args.text).toBe(withImages('', [PATH])))
  })
})

describe('terminal or chat', () => {
  it('opens a running chat in its terminal, with what needs you below it', async () => {
    localStorage.removeItem('principia.chatView')
    const m = setup({ 'agent.get': () => agent({ state: 'busy', procId: 'p1' }), 'approval.list': () => page([approval()]) })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    expect(await screen.findByTestId('terminal')).toBeTruthy()
    expect(await screen.findByRole('article', { name: /fix-bug wants to run Bash/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show chat' }))
    expect(screen.queryByTestId('terminal')).toBeNull()
  })

  it('shows the messages of a chat that is not running, and follows the setting', async () => {
    localStorage.removeItem('principia.chatView')
    const ended = setup({ 'agent.get': () => agent({ state: 'done', procId: null }) })
    const { unmount } = renderWith(ended.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByText('No messages yet.')
    expect(screen.queryByTestId('terminal')).toBeNull()
    unmount()

    const c = renderWith(setup().client, <Connections />)
    const group = within(await screen.findByRole('radiogroup', { name: 'Chats open as' }))
    expect(group.getByRole('radio', { name: 'Terminal' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(group.getByRole('radio', { name: 'Chat' }))
    expect(group.getByRole('radio', { name: 'Chat' }).getAttribute('aria-checked')).toBe('true')
    c.unmount()
    renderWith(setup({ 'agent.get': () => agent({ state: 'busy', procId: 'p1' }) }).client, <AgentDetail agentId={ids.agent} />)
    await screen.findByRole('button', { name: 'Show terminal' })
    expect(screen.queryByTestId('terminal')).toBeNull()
  })
})
