/**
 * The one navigation model, organised by the CLI's nouns (CLI-FIRST.md §13.6): every door is a `principia <noun>`, so
 * the sidebar, ⌘1-⌘8, the app menu, the palette and the window title read the same words as the CLI. Pure: no store,
 * no IPC.
 *
 * - The business is the header (the company switcher, `principia business`); Settings is `principia app`.
 * - PRIMARY: the doors, fixed order, ⌘1-⌘8 in every mode. Memory and Keys sit in the sidebar's footer.
 * - MORE: the rest, one click away in the More popover, pinnable into PINNED.
 * - SETTINGS_PAGES: once-ever setup lives in Settings sections, not the nav.
 * - resolveView: old route names (Home, Team, Board, Canvas, Passport…) and the door names all land on a real view.
 */
import type { Id, NavVisibility, SidebarPrefs } from '@shared/types'
import { PERSONAL_COMPANY_ID } from '@shared/company'
import type { ActiveCompany } from './companyModel'
import type { SettingsSection, ViewState } from '../state/store'

export type DoorKey = 'chats' | 'tasks' | 'projects' | 'agents' | 'workflows' | 'knowledge' | 'keys' | 'cloud'
export type MoreKey = 'files' | 'slack' | 'activity' | 'spend'
export type MoreGroup = 'Work' | 'Insight'

export interface Door {
  key: DoorKey
  label: string
  icon: string
  kbd: string
  /** the CLI noun this door is (`principia <noun> …`) */
  noun: string
  /** the palette's one-line hint */
  desc: string
  /** old names and words people search with (palette synonyms) */
  aliases: string[]
}

export interface MoreItem {
  key: MoreKey
  label: string
  icon: string
  /** the CLI noun this page is */
  noun: string
  group: MoreGroup
  desc: string
  defaultVisibility: NavVisibility
  aliases: string[]
  /** the old names that, typed exactly, make this the top hit; defaults to `aliases` */
  exact?: string[]
}

export const PRIMARY: readonly Door[] = [
  { key: 'chats', label: 'Chats', icon: 'chat', kbd: '⌘1', noun: 'chat', desc: 'Talk to your agents; Principia picks Claude or Codex for you', aliases: ['sessions', 'session', 'terminal', 'running', 'live', 'chat', 'home', 'forum', 'conversations'] },
  { key: 'tasks', label: 'Tasks', icon: 'board', kbd: '⌘2', noun: 'task', desc: 'The board: what your agents are working on, and what waits for you', aliases: ['board', 'task', 'todo', 'kanban', 'issues', 'backlog'] },
  { key: 'projects', label: 'Projects', icon: 'folder', kbd: '⌘3', noun: 'project', desc: 'The code your agents work on: repositories, worktrees, terminals', aliases: ['repositories', 'repository', 'repos', 'repo', 'code', 'worktree', 'worktrees', 'folders'] },
  { key: 'agents', label: 'Agents', icon: 'agents', kbd: '⌘4', noun: 'agent', desc: 'Who works for you and what each one is doing now', aliases: ['team', 'agent', 'seats', 'departments', 'working'] },
  { key: 'workflows', label: 'Workflows', icon: 'workflows', kbd: '⌘5', noun: 'workflow', desc: 'Workflows, schedules, Slack triggers and add-ons', aliases: ['automations', 'schedules', 'schedule', 'cron', 'triggers', 'workflow', 'editor', 'add-ons', 'addons', 'marketplace', 'skills'] },
  { key: 'knowledge', label: 'Memory', icon: 'knowledge', kbd: '⌘6', noun: 'memory', desc: 'What your agents know about the business', aliases: ['knowledge', 'passport', 'memory', 'notes', 'vault', 'brand voice'] },
  { key: 'keys', label: 'Keys', icon: 'keys', kbd: '⌘7', noun: 'keys', desc: 'Accounts and secrets, added once for every agent, here and in the cloud', aliases: ['keys', 'secrets', 'api key', 'api keys', 'env', 'accounts', 'sign in', 'github', 'token'] },
  { key: 'cloud', label: 'Cloud', icon: 'globe', kbd: '⌘8', noun: 'cloud', desc: 'Agents that keep working while your Mac sleeps', aliases: ['cloud', 'vm', 'server', 'remote', 'pairing'] }
]

