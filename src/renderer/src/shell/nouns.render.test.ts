/**
 * CLI-FIRST.md §13.6 acceptance 1 and 2: the Mac sidebar is the CLI's nouns (no extra top-level views), and the
 * window reaches main only through the command layer.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { CompanyPassport } from '@shared/company'
import { byChannel, isUiOnly, NOUNS } from '@shared/commands/registry'
import { MORE, PRIMARY, sidebarItems } from '../lib/nav'

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  const useSyncExternalStore = <T,>(sub: (cb: () => void) => () => void, get: () => T): T => actual.useSyncExternalStore(sub, get, get)
  return { ...actual, default: { ...actual, useSyncExternalStore }, useSyncExternalStore }
})
vi.stubGlobal('window', { hive: { on: () => () => {} }, addEventListener: () => {}, removeEventListener: () => {}, innerHeight: 900, innerWidth: 1440 })
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })

const co = { id: 'co_a', name: 'Acme', slug: 'acme', color: 'var(--series-1)', sortOrder: 0, system: null, archivedAt: null, repoIds: [], createdAt: '', updatedAt: '' } as unknown as CompanyPassport
const personal = { ...co, id: 'co_personal', name: 'General', system: 'personal' } as CompanyPassport

/** the noun set of §13.6: business, chats, tasks, projects, agents, workflows, memory, keys, cloud; files, slack, activity, spend in More; Settings */
const EXPECTED = ['business', 'chat', 'task', 'project', 'agent', 'workflow', 'artifact', 'slack', 'activity', 'spend', 'memory', 'keys', 'app']

beforeAll(async () => {
  const store = await import('../state/store')
  // the menu (not the Chats list): a view that is not Chats
  store.setState({ ready: true, settings: { experimental: { companies: true, departments: true }, sidebarNav: {} } as never, companies: [co, personal], companiesLoaded: true, activeCompanyId: 'co_a', view: { name: 'workflows' } })
})

describe('the sidebar is the CLI nouns', () => {
  it('every sidebar item is a registry noun, and the set is exactly §13.6', () => {
    const items = sidebarItems()
    for (const it of items) expect(NOUNS as readonly string[], it.key).toContain(it.noun)
    expect(items.map((i) => i.noun).sort()).toEqual([...EXPECTED, 'cloud'].sort())
    // the doors and More are the only top-level pages
    expect(items.filter((i) => i.place === 'main').map((i) => i.label)).toEqual(['Chats', 'Tasks', 'Projects', 'Agents', 'Workflows', 'Cloud'])
    expect(items.filter((i) => i.place === 'footer').map((i) => i.label)).toEqual(['Memory', 'Keys', 'Settings'])
  })

  it('the rendered menu shows those rows and nothing else at the top level', async () => {
    const { Sidebar } = await import('./Sidebar')
    const html = renderToStaticMarkup(createElement(Sidebar))
    const main = html.slice(html.indexOf('aria-label="Main"'), html.indexOf('</nav>', html.indexOf('aria-label="Main"')))
    const labels = [...main.matchAll(/class="side-row__label">([^<]+)</g)].map((m) => m[1])
    expect(labels).toEqual(['Chats', 'Tasks', 'Projects', 'Agents', 'Workflows', 'Cloud', 'More'])
    // Memory and Keys in the footer tools, then Settings
    const foot = html.slice(html.indexOf('sidebar__foot'))
    expect([...foot.matchAll(/<span>(Memory|Keys)<\/span>/g)].map((m) => m[1])).toEqual(['Memory', 'Keys'])
    expect(foot).toContain('>Settings<')
    // the business is the header (the company switcher)
    expect(html).toContain('Acme: company menu')
    // More's pages are not in the main list
    for (const m of MORE) expect(labels).not.toContain(m.label)
    expect(PRIMARY).toHaveLength(8)
  })
})

/** every `hive.<domain>.<method>(` call in the renderer's source */
function facadeCalls(): { file: string; channel: string }[] {
  const root = join(__dirname, '..')
  const out: { file: string; channel: string }[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
        const src = readFileSync(p, 'utf8')
        for (const m of src.matchAll(/\bhive(?:\(\))?\.([a-zA-Z]+)\.([a-zA-Z]+)\s*\(/g)) out.push({ file: p.slice(root.length + 1), channel: `${m[1]}:${m[2]}` })
      }
    }
  }
  walk(root)
  return out
}

describe('the window is one client of the command layer', () => {
  const calls = facadeCalls()

  it('finds the calls (the scan works)', () => {
    expect(calls.length).toBeGreaterThan(100)
    expect(calls.some((c) => c.channel === 'cmd:run')).toBe(true)
  })

  it('every facade call is a registry command (dispatched as founder/ui) or a UI-only channel', () => {
    const stray = calls.filter((c) => !byChannel(c.channel) && !isUiOnly(c.channel))
    expect(stray).toEqual([])
  })

  it('the noun pages built for §13.6 call commands, never the per-channel facade', () => {
    for (const f of ['views/ProjectsView.tsx', 'views/ActivityView.tsx', 'lib/projects.ts', 'lib/activity.ts']) {
      const mine = calls.filter((c) => c.file === f)
      expect(mine, f).toEqual([])
    }
    const src = readFileSync(join(__dirname, '..', 'views', 'ActivityView.tsx'), 'utf8')
    expect(src).toContain("cmdPage<ActivityEntry>('activity list'")
  })
})
