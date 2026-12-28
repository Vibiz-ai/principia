import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentDetail } from '../src/screens/AgentDetail.tsx'
import { agent, ids, project } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const T = '2026-12-28T09:00:00.000Z'
const item = (seq: number, role: string, text: string) => ({ seq, at: T, role, text, toolName: null })

function setup(over: Record<string, (a: any) => unknown> = {}) {
  const items = [item(0, 'user', 'go')]
  const m = mockClient({
    'agent.get': () => agent({ state: 'busy', stateDetail: null }),
    'agent.read': (a) => ({ items: items.filter((i) => i.seq > a.after), lastSeq: items.length - 1 }),
    'approval.list': () => ({ items: [], next: null }),
    'agent.later.list': () => ({ items: [] }),
    'project.get': () => project,
    'terminal.get': (a) => ({ agentId: a.agentId, writer: null, size: null }),
    ...over,
  })
  return { m, items }
}

describe('a reply as it is written', () => {
  it('grows on screen, then becomes the transcript item without showing twice', async () => {
    const { m, items } = setup()
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await screen.findByText('Working…')
    const say = (text: string, final = false) => act(() => m.live({ agentId: ids.agent, messageId: 'm1', afterSeq: 0, text, final }))
    say('First **line**\n')
    expect(screen.getByText('line').tagName).toBe('STRONG')
    expect(screen.queryByText('Working…')).toBeNull()
    say('First **line**\n\nSecond', true)
    expect(screen.getByText('Second')).toBeTruthy()
    items.push(item(1, 'assistant', 'First **line**\n\nSecond'))
    act(() => m.emit({ type: 'agent.transcript', agentId: ids.agent as never, lastSeq: 1 }))
    await waitFor(() => expect(m.callsOf('agent.read').length).toBeGreaterThan(1))
    await waitFor(() => expect(screen.getAllByText('Second')).toHaveLength(1))
  })

  it('news during a load is loaded after it', async () => {
    let release: (() => void) | null = null
    let n = 0
    const { m } = setup({
      'agent.read': async (a) => {
        if (n++ === 0) {
          await new Promise<void>((r) => (release = r))
          return { items: [item(0, 'user', 'go')], lastSeq: 0 }
        }
        return { items: a.after < 1 ? [item(1, 'assistant', 'the last word')] : [], lastSeq: 1 }
      },
    })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    await waitFor(() => expect(release).toBeTruthy())
    act(() => m.emit({ type: 'agent.transcript', agentId: ids.agent as never, lastSeq: 1 }))
    act(() => release!())
    expect(await screen.findByText('the last word')).toBeTruthy()
  })
})

describe('voice messages', () => {
  afterEach(() => vi.unstubAllGlobals())
  function mic() {
    const track = { stop: vi.fn() }
    const stream = { getTracks: () => [track] }
    vi.stubGlobal('navigator', Object.assign(Object.create(globalThis.navigator), { mediaDevices: { getUserMedia: async () => stream } }))
    class Rec {
      static isTypeSupported = () => true
      state = 'inactive'
      mimeType = 'audio/webm;codecs=opus'
      stream = stream
      ondataavailable: ((e: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      start() {
        this.state = 'recording'
      }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob(['sound']) })
        this.onstop?.()
      }
    }
    vi.stubGlobal('MediaRecorder', Rec)
    return track
  }

  it('records, writes it down and leaves the text to read before sending', async () => {
    const track = mic()
    const { m } = setup({ 'voice.transcribe': () => ({ text: 'arreglá el streaming' }) })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    fireEvent.change(await screen.findByLabelText('Message'), { target: { value: 'Bro,' } })
    fireEvent.click(screen.getByRole('button', { name: 'Record a voice message' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop and turn into text' }))
    await waitFor(() => expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('Bro, arreglá el streaming'))
    expect(m.callsOf('voice.transcribe')[0]!.args).toMatchObject({ part: 0, parts: 1, mime: 'audio/webm' })
    expect(m.callsOf('agent.send')).toHaveLength(0)
    expect(track.stop).toHaveBeenCalled()
  })

  it('keeps the recording when it fails, to try again', async () => {
    mic()
    let n = 0
    const { m } = setup({
      'voice.transcribe': () => {
        if (n++ === 0) throw Object.assign(new Error('The voice note could not be turned into text right now.'), { code: 'conflict' })
        return { text: 'segunda vez' }
      },
    })
    renderWith(m.client, <AgentDetail agentId={ids.agent} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Record a voice message' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop and turn into text' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }, { timeout: 12_000 }))
    await waitFor(() => expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('segunda vez'))
  }, 15_000)
})
