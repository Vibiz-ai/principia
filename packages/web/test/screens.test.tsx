import { newId } from '@principia/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Projects } from '../src/screens/Projects.tsx'
import { Schedule } from '../src/screens/Schedule.tsx'
import { agent, ids, project, routine, run } from './fixtures.ts'
import { mockClient } from './mock.ts'
import { renderWith } from './setup.tsx'

describe('Projects', () => {
  it('lists projects with what runs in each and launches an agent, then opens it', async () => {
    const go = vi.fn()
    const m = mockClient({
      'project.list': () => ({ items: [project] }),
      'agent.list': () => ({ items: [agent()], next: null }),
      'routine.list': () => ({ items: [routine()] }),
      'agent.launch': () => agent({ name: 'readme' }),
    })
    renderWith(m.client, <Projects go={go} />)
    expect(await screen.findByRole('heading', { name: 'Principia' })).toBeTruthy()
    expect(await screen.findByText(/1 working · 1 routine · env: DATABASE_URL/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Task' }), { target: { value: 'Update the README' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'CLI' }), { target: { value: 'codex' } })
    fireEvent.click(screen.getByRole('button', { name: 'Launch' }))
    await waitFor(() => expect(go).toHaveBeenCalledWith(`agents/${ids.agent}`))
    const call = m.callsOf('agent.launch')[0]!
    expect(call.args).toEqual({ projectId: ids.project, prompt: 'Update the README', cli: 'codex' })
    expect(call.key).toMatch(/^web:/)
  })

  it('adds a project by picking a repo, from a server path, or empty', async () => {
    const repo = { fullName: 'octo/site', url: 'https://github.com/octo/site.git', description: 'The site', private: true, pushedAt: null, projectId: null }
    const m = mockClient({ 'project.list': () => ({ items: [] }), 'project.add': () => project, 'github.repos': () => ({ loggedIn: true, items: [repo] }) })
    renderWith(m.client, <Projects go={() => {}} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }))
    fireEvent.click(await screen.findByRole('button', { name: 'octo/site' }))
    await waitFor(() => expect(m.callsOf('project.add')).toHaveLength(1))
    expect(m.callsOf('project.add')[0]!.args).toEqual({ name: 'site', repoUrl: 'https://github.com/octo/site.git' })

    fireEvent.click(await screen.findByRole('button', { name: 'Add' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Search repos or name a project' }), { target: { value: '/srv/site' } })
    fireEvent.click(screen.getByRole('button', { name: 'Use folder /srv/site' }))
    await waitFor(() => expect(m.callsOf('project.add')).toHaveLength(2))
    expect(m.callsOf('project.add')[1]!.args).toEqual({ name: 'site', path: '/srv/site' })

    fireEvent.click(await screen.findByRole('button', { name: 'Add' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Search repos or name a project' }), { target: { value: 'Side idea' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start “Side idea” empty' }))
    await waitFor(() => expect(m.callsOf('project.add')).toHaveLength(3))
    expect(m.callsOf('project.add')[2]!.args).toEqual({ name: 'Side idea', empty: true })
  })
})

describe('Schedule', () => {
  it('shows what fires on a day with its last result, toggles, and runs now', async () => {
    const go = vi.fn()
    let r = routine()
    const paused = routine({ id: newId('routine'), name: 'Weekly cleanup', enabled: false, nextRunAt: null })
    const tomorrow = new Date()
    tomorrow.setHours(0, 0, 0, 0)
    tomorrow.setDate(tomorrow.getDate() + 1)
    const fire = new Date(tomorrow.getTime() + 9 * 3600_000).toISOString()
    const m = mockClient({
      'routine.list': () => ({ items: [r, paused] }),
      'project.list': () => ({ items: [project] }),
      'run.list': () => ({ items: [run()], next: null }),
      'routine.preview': () => ({ times: [fire] }),
      'routine.disable': () => (r = routine({ enabled: false, nextRunAt: null })),
      'routine.enable': () => (r = routine()),
      'routine.run': () => run({ id: newId('run'), status: 'queued', startedAt: null, endedAt: null }),
    })
    renderWith(m.client, <Schedule go={go} />)
    expect(await screen.findByRole('heading', { name: 'Schedule' })).toBeTruthy()
    // the paused one is listed under Paused
    const pausedList = (await screen.findByRole('heading', { name: 'Paused' })).closest('section')!
    expect(within(pausedList).getByText('Weekly cleanup')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: tomorrow.toDateString() }))
    const day = (await screen.findByRole('heading', { name: 'That day' })).closest('section')!
    expect(await within(day).findByText('Morning digest')).toBeTruthy()
    expect(within(day).getByText('09:00')).toBeTruthy()
    expect(await within(day).findByText(/Principia · last ok/)).toBeTruthy()
    expect(m.callsOf('routine.preview').at(-1)!.args).toMatchObject({ cron: '0 9 * * *', tz: 'Europe/Madrid', from: tomorrow.toISOString() })

    fireEvent.click(within(day).getByRole('button', { name: 'Run Morning digest now' }))
    await waitFor(() => expect(go).toHaveBeenCalledWith(`agents/${ids.agent}`))
    expect(m.callsOf('routine.run')[0]!.key).toMatch(/^web:/)

    const toggle = within(day).getByRole('switch', { name: 'Morning digest on' }) as HTMLInputElement
    expect(toggle.checked).toBe(true)
    fireEvent.click(toggle)
    await waitFor(() => expect(within(pausedList).getByText('Morning digest')).toBeTruthy())
    expect(m.callsOf('routine.disable')[0]!.args).toEqual({ routineId: ids.routine })

    act(() => m.emit({ type: 'routine.updated', routine: routine({ name: 'Morning digest v2', enabled: false }) }))
    expect(await screen.findByText('Morning digest v2')).toBeTruthy()
  })
})
