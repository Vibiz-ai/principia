import { describe, expect, it } from 'vitest'
import { PERSONAL_COMPANY_ID } from '@shared/company'
import {
  customizeRows,
  movePin,
  resetVisibility,
  doorForDigit,
  goToEntries,
  isPinned,
  MORE,
  moreGroups,
  morePopoverBox,
  navKeyOf,
  pinnedRefs,
  prefsFor,
  prefsKey,
  PRIMARY,
  resolveView,
  setVisibility,
  SETTINGS_PAGES,
  togglePin,
  viewFor,
  VIEW_TITLES,
  visibilityOf,
  type MoreKey,
  type PinnedContext
} from './nav'
import type { ViewState } from '../state/store'

const all = (): boolean => true
const ctx = (active: string[] = [], available: (k: MoreKey) => boolean = all, department?: (id: string) => boolean): PinnedContext => ({ active: new Set(active), available, department })

describe('registry', () => {
  it('has the noun doors (CLI-FIRST.md §13.6), in the fixed order, on ⌘1-⌘8', () => {
    expect(PRIMARY.map((d) => d.label)).toEqual(['Chats', 'Tasks', 'Projects', 'Agents', 'Workflows', 'Memory', 'Keys', 'Cloud'])
    expect(PRIMARY.map((d) => d.kbd)).toEqual(['⌘1', '⌘2', '⌘3', '⌘4', '⌘5', '⌘6', '⌘7', '⌘8'])
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(doorForDigit)).toEqual(['chats', 'tasks', 'projects', 'agents', 'workflows', 'knowledge', 'keys', 'cloud'])
    expect(doorForDigit(9)).toBeNull()
    expect(doorForDigit(0)).toBeNull()
  })

  it('keys and labels are unique across doors, More and Settings pages', () => {
    const keys = [...PRIMARY.map((d) => d.key), ...MORE.map((m) => m.key)]
    expect(new Set(keys).size).toBe(keys.length)
    const labels = [...PRIMARY.map((d) => d.label), ...MORE.map((m) => m.label), ...SETTINGS_PAGES.map((p) => p.label)]
    expect(new Set(labels).size).toBe(labels.length)
  })

  it('More holds the secondary pages in two groups, nothing that was moved to Settings or merged into a door', () => {
    expect(moreGroups(all).map((g) => g.group)).toEqual(['Work', 'Insight'])
    expect(MORE.map((m) => m.label)).toEqual(['Files', 'Slack', 'Activity', 'Spend'])
    // the retired pages are not nav items any more (Team is Agents, the Board is Tasks, Add-ons is in Workflows)
    for (const gone of ['Home', 'Team', 'Board', 'Forum', 'Plans', 'Automations', 'Canvas', 'Passport', 'Usage', 'Artifacts', 'Marketplace', 'Add-ons', 'Repositories']) {
      expect(MORE.some((m) => m.label === gone) || PRIMARY.some((d) => d.label === gone)).toBe(false)
    }
  })

  it('leaves out what is unavailable', () => {
    const noSlack = moreGroups((k) => k !== 'slack')
    expect(noSlack.flatMap((g) => g.items.map((i) => i.key))).not.toContain('slack')
    expect(goToEntries((k) => k !== 'slack').some((e) => e.label === 'Slack')).toBe(false)
  })

  it('a new user sees 10 rows: nothing pinned, everything in More hidden', () => {
    expect(MORE.filter((m) => m.defaultVisibility !== 'hidden')).toEqual([])
    expect(pinnedRefs({}, ctx())).toEqual([])
    // PRIMARY (8: six in the list, Memory and Keys in the footer) + More + Settings
    expect(PRIMARY.length + 2).toBe(10)
  })
})