export const MORE_GROUPS: readonly MoreGroup[] = ['Work', 'Insight']

export const MORE: readonly MoreItem[] = [
  { key: 'files', label: 'Files', icon: 'file', noun: 'artifact', group: 'Work', desc: 'Everything your agents saved', defaultVisibility: 'hidden', aliases: ['artifacts', 'outputs', 'documents'] },
  { key: 'slack', label: 'Slack', icon: 'slack', noun: 'slack', group: 'Work', desc: 'Your Slack, mirrored for agents', defaultVisibility: 'hidden', aliases: [] },
  { key: 'activity', label: 'Activity', icon: 'activity', noun: 'activity', group: 'Insight', desc: 'Every command run, by whom, with undo; and the runs map', defaultVisibility: 'hidden', aliases: ['audit', 'runs', 'history', 'graph', 'log'] },
  { key: 'spend', label: 'Spend', icon: 'coins', noun: 'spend', group: 'Insight', desc: 'Plan use and cost', defaultVisibility: 'hidden', aliases: ['usage', 'cost', 'tokens', 'money', 'billing', 'disk'] }
]

/** What the sidebar shows, in order, and the CLI noun of each: the header, the doors, More's pages, Settings. */
export interface SidebarItem {
  key: string
  label: string
  noun: string
  place: 'header' | 'main' | 'footer' | 'more'
}
/** Memory and Keys sit in the sidebar's footer (still ⌘6 and ⌘7). */
export const FOOTER_DOORS: ReadonlySet<DoorKey> = new Set<DoorKey>(['knowledge', 'keys'])
export function sidebarItems(): SidebarItem[] {
  return [
    { key: 'business', label: 'Business', noun: 'business', place: 'header' },
    ...PRIMARY.filter((d) => !FOOTER_DOORS.has(d.key)).map<SidebarItem>((d) => ({ key: d.key, label: d.label, noun: d.noun, place: 'main' })),
    ...MORE.map<SidebarItem>((m) => ({ key: m.key, label: m.label, noun: m.noun, place: 'more' })),
    ...PRIMARY.filter((d) => FOOTER_DOORS.has(d.key)).map<SidebarItem>((d) => ({ key: d.key, label: d.label, noun: d.noun, place: 'footer' })),
    { key: 'settings', label: 'Settings', noun: 'app', place: 'footer' }
  ]
}

/** Settings sections that used to be nav items or palette-only pages. */
export interface SettingsPage {
  section: SettingsSection
  label: string
  desc: string
  aliases: string[]
}
export const SETTINGS_PAGES: readonly SettingsPage[] = [
  { section: 'company', label: 'Company settings', desc: 'Name, colour, logo, task prefix, profile', aliases: ['company', 'profile', 'rename company', 'task prefix', 'prefix', 'logo'] },
  { section: 'connections', label: 'Connections', desc: 'Tools this company’s agents can use: Instagram, Stripe, Slack, GitHub, Linear…', aliases: ['connections', 'connect', 'integrations', 'mcp', 'tools', 'slack', 'notion', 'github', 'stripe', 'instagram', 'linear'] },
  { section: 'providers', label: 'AI providers', desc: 'Claude and Codex sign-ins, model API keys, profiles (every company)', aliases: ['ai providers', 'providers', 'api key', 'api keys', 'anthropic', 'openai', 'claude', 'codex', 'model', 'cli', 'sign in', 'plan'] },
  { section: 'storage', label: 'Storage', desc: 'Disk, agent folders, logs and Clean up (every company)', aliases: ['storage', 'disk', 'clean up', 'cleanup', 'worktrees', 'data folder', 'logs', 'archived companies', 'unarchive'] },
  { section: 'danger', label: 'Danger zone', desc: 'Export this company’s Knowledge, or archive the company', aliases: ['danger', 'danger zone', 'archive', 'archive company', 'export', 'delete company', 'remove company'] },
  { section: 'notifications', label: 'Notifications', desc: 'Mac notifications when something needs you, and Slack alerts (every company)', aliases: ['notifications', 'notify', 'alerts', 'mac notification', 'sound'] },
]

