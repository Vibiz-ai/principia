// @vitest-environment jsdom
/** What you send is on screen at once, however slow the VM is. */
import { reporter } from '@principia/link/reporter'
import { PrincipiaError, type TranscriptItem } from '@principia/protocol'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { ClientProvider } from '../src/lib/hooks.tsx'
import { AgentDetail } from '../src/screens/AgentDetail.tsx'
import { NewChat } from '../src/screens/NewChat.tsx'
import { agent, ids, project } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

function slowVm() {
  let transcript: TranscriptItem[] = []
  let launched!: (r: unknown) => void
  let refused!: (e: unknown) => void
  const m = mockClient({
    'project.list': () => ({ items: [project] }),
    'project.get': () => project,
    'account.list': () => ({ items: [] }),
    'agent.launch': () => new Promise((ok, no) => ((launched = ok), (refused = no))),
    'agent.send': () => new Promise(() => {}),
    'agent.get': () => agent({ state: 'busy' }),
    'agent.read': (a) => ({ items: transcript.filter((t) => t.seq > a.after), lastSeq: transcript.length - 1 }),
    'approval.list': () => ({ items: [], next: null }),
    'agent.later.list': () => ({ items: [] }),
    'client.report': () => ({ ok: true }),
  })
  const say = (role: 'user' | 'assistant', text: string) => {
    transcript = [...transcript, { seq: transcript.length, at: new Date().toISOString(), role, text, toolName: null }]
    act(() => m.emit({ type: 'agent.transcript', agentId: ids.agent, lastSeq: transcript.length - 1 }))
  }
  return { m, say, launched: (r: unknown) => launched(r), refused: (e: unknown) => refused(e) }
}
const type = async (label: string, text: string) => {
  const box = await screen.findByRole('textbox', { name: label })
  await waitFor(() => {
    fireEvent.change(box, { target: { value: text } })
    expect(screen.getByRole('button', { name: label === 'Task' ? 'Start' : 'Send' })).toHaveProperty('disabled', false)
  })
  fireEvent.keyDown(box, { key: 'Enter' })
}

describe('a message you send', () => {
  it('starts a new chat: on screen at once, still there when the chat opens, and once when the agent has it', async () => {
    const vm = slowVm()
    const go = vi.fn()
    const first = renderWith(vm.m.client, <NewChat go={go} />)
    await type('Task', 'Build the login page')
    // no waiting: the VM has not answered
    expect(screen.getByText('Build the login page')).toBeTruthy()
    expect(screen.getByText('Starting…')).toBeTruthy()
    expect(go).not.toHaveBeenCalled()

    await act(async () => vm.launched(agent({ state: 'busy' })))
    expect(go).toHaveBeenCalledWith(`agents/${ids.agent}`)
    first.unmount()
    renderWith(vm.m.client, <AgentDetail agentId={ids.agent} />)
    expect(screen.getByText('Build the login page')).toBeTruthy()
    await screen.findByText('Working…')
    expect(screen.queryByText('No messages yet.')).toBeNull()

    vm.say('user', 'Build the login page')
    await waitFor(() => expect(screen.queryByText('Sent')).toBeNull())
    expect(screen.getAllByText('Build the login page')).toHaveLength(1)
  })

  it('comes back to the box when the chat could not start', async () => {
    const vm = slowVm()
    renderWith(vm.m.client, <NewChat go={() => {}} />)
    await type('Task', 'Build it')
    await act(async () => vm.refused(new PrincipiaError('unavailable', 'the VM is offline')))
    expect(await screen.findByRole('textbox', { name: 'Task' })).toHaveProperty('value', 'Build it')
    expect(screen.getByText(/the VM is offline/)).toBeTruthy()
  })

  it('in an open chat: on screen at once, and still there after leaving and coming back', async () => {
    const vm = slowVm()
    const first = renderWith(vm.m.client, <AgentDetail agentId={ids.agent} />)
    await type('Message', 'Also add a test')
    expect(screen.getByText('Also add a test')).toBeTruthy()
    first.unmount()
    renderWith(vm.m.client, <AgentDetail agentId={ids.agent} />)
    expect(screen.getByText('Also add a test')).toBeTruthy()
  })
})

describe('reports', () => {
  it('tell the server about failed calls and crashes, never the message', async () => {
    const vm = slowVm()
    const ui = render(<ClientProvider client={vm.m.client}><App /></ClientProvider>)
    await reporter.watch('agent.send', async () => Promise.reject(new PrincipiaError('unavailable', 'no route'))).catch(() => undefined)
    await reporter.watch('agent.send', async () => Promise.reject(new PrincipiaError('unavailable', 'no route'))).catch(() => undefined)
    globalThis.dispatchEvent(new ErrorEvent('error', { message: 'x is undefined' }))
    await reporter.flush()
    const r = vm.m.callsOf('client.report').at(-1)!.args
    expect(r.app).toBe('web')
    expect(r.events).toContainEqual(expect.objectContaining({ kind: 'error', what: 'agent.send', detail: 'unavailable: no route', times: 2 }))
    expect(r.events).toContainEqual(expect.objectContaining({ kind: 'crash', what: 'x is undefined' }))
    ui.unmount()
  })
})