describe('aliases (old routes keep working)', () => {
  const cases: [ViewState | { name: string }, ViewState | Partial<ViewState>][] = [
    [{ name: 'agents' }, { name: 'agents' }],
    [{ name: 'tasks' }, { name: 'tasks' }],
    [{ name: 'projects' }, { name: 'projects' }],
    [{ name: 'activity' }, { name: 'activity' }],
    [{ name: 'settings', section: 'repos' }, { name: 'projects' }],
    [{ name: 'keys' }, { name: 'keys' }],
    [{ name: 'cloud' }, { name: 'cloud' }],
    [{ name: 'settings', section: 'keys' }, { name: 'keys' }],
    [{ name: 'settings', section: 'cloud' }, { name: 'cloud' }],
    [{ name: 'settings', section: 'team' }, { name: 'agents' }],
    [{ name: 'board' }, { name: 'tasks' }],
    [{ name: 'home' }, { name: 'chats' }],
    [{ name: 'portfolio' }, { name: 'chats' }],
    [{ name: 'team' }, { name: 'agents' }],
    [{ name: 'forum' }, { name: 'chats' }],
    [{ name: 'plans' }, { name: 'chats' }],
    [{ name: 'schedules', tab: 'routines' }, { name: 'schedules', tab: 'schedules' }],
    [{ name: 'schedules', tab: 'autopilots' }, { name: 'schedules', tab: 'schedules' }],
    [{ name: 'files' }, { name: 'artifacts' }],
    [{ name: 'spend' }, { name: 'usage' }],
    [{ name: 'addons' }, { name: 'marketplace' }],
    [{ name: 'automations' }, { name: 'workflows' }]
  ]
  it.each(cases)('%o resolves to %o', (from, to) => {
    expect(resolveView(from as never)).toEqual(to)
  })

  it('knowledge opens the Passport vault', () => {
    expect(resolveView({ name: 'knowledge' }).name).toBe('passport')
  })

  it('company keeps its target, create flag and nonce inside Settings → Company', () => {
    expect(resolveView({ name: 'company', companyId: 'co_a', create: true, nonce: 7 })).toEqual({ name: 'settings', section: 'company', companyId: 'co_a', create: true, nonce: 7 })
  })

  it('real views pass through untouched', () => {
    const v: ViewState = { name: 'run', runId: 'run_1', stepId: 'st_1' }
    expect(resolveView(v)).toBe(v)
    expect(resolveView({ name: 'canvas', focusRunId: 'run_2' })).toEqual({ name: 'canvas', focusRunId: 'run_2' })
  })

  it('every door and More item opens a view that needs no further resolving', () => {
    for (const k of [...PRIMARY.map((d) => d.key), ...MORE.map((m) => m.key)]) {
      const v = viewFor(k, 1)
      expect(resolveView(v)).toEqual(v)
    }
  })

  it('every view highlights its door (or More item) and has a nav-word title', () => {
    expect(navKeyOf({ name: 'session' })).toBe('chats')
    expect(navKeyOf({ name: 'agents' })).toBe('agents')
    expect(navKeyOf({ name: 'agentSeat' })).toBe('agents')
    expect(navKeyOf({ name: 'tasks' })).toBe('tasks')
    expect(navKeyOf({ name: 'marketplace' })).toBe('workflows')
    expect(navKeyOf({ name: 'canvas' })).toBe('activity')
    expect(navKeyOf({ name: 'memory' })).toBe('knowledge')
    expect(navKeyOf({ name: 'editor' })).toBe('workflows')
    expect(navKeyOf({ name: 'schedules' })).toBe('workflows')
    expect(navKeyOf({ name: 'run' })).toBe('activity')
    expect(navKeyOf({ name: 'company' })).toBe('settings')
    for (const k of [...PRIMARY.map((d) => d.key), ...MORE.map((m) => m.key)]) expect(navKeyOf(viewFor(k))).toBe(k)
    expect(VIEW_TITLES.activity).toBe('Activity')
    expect(VIEW_TITLES.canvas).toBe('Runs')
    expect(VIEW_TITLES.tasks).toBe('Tasks')
    expect(VIEW_TITLES.agents).toBe('Agents')
    expect(VIEW_TITLES.projects).toBe('Projects')
    expect(VIEW_TITLES.passport).toBe('Memory')
    expect(VIEW_TITLES.usage).toBe('Spend')
    expect(VIEW_TITLES.artifacts).toBe('Files')
    expect(VIEW_TITLES.keys).toBe('Keys')
    expect(VIEW_TITLES.cloud).toBe('Cloud')
  })
})