export function doorByKey(key: DoorKey): Door {
  return PRIMARY.find((d) => d.key === key)!
}
export function moreByKey(key: string): MoreItem | undefined {
  return MORE.find((m) => m.key === key)
}

// ---------- routes ----------

/** New door / More names that are aliases of an existing view. */
export type AliasName = 'board' | 'knowledge' | 'files' | 'spend' | 'addons' | 'automations'
export type NavTarget = ViewState | { name: AliasName }

/** The view a door or More item opens. */
export function viewFor(key: DoorKey | MoreKey, nonce = Date.now()): ViewState {
  switch (key) {
    case 'chats':
      return { name: 'chats' }
    case 'tasks':
      return { name: 'tasks' }
    case 'projects':
      return { name: 'projects' }
    case 'agents':
      return { name: 'agents' }
    case 'workflows':
      return { name: 'workflows' }
    case 'knowledge':
      return { name: 'passport', nonce }
    case 'keys':
      return { name: 'keys' }
    case 'cloud':
      return { name: 'cloud' }
    case 'files':
      return { name: 'artifacts' }
    case 'slack':
      return { name: 'slack', nonce }
    case 'activity':
      return { name: 'activity' }
    case 'spend':
      return { name: 'usage' }
  }
}

/**
 * Old routes stay as aliases (deep links, notifications, the app menu, muscle memory): Agents opens Chats on Live;
 * Keys, Cloud and Company Settings open their Settings section; the new door names open the view they mount.
 */
export function resolveView(v: NavTarget): ViewState {
  switch (v.name) {
    // the old Home and Portfolio pages are gone: their links land on Chats; Forum and Plans live in Chats and Tasks
    case 'home':
    case 'portfolio':
    case 'forum':
    case 'plans':
      return { name: 'chats' }
    // the nouns: Team is Agents, the Board is Tasks
    case 'team':
      return { name: 'agents' }
    case 'board':
      return { name: 'tasks' }
    case 'knowledge':
      return viewFor('knowledge')
    case 'files':
      return { name: 'artifacts' }
    case 'spend':
      return { name: 'usage' }
    case 'addons':
      return { name: 'marketplace' }
    case 'automations':
      return { name: 'workflows' }
    case 'schedules':
      // Routines and Autopilot are gone; their tabs open Schedules
      return v.tab === 'routines' || v.tab === 'autopilots' ? { ...v, tab: 'schedules' } : v
    case 'settings':
      // Keys and Cloud are doors now; Team & autonomy is gone
      if (v.section === 'keys') return { name: 'keys' }
      if (v.section === 'cloud') return { name: 'cloud' }
      if (v.section === 'team') return { name: 'agents' }
      // Repositories is the Projects door
      if (v.section === 'repos') return { name: 'projects' }
      return v
    case 'company':
      return { name: 'settings', section: 'company', companyId: v.companyId, create: v.create, nonce: v.nonce }
    default:
      return v
  }
}

