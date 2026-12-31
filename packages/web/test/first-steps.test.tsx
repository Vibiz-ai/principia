// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { NewChat } from '../src/screens/NewChat.tsx'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const T = '2026-12-31T10:00:00.000Z'
const claude = (loggedIn: boolean) => ({ tool: 'claude', installed: true, loggedIn, who: null, expiresAt: null, detail: null })
const project = { id: 'prj_01MA7QZZN9QPAYZ8HKRX7F40XG', name: 'site', slug: 'site', repoPath: '/p', repoUrl: null, defaultBranch: 'main', envKeys: [], notesPath: '/n', createdAt: T, archivedAt: null }

describe('a new VM', () => {
  it('says what is missing where the message is written, and logs in to Claude right there', async () => {
    const go = vi.fn()
    const m = mockClient({
      'project.list': () => ({ items: [] }),
      'account.list': () => ({ items: [claude(false)] }),
      'account.login.start': () => ({ id: 'lgn_01MA7QZZN9QPAYZ8HKRX7F40XG', tool: 'claude', state: 'waiting', url: 'https://claude.ai/oauth/authorize', code: null, needsCode: true, output: '', startedAt: T, endedAt: null }),
    })
    renderWith(m.client, <NewChat go={go} />)
    const steps = await screen.findByRole('region', { name: 'Before the first chat' })
    fireEvent.click(within(steps).getByRole('button', { name: 'Add project' }))
    expect(go).toHaveBeenCalledWith('projects')
    fireEvent.click(within(steps).getByRole('button', { name: 'Log in' }))
    await waitFor(() => expect(m.callsOf('account.login.start')[0]?.args).toEqual({ tool: 'claude' }))
    expect(await within(steps).findByRole('link')).toHaveProperty('href', 'https://claude.ai/oauth/authorize')
  })

  it('is not in the way once both are there', async () => {
    const m = mockClient({ 'project.list': () => ({ items: [project] }), 'account.list': () => ({ items: [claude(true)] }) })
    renderWith(m.client, <NewChat go={() => {}} />)
    await screen.findByText('or add another project')
    await waitFor(() => expect(m.callsOf('account.list').length).toBe(1))
    expect(screen.queryByRole('region', { name: 'Before the first chat' })).toBeNull()
  })
})