describe('palette labels match the nav', () => {
  it('Go to rows use the nav labels and shortcuts', () => {
    const entries = goToEntries(all)
    expect(entries.filter((e) => 'door' in e.target).map((e) => [e.label, e.kbd])).toEqual(PRIMARY.map((d) => [d.label, d.kbd]))
    expect(entries.filter((e) => 'more' in e.target).map((e) => e.label)).toEqual(MORE.map((m) => m.label))
    expect(entries.filter((e) => 'settings' in e.target).map((e) => e.label)).toEqual(['Company settings', 'Connections', 'AI providers', 'Storage', 'Danger zone', 'Notifications'])
  })

  it('old names are search keywords, never labels', () => {
    const byLabel = Object.fromEntries(goToEntries(all).map((e) => [e.label, e.keywords]))
    expect(byLabel.Agents).toContain('team')
    expect(byLabel.Activity).toContain('audit')
    expect(byLabel.Tasks).toContain('board')
    expect(byLabel.Projects).toContain('repositories')
    expect(byLabel.Workflows).toContain('marketplace')
    expect(byLabel.Memory).toContain('passport')
    expect(byLabel.Spend).toContain('usage')
    expect(byLabel.Files).toContain('artifacts')
    expect(byLabel.Chats).toContain('session')
    expect(byLabel.Keys).toContain('api key')
    expect(byLabel.Workflows).toContain('schedules')
  })
})

describe('pins and visibility', () => {
  it('pinning sets Always show and keeps pin order', () => {
    let p = togglePin({}, 'spend')
    p = togglePin(p, 'files')
    expect(isPinned(p, 'spend')).toBe(true)
    expect(p.pins).toEqual(['spend', 'files'])
    expect(pinnedRefs(p, ctx())).toEqual(['spend', 'files'])
  })

  it('unpinning returns an item to its default and drops it from the order', () => {
    const p = togglePin(togglePin({}, 'spend'), 'spend')
    expect(isPinned(p, 'spend')).toBe(false)
    expect(p).toEqual({})
  })

  it('a "Show when active" item shows only while it has something for you, unless pinned', () => {
    const active = setVisibility({}, 'slack', 'active')
    expect(pinnedRefs(active, ctx())).toEqual([])
    expect(pinnedRefs(active, ctx(['slack']))).toEqual(['slack'])
    const pinned = togglePin(active, 'slack')
    expect(pinnedRefs(pinned, ctx())).toEqual(['slack'])
  })

  it('Hidden hides even an active item', () => {
    expect(pinnedRefs({}, ctx(['slack']))).toEqual([])
    expect(visibilityOf({}, 'slack')).toBe('hidden')
  })

  it('departments pin by ref and vanish when the department is gone', () => {
    const p = togglePin(togglePin({}, 'dept:dep_a'), 'activity')
    expect(isPinned(p, 'dept:dep_a')).toBe(true)
    expect(pinnedRefs(p, ctx([], all, (id) => id === 'dep_a'))).toEqual(['dept:dep_a', 'activity'])
    expect(pinnedRefs(p, ctx([], all, () => false))).toEqual(['activity'])
    expect(togglePin(p, 'dept:dep_a').pins).toEqual(['activity'])
  })

  it('skips unknown keys and unavailable items, and lists Always-show items with no pin order', () => {
    expect(pinnedRefs({ pins: ['nope', 'slack'], visibility: { slack: 'always' } }, ctx([], (k) => k !== 'slack'))).toEqual([])
    expect(pinnedRefs({ visibility: { spend: 'always' } }, ctx())).toEqual(['spend'])
  })

  it('prefs are per company: pins in one never show in another', () => {
    const saved = { co_a: togglePin({}, 'spend'), all: togglePin({}, 'activity') }
    expect(pinnedRefs(prefsFor(saved, 'co_a'), ctx())).toEqual(['spend'])
    expect(pinnedRefs(prefsFor(saved, 'co_b'), ctx())).toEqual([])
    expect(pinnedRefs(prefsFor(saved, 'all'), ctx())).toEqual(['activity'])
    expect(prefsFor(undefined, 'co_a')).toEqual({})
  })

  it('a Personal-only user pins into Personal, not All companies, so the pins stay put after a company is added', () => {
    expect(prefsKey('all', false)).toBe(PERSONAL_COMPANY_ID)
    expect(prefsKey('all', true)).toBe('all')
    const saved = { [PERSONAL_COMPANY_ID]: togglePin({}, 'files') }
    expect(pinnedRefs(prefsFor(saved, 'all', false), ctx())).toEqual(['files'])
    // once there is a second company, All companies has its own (empty) list and Personal keeps Files
    expect(pinnedRefs(prefsFor(saved, 'all'), ctx())).toEqual([])
    expect(pinnedRefs(prefsFor(saved, PERSONAL_COMPANY_ID), ctx())).toEqual(['files'])
  })
})