/** Which door, More item or Settings a view belongs to: the sidebar highlights it, the title names it. */
export function navKeyOf(view: Pick<ViewState, 'name'>): DoorKey | MoreKey | 'settings' | null {
  switch (view.name) {
    case 'chats':
    case 'session':
    case 'forum':
      return 'chats'
    case 'tasks':
    case 'plans':
      return 'tasks'
    case 'projects':
      return 'projects'
    case 'agents':
    case 'agentSeat':
    case 'department':
    case 'team':
      return 'agents'
    case 'schedules':
    case 'workflows':
    case 'editor':
    case 'marketplace':
      return 'workflows'
    case 'passport':
    case 'memory':
      return 'knowledge'
    case 'keys':
      return 'keys'
    case 'cloud':
      return 'cloud'
    case 'artifacts':
      return 'files'
    case 'slack':
      return 'slack'
    case 'activity':
    case 'canvas':
    case 'run':
      return 'activity'
    case 'usage':
      return 'spend'
    case 'settings':
    case 'company':
      return 'settings'
    default:
      return null
  }
}

/** Toolbar / window titles in nav words (App.tsx TITLES). */
export const VIEW_TITLES: Record<ViewState['name'], string> = {
  home: 'Home',
  portfolio: 'All companies',
  team: 'Agents',
  department: 'Department',
  agentSeat: 'Agent',
  tasks: 'Tasks',
  projects: 'Projects',
  activity: 'Activity',
  plans: 'Plans',
  chats: 'Chats',
  agents: 'Agents',
  session: 'Chat',
  passport: 'Memory',
  memory: 'Memory',
  schedules: 'Workflows',
  workflows: 'Workflows',
  editor: 'Workflow',
  marketplace: 'Add-ons',
  artifacts: 'Files',
  forum: 'Forum',
  slack: 'Slack',
  canvas: 'Runs',
  run: 'Run',
  usage: 'Spend',
  settings: 'Settings',
  keys: 'Keys',
  cloud: 'Cloud',
  company: 'Company settings'
}

/** ⌘1-⌘8: the doors, the same in General, focused and All companies mode. */
export function doorForDigit(digit: number): DoorKey | null {
  return PRIMARY[digit - 1]?.key ?? null
}

// ---------- pins and visibility (persisted per company in settings.sidebarNav) ----------

/**
 * The settings.sidebarNav key: the focused company's id, or 'all'. A Personal-only user (no rail, `multi` false) is
 * in Personal even though the effective focus reads 'all', so their pins stay Personal's after they add a company.
 */
export function prefsKey(active: ActiveCompany, multi = true): string {
  return multi ? active : PERSONAL_COMPANY_ID
}
export function prefsFor(all: Record<string, SidebarPrefs> | undefined, active: ActiveCompany, multi = true): SidebarPrefs {
  return all?.[prefsKey(active, multi)] ?? {}
}

export function visibilityOf(prefs: SidebarPrefs, key: string): NavVisibility {
  return prefs.visibility?.[key] ?? moreByKey(key)?.defaultVisibility ?? 'hidden'
}
export function isPinned(prefs: SidebarPrefs, ref: string): boolean {
  if (ref.startsWith('dept:')) return !!prefs.pins?.includes(ref)
  return visibilityOf(prefs, ref) === 'always'
}

/** Set a More item's visibility; Always show also appends it to the pin order, anything else drops it. */
export function setVisibility(prefs: SidebarPrefs, key: string, v: NavVisibility): SidebarPrefs {
  const def = moreByKey(key)?.defaultVisibility ?? 'hidden'
  const visibility = { ...(prefs.visibility ?? {}) }
  if (v === def) delete visibility[key]
  else visibility[key] = v
  const pins = (prefs.pins ?? []).filter((p) => p !== key)
  if (v === 'always') pins.push(key)
  return compact({ pins, visibility })
}

/**
 * The pin in More and "Unpin" in PINNED. A More item flips between Always show and its resting state (Hidden, or
 * Show when active when that is its default, so unpinning Forum returns it to "Show when active", never Hidden).
 * A `dept:<id>` ref toggles in the pin list.
 */
