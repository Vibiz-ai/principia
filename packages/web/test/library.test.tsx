import { newId, type LibraryItem } from '@principia/protocol'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Library } from '../src/screens/Library.tsx'
import { ids, project } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

const other = { ...project, id: newId('project'), name: 'Site', slug: 'site' }
const today = new Date()
today.setHours(9, 5, 0, 0)
const yesterday = new Date(today.getTime() - 86_400_000)
const a2 = newId('agent')
const a3 = newId('agent')
const base = (agentId: string, name: string, at: Date, projectId = ids.project) => ({ agentId, agentName: name, projectId, state: 'done' as const, at: at.toISOString() })

const page1: LibraryItem[] = [
  { kind: 'report', ...base(ids.agent, 'fix-bug', today), text: 'Fixed the login bug.\nAdded a test.\nOpened a PR.\nLine four', branch: 'principia/fix-login' },
  { kind: 'link', ...base(ids.agent, 'fix-bug', today), url: 'https://github.com/acme/app/pull/42', title: 'PR #42 · acme/app' },
  { kind: 'report', ...base(a2, 'digest', yesterday, other.id), text: 'Wrote the digest', branch: null },
]
const page2: LibraryItem[] = [{ kind: 'report', ...base(a3, 'older-job', yesterday), text: 'Older work', branch: null }]

describe('Library', () => {
  it('lists reports by day with link chips, opens chats, filters by project and loads more', async () => {
    const m = mockClient({
      'project.list': () => ({ items: [project, other] }),
      'library.list': (a) => {
        if (a.before) return { items: page2, next: null }
        if (a.projectId) return { items: page1.filter((i) => i.projectId === a.projectId), next: null }
        return { items: page1, next: 'cursor-1' }
      },
    })
    renderWith(m.client, <Library />)
    expect(await screen.findByRole('heading', { name: 'Library' })).toBeTruthy()
    const todaySec = await screen.findByRole('region', { name: 'Today' })
    expect(within(todaySec).getByRole('link', { name: /fix-bug/ }).getAttribute('href')).toBe(`#/agents/${ids.agent}`)
    expect(within(todaySec).getByText(/Fixed the login bug\.\s+Added a test\.\s+Opened a PR\./)).toBeTruthy()
    expect(within(todaySec).queryByText(/Line four/)).toBeNull()
    expect(within(todaySec).getByText(/principia\/fix-login/)).toBeTruthy()
    const chip = within(todaySec).getByRole('link', { name: 'PR #42 · acme/app' })
    expect(chip.getAttribute('href')).toBe('https://github.com/acme/app/pull/42')
    expect(chip.getAttribute('target')).toBe('_blank')
    expect(within(screen.getByRole('region', { name: 'Yesterday' })).getByText('Wrote the digest')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Older work')).toBeTruthy()
    expect(m.callsOf('library.list').at(-1)!.args).toMatchObject({ before: 'cursor-1' })
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
    // one section per day even across pages
    expect(screen.getAllByRole('region', { name: 'Yesterday' })).toHaveLength(1)

    fireEvent.click(screen.getByRole('radio', { name: 'Site' }))
    await waitFor(() => expect(screen.queryByText('fix-bug')).toBeNull())
    expect(screen.getByText('Wrote the digest')).toBeTruthy()
    expect(screen.queryByText('Older work')).toBeNull()
    expect(m.callsOf('library.list').at(-1)!.args).toMatchObject({ projectId: other.id })
  })

  it('says when there is nothing yet', async () => {
    const m = mockClient({ 'project.list': () => ({ items: [project] }), 'library.list': () => ({ items: [], next: null }) })
    renderWith(m.client, <Library />)
    expect(await screen.findByText(/Nothing yet/)).toBeTruthy()
  })
})