describe('More popover placement', () => {
  it('stays inside the window at 1100x720: it moves up instead of running off the bottom', () => {
    // QA: More row top 253, popover 549 tall (Plans on), window 720 → bottom was 801
    const b = morePopoverBox(253, 549, 720)
    expect(b.top + 549).toBeLessThanOrEqual(720 - 8)
    expect(b.top).toBe(720 - 549 - 8)
  })
  it('opens beside its row when there is room, never above 8px, and scrolls when taller than the window', () => {
    expect(morePopoverBox(253, 300, 900).top).toBe(245)
    expect(morePopoverBox(10, 300, 900).top).toBe(8)
    const tall = morePopoverBox(253, 2000, 700)
    expect(tall).toEqual({ top: 8, maxHeight: 684 })
  })
})

describe('five doors step 5: Customize sidebar', () => {
  const all = (): boolean => true
  it('lists Always show (in pin order), then Show when active, then Hidden; doors are not rows', () => {
    let p = setVisibility({}, 'spend', 'always')
    p = setVisibility(p, 'files', 'always')
    p = setVisibility(p, 'slack', 'active')
    const rows = customizeRows(p, all)
    expect(rows.slice(0, 2).map((r) => r.key)).toEqual(['spend', 'files'])
    expect(rows.filter((r) => r.visibility === 'active').map((r) => r.key)).toEqual(['slack'])
    expect(rows.some((r) => (r.key as string) === 'chats')).toBe(false)
    expect(rows.find((r) => r.key === 'activity')!.isDefault).toBe(true)
  })
  it('moves a pin up and down and leaves the ends alone', () => {
    const p = { pins: ['spend', 'files', 'dept:dep_a'] }
    expect(movePin(p, 'files', -1).pins).toEqual(['files', 'spend', 'dept:dep_a'])
    expect(movePin(p, 'spend', -1)).toBe(p)
    expect(movePin(p, 'nope', 1)).toBe(p)
  })
  it('reset goes back to the defaults and keeps pinned departments', () => {
    const p = setVisibility(setVisibility({ pins: ['dept:dep_a'] }, 'spend', 'always'), 'slack', 'active')
    const r = resetVisibility(p)
    expect(r).toEqual({ pins: ['dept:dep_a'] })
    expect(visibilityOf(r, 'slack')).toBe('hidden')
  })
  it('hides an unavailable item', () => {
    expect(customizeRows({}, (k) => k !== 'slack').some((r) => r.key === 'slack')).toBe(false)
  })
})