export function togglePin(prefs: SidebarPrefs, ref: string): SidebarPrefs {
  if (ref.startsWith('dept:')) {
    const pins = prefs.pins ?? []
    return compact({ ...prefs, pins: pins.includes(ref) ? pins.filter((p) => p !== ref) : [...pins, ref] })
  }
  const def = moreByKey(ref)?.defaultVisibility ?? 'hidden'
  if (isPinned(prefs, ref)) return setVisibility(prefs, ref, def === 'always' ? 'hidden' : def)
  return setVisibility(prefs, ref, 'always')
}

function compact(p: SidebarPrefs): SidebarPrefs {
  const out: SidebarPrefs = {}
  if (p.pins?.length) out.pins = p.pins
  if (p.visibility && Object.keys(p.visibility).length) out.visibility = p.visibility
  return out
}

export interface PinnedContext {
  /** More items with something for you right now (Forum: a mention or DM) */
  active: ReadonlySet<string>
  /** a More item may be listed at all (Plans needs its flag) */
  available: (key: MoreKey) => boolean
  /** a pinned department still exists in this company */
  department?: (id: Id) => boolean
}

/**
 * What PINNED lists, in order: pinned refs in pin order (Always show), then Show-when-active items that are active.
 * Unknown keys, unavailable items and departments that are gone are skipped, never shown broken.
 */
export function pinnedRefs(prefs: SidebarPrefs, ctx: PinnedContext): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (ref: string): void => {
    if (seen.has(ref)) return
    seen.add(ref)
    out.push(ref)
  }
  for (const ref of prefs.pins ?? []) {
    if (ref.startsWith('dept:')) {
      if (!ctx.department || ctx.department(ref.slice(5))) add(ref)
      continue
    }
    const m = moreByKey(ref)
    if (m && ctx.available(m.key) && visibilityOf(prefs, ref) === 'always') add(ref)
  }
  // Always-show items set without a pin order (older prefs) still show, after the ordered ones
  for (const m of MORE) if (ctx.available(m.key) && visibilityOf(prefs, m.key) === 'always') add(m.key)
  for (const m of MORE) if (ctx.available(m.key) && visibilityOf(prefs, m.key) === 'active' && ctx.active.has(m.key)) add(m.key)
  return out
}

/** Where the More popover sits: beside its row, moved up so its bottom stays 8px inside the window, never above 8px. */
export function morePopoverBox(anchorTop: number, height: number, viewport: number): { top: number; maxHeight: number } {
  const maxHeight = Math.max(0, viewport - 16)
  const top = Math.max(8, Math.min(anchorTop - 8, viewport - Math.min(height, maxHeight) - 8))
  return { top, maxHeight }
}

/** The More popover's rows, grouped, unavailable items left out. */
export function moreGroups(available: (key: MoreKey) => boolean): { group: MoreGroup; items: MoreItem[] }[] {
  return MORE_GROUPS.map((group) => ({ group, items: MORE.filter((m) => m.group === group && available(m.key)) })).filter((g) => g.items.length > 0)
}

/** The palette's "Go to" rows: label = the nav label, search text includes the old names. */
export interface GoToEntry {
  id: string
  label: string
  hint: string
  icon: string
  kbd?: string
  keywords: string
  /** old names typed exactly ("schedules", "canvas") make this the top hit (lib/paletteRank) */
  exact: string[]
  target: { door: DoorKey } | { more: MoreKey } | { settings: SettingsSection } | { view: ViewState }
}
/**
 * Automations' tabs as their own rows, so an old name lands on its tab ("Schedules" ↵ opens Schedules, not the first
 * tab); the tab the deep links open too.
 */
const AUTOMATION_TABS: readonly GoToEntry[] = [
  { id: 'v:schedules', label: 'Workflows › Schedules', hint: 'what runs on a timer', icon: 'clock', keywords: 'schedule schedules cron timer recurring', exact: ['schedule', 'schedules', 'cron'], target: { view: { name: 'schedules', tab: 'schedules' } } },
  { id: 'v:slack-triggers', label: 'Workflows › Slack triggers', hint: 'workflows a Slack message starts', icon: 'slack', keywords: 'slack trigger triggers', exact: ['triggers'], target: { view: { name: 'schedules', tab: 'slack' } } },
  { id: 'v:addons', label: 'Workflows › Add-ons', hint: 'workflows and skills to install', icon: 'addons', keywords: 'add-ons addons marketplace skills catalog install', exact: ['add-ons', 'addons', 'marketplace'], target: { view: { name: 'marketplace' } } },
  { id: 'v:runs', label: 'Activity › Runs', hint: 'the live map and history of runs', icon: 'activity', keywords: 'runs canvas graph map', exact: ['canvas', 'runs'], target: { view: { name: 'activity', tab: 'runs' } } }
]
export function goToEntries(available: (key: MoreKey) => boolean): GoToEntry[] {
  return [
    ...PRIMARY.map<GoToEntry>((d) => ({ id: `v:${d.key}`, label: d.label, hint: d.desc, icon: d.icon, kbd: d.kbd, keywords: d.aliases.join(' '), exact: d.aliases, target: { door: d.key } })),
    ...MORE.filter((m) => available(m.key)).map<GoToEntry>((m) => ({ id: `v:${m.key}`, label: m.label, hint: m.desc, icon: m.icon, keywords: m.aliases.join(' '), exact: m.exact ?? m.aliases, target: { more: m.key } })),
    ...AUTOMATION_TABS,
    ...SETTINGS_PAGES.map<GoToEntry>((p) => ({ id: `v:set:${p.section}`, label: p.label, hint: `Settings · ${p.desc}`, icon: p.section === 'connections' ? 'link' : p.section === 'storage' ? 'folder' : 'settings', keywords: p.aliases.join(' '), exact: p.aliases, target: { settings: p.section } }))
  ]
}

// ---------- Customize sidebar (five doors step 5, design §3) ----------

/** Move a pinned item one place up (-1) or down (+1) in PINNED; anything else is returned unchanged. */
export function movePin(prefs: SidebarPrefs, ref: string, dir: -1 | 1): SidebarPrefs {
  const pins = [...(prefs.pins ?? [])]
  const i = pins.indexOf(ref)
  const j = i + dir
  if (i < 0 || j < 0 || j >= pins.length) return prefs
  ;[pins[i], pins[j]] = [pins[j]!, pins[i]!]
  return { ...prefs, pins }
}
export interface CustomizeRow { key: MoreKey; label: string; icon: string; desc: string; visibility: NavVisibility; isDefault: boolean }
/**
 * The Customize sidebar sheet's rows: Always show first (in their PINNED order), then Show when active, then Hidden,
 * each in registry order. The five doors are not rows: they always show.
 */
export function customizeRows(prefs: SidebarPrefs, available: (key: MoreKey) => boolean): CustomizeRow[] {
  const items = MORE.filter((m) => available(m.key)).map<CustomizeRow>((m) => ({ key: m.key, label: m.label, icon: m.icon, desc: m.desc, visibility: visibilityOf(prefs, m.key), isDefault: visibilityOf(prefs, m.key) === m.defaultVisibility }))
  const order = (prefs.pins ?? []).filter((p) => !p.startsWith('dept:'))
  const rank = (r: CustomizeRow): number => (r.visibility === 'always' ? 0 : r.visibility === 'active' ? 1 : 2)
  const pos = (r: CustomizeRow): number => (order.includes(r.key) ? order.indexOf(r.key) : order.length + MORE.findIndex((m) => m.key === r.key))
  return items.sort((a, b) => rank(a) - rank(b) || pos(a) - pos(b))
}
/** Back to the defaults: the doors, everything else in More (pinned departments stay). */
export function resetVisibility(prefs: SidebarPrefs): SidebarPrefs {
  return compact({ pins: (prefs.pins ?? []).filter((p) => p.startsWith('dept:')) })
}
