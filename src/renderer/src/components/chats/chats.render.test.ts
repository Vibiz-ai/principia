/**
 * AGENT CHAT part 2 render checks: Chats switches the sidebar (Back, New chat, search, filters, bot-like rows), the
 * main area is only the conversation with its ONE right panel, the chat's time stamps and source chips, and the
 * panel's slot for later tabs (the Browser).
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CompanyAgent, CompanyPassport } from '@shared/company'
import type { ChatItem } from '@shared/chat'
import type { AgentNode } from '@shared/live'
import type { Session } from '@shared/types'
import { buildBlocks } from '@shared/chatView'

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  const useSyncExternalStore = <T,>(sub: (cb: () => void) => () => void, get: () => T): T => actual.useSyncExternalStore(sub, get, get)
  return { ...actual, default: { ...actual, useSyncExternalStore }, useSyncExternalStore }
})
vi.stubGlobal('window', { hive: { on: () => () => {} }, addEventListener: () => {}, removeEventListener: () => {}, innerHeight: 900, innerWidth: 1440 })
const panelOpen = { on: true }
vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'hive.convoPanel.open.v2' && panelOpen.on ? 'true' : null), setItem: () => {}, removeItem: () => {} })

const T = new Date(Date.now() - 60_000).toISOString()
const co = { id: 'co_a', name: 'Acme', slug: 'acme', color: 'var(--series-1)', sortOrder: 0, system: null, archivedAt: null, repoIds: [], createdAt: '', updatedAt: '', mission: '', brandVoice: '', audience: '', products: '', goals: '', context: '', constraints: '' } as unknown as CompanyPassport
const personal = { ...co, id: 'co_personal', name: 'Personal', system: 'personal' } as CompanyPassport
const julia = { id: 'agt_julia', companyId: 'co_a', departmentId: null, kind: 'profile', refId: 'p_claude', name: 'Content Writer', archivedAt: null, pausedAt: null, createdAt: T, updatedAt: T, data: { autonomy: 'manual', instructions: '', capabilities: 'Writes the posts.', mode: 'headless', defaultRepoId: null, limits: { autoWakesPerHour: 2 }, persona: { key: 'custom', name: 'Julia', personality: '', bio: 'Writes like a friend.', look: { material: 'marble', hair: 'short', beard: 'none', drape: 'toga' } } } } as unknown as CompanyAgent
const chat = (id: string, p: Partial<Session> = {}): Session => ({ id, title: 'Julia · Content Writer', profileId: 'p_claude', adapter: 'claude', repoId: null, cwd: '/work/acme', status: 'running', pid: 1, cols: 80, rows: 24, exitCode: null, startedAt: T, endedAt: null, artifactsDir: '', fromRunId: null, agentSessionId: null, companyId: 'co_a', ...p }) as Session
const node = (id: string, p: Partial<AgentNode>): AgentNode => ({ id, kind: 'session', parentId: null, rootId: id, sessionId: null, runId: null, stepId: null, provider: 'claude', repoId: null, cwd: '/', title: id, agentType: null, externalId: null, toolUseId: null, model: null, depth: 0, background: false, attribution: 'exact', status: 'working', needs: null, activity: null, lastTool: null, toolCount: 0, memReads: 0, filesTouched: [], tokensIn: null, tokensOut: null, costUsd: null, modelUsage: null, report: null, startedAt: T, updatedAt: T, endedAt: null, ...p }) as AgentNode

// the persona name the app shows for Julia's seat (resolved like every surface does)
let NAME = ''
beforeAll(async () => {
  const store = await import('../../state/store')
  store.setState({
    ready: true,
    settings: { experimental: { companies: true, departments: true }, sidebarNav: {} } as never,
    companies: [co, personal],
    companiesLoaded: true,
    activeCompanyId: 'co_a',
    companyAgents: [julia],
    profiles: [{ id: 'p_claude', name: 'Claude', adapter: 'claude', model: null }, { id: 'p_codex', name: 'Codex', adapter: 'codex', model: null }] as never,
    sessions: [chat('sess_julia', { companyAgentId: 'agt_julia' }), chat('sess_direct', { title: 'Pricing ideas', companyAgentId: null })],
    // Julia answered and waits; nobody looked yet (the list's dot)
    agents: { n_julia: node('n_julia', { sessionId: 'sess_julia', status: 'needs_you', needs: 'idle', report: 'The draft is in drafts/launch.md.' }) }
  })
  NAME = (await import('../../state/desk')).deskAgentOf(julia).name
})

describe('Chats switches the sidebar', () => {
  it('shows the conversations list in the sidebar itself, with Menu, the other doors, New conversation, search and the filters', async () => {
    const store = await import('../../state/store')
    // the direct chat is open, so Julia's unread answer keeps its dot
    store.setState({ view: { name: 'chats', filter: 'all', chat: 'session:sess_direct' } })
    const { Sidebar } = await import('../../shell/Sidebar')
    const html = renderToStaticMarkup(createElement(Sidebar))
    expect(html).toContain('aria-label="Back to the menu"')
    // CHAT-UI.md §7: the other doors stay one click away (the synthetic users lost their menu here)
    // CLI-FIRST.md §13.6: the main noun doors (Memory and Keys live in the menu's footer)
    for (const d of ['Tasks (⌘2)', 'Projects (⌘3)', 'Agents (⌘4)', 'Workflows (⌘5)', 'Cloud (⌘8)']) expect(html).toContain(`aria-label="${d}"`)
    expect(html).not.toContain('aria-label="Keys (⌘7)"')
    expect(html).toContain('placeholder="Filter chats"')
    for (const f of ['Everything', 'Live only']) expect(html).toContain(`>${f}`)
    expect(html).toContain('>New chat<')
    expect(html).toContain('New chat in Acme (⌥⌘N)')
    // a bot-like row: bust, name, role, its last line and the unread dot
    expect(html).toContain(`chats5-row__name">${NAME}</span>`)
    expect(html).not.toContain('chats5-row__role')
    expect(html).toContain('The draft is in drafts/launch.md.')
    expect(html).toContain('aria-label="New answer"')
    expect(html).toContain('Pricing ideas')
    // the menu is gone while the list is up (no doors, no Search or ask)
    expect(html).not.toContain('Search or ask…')
    expect(html).not.toContain('aria-label="Main"')
  })
  it('anywhere else the sidebar is the menu: Search on top, New chat, the doors, Memory and Keys in the footer', async () => {
    const store = await import('../../state/store')
    store.setState({ view: { name: 'workflows' } })
    const { Sidebar } = await import('../../shell/Sidebar')
    const html = renderToStaticMarkup(createElement(Sidebar))
    expect(html).toContain('<span class="side-search__text">Search</span>')
    expect(html).not.toContain('Back to the menu')
    expect(html.indexOf('>New chat<')).toBeGreaterThan(html.indexOf('side-search__text'))
    // Memory and Keys are tucked into the footer, after the doors
    expect(html.indexOf('<span>Memory</span>')).toBeGreaterThan(html.indexOf('>Cloud<'))
    expect(html).not.toMatch(/side-row__label">Memory</)
  })
})

describe('New conversation (CHAT-UI.md §7)', () => {
  it('Chats with nothing picked in a company is New task: To: Claude, the route line, recents', async () => {
    const { ChatsView } = await import('../../views/ChatsView')
    const html = renderToStaticMarkup(createElement(ChatsView, {}))
    expect(html).toContain('data-chatux="new-pane"')
    expect(html).toContain('>New task</h2>')
    expect(html).toMatch(/data-chatux="to-pill"[^>]*>.*Claude/)
    expect(html).not.toContain('Principia picks')
    expect(html).toContain('→ Starts a chat with Claude')
    expect(html).toContain('Recent conversations')
  })
  it('Team › Message lands addressed to that person (one kind of one-on-one)', async () => {
    const { ChatsView } = await import('../../views/ChatsView')
    const html = renderToStaticMarkup(createElement(ChatsView, { chat: 'new:agent:agt_julia' }))
    expect(html).toMatch(new RegExp(`data-chatux="to-pill"[^>]*>${NAME}<`))
    expect(html).toContain(`placeholder="Message ${NAME}…"`)
    expect(html).toContain(`→ A chat with ${NAME}`)
  })
  it('a company with no team talks to Claude, and says so', async () => {
    const { TeamComposer } = await import('../conversations/ConversationKit')
    const html = renderToStaticMarkup(createElement(TeamComposer, { companyId: 'co_personal', onStarted: () => {} }))
    expect(html).toContain('placeholder="New task… say what you need"')
    expect(html).toContain('→ Starts a chat with Claude')
  })
  it('@name in a New task goes to that agent; plain text stays with Claude', async () => {
    const { routeTeam, routeLine } = await import('../../lib/conversations')
    const agents = [{ id: 'a', name: 'Julia', role: 'Writer', paused: false }] as never
    expect(routeTeam('@Julia draft it', agents)?.by).toBe('mention')
    expect(routeLine('', null)).toBe('→ Starts a chat with Claude')
  })
})

describe('the main area is only the conversation', () => {
  it('an agent: its header, its chat across the width and ONE right panel (no list column)', async () => {
    const store = await import('../../state/store')
    store.setState({ view: { name: 'chats', chat: 'agent:agt_julia' } })
    const { ChatsView } = await import('../../views/ChatsView')
    const html = renderToStaticMarkup(createElement(ChatsView, { chat: 'agent:agt_julia' }))
    expect(html).not.toContain('chats5-list')
    expect(html).toContain(`convo-title__name">${NAME}</span>`)
    expect(html).not.toContain('convo-title__role')
    expect(html).not.toContain('convo-title__sub')
    expect(html).toContain(`aria-label="Conversation with ${NAME}"`)
    expect(html).toContain(`aria-label="About ${NAME}"`)
    expect(html).toContain('Writes like a friend.')
    // Runs on: Claude or Codex in one click
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Claude</)
    expect(html).toContain('>Codex<')
    expect(html).toContain(`aria-label="Hide ${NAME}’s panel"`)
  })
  it('a direct chat: the same layout with the session’s panel', async () => {
    const { ChatsView } = await import('../../views/ChatsView')
    const html = renderToStaticMarkup(createElement(ChatsView, { chat: 'session:sess_direct' }))
    expect(html).not.toContain('direct chat, no agent')
    expect(html).toContain('aria-label="About this chat"')
    expect(html).toContain('Where it works')
  })
  it('the panel stays closed until you ask for it, for Claude and agents alike (CHAT-UI.md §9)', async () => {
    panelOpen.on = false
    const { ChatsView } = await import('../../views/ChatsView')
    for (const chat of ['agent:agt_julia', 'session:sess_direct']) expect(renderToStaticMarkup(createElement(ChatsView, { chat }))).not.toContain('convo-panel__')
    panelOpen.on = true
  })
  it('the panel has a slot for later tabs (the Browser)', async () => {
    const { registerPanelTab } = await import('../desk/AgentPanel')
    const off = registerPanelTab({ key: 'browser', label: 'Browser', render: () => createElement('div', null, 'browser here') })
    const { ChatsView } = await import('../../views/ChatsView')
    const html = renderToStaticMarkup(createElement(ChatsView, { chat: 'agent:agt_julia' }))
    // the header's Browser button is always there; the slot adds a panel tab of that name
    const tab = /role="tab"[^>]*>Browser</
    expect(html).toMatch(tab)
    off()
    expect(renderToStaticMarkup(createElement(ChatsView, { chat: 'agent:agt_julia' }))).not.toMatch(tab)
  })
})

describe('Grok-style reading', () => {
  it('a time line before a new stretch, and bare web addresses as source chips', async () => {
    const { Blocks } = await import('../chat/ChatCards')
    const { stampsFor } = await import('../../lib/agentChatView')
    // an hour ago, but never yesterday (the suite runs past midnight too)
    const at = Math.max(Date.now() - 3600_000, new Date().setHours(0, 0, 1, 0))
    const items = [{ id: 'u1', kind: 'user', parent: null, text: 'Find sources', images: 0, state: 'sent', at }, { id: 't1', kind: 'text', parent: null, md: 'See https://www.example.org/post/1 for more.', streaming: false }] as ChatItem[]
    const blocks = buildBlocks(items)
    const html = renderToStaticMarkup(createElement(Blocks, { blocks, live: false, actions: null, stamps: stampsFor(blocks) }))
    expect(html).toMatch(/class="chat-stamp" role="separator"><time[^>]*>Today /)
    expect(html).toContain('class="dgm-md__src"')
    expect(html).toMatch(/title="https:\/\/www.example.org\/post\/1">example.org</)
  })
})

describe('closing a chat from the sidebar (PR-59)', () => {
  const session = (id: string, at: string, live = false) => ({ key: `session:${id}`, kind: 'session', session: chat(id), companyId: 'co_a', live, at }) as never
  const mark = { at: T, rank: 0 }

  it('leaves the list until there is news: newer activity or a higher rank brings it back', async () => {
    const { isClosed } = await import('../../lib/closedChats')
    const closed = { 'session:a': mark }
    expect(isClosed({ key: 'session:a', at: T }, 0, closed)).toBe(true)
    expect(isClosed({ key: 'session:a', at: new Date(Date.now()).toISOString() }, 0, closed)).toBe(false)
    expect(isClosed({ key: 'session:a', at: T }, 3, closed)).toBe(false)
    expect(isClosed({ key: 'session:b', at: T }, 0, closed)).toBe(false)
    // closed while it needed you, and it calmed down: it stays closed
    expect(isClosed({ key: 'session:a', at: T }, 0, { 'session:a': { at: T, rank: 3 } })).toBe(true)
  })

  it('a turn that finishes in a running session brings it back, though the session itself has not ended', async () => {
    const { isClosed, lastActivity } = await import('../../lib/closedChats')
    const later = '2099-01-01T00:00:00.000Z'
    const closed = { 'session:a': { at: T, rank: 2 } }
    expect(isClosed({ key: 'session:a', at: T }, 0, closed)).toBe(true)
    expect(isClosed({ key: 'session:a', at: T, turnAt: later }, 0, closed)).toBe(false)
    // closed with the answer already there: nothing new, it stays closed
    expect(lastActivity({ at: T, turnAt: later })).toBe(later)
    expect(isClosed({ key: 'session:a', at: T, turnAt: later }, 0, { 'session:a': { at: later, rank: 0 } })).toBe(true)
  })

  it('knows when each session last came back to you, not while it works', async () => {
    const { sessionTurns } = await import('./ChatList')
    const node = (id: string, sessionId: string, status: string, updatedAt: string) => ({ id, kind: 'session', sessionId, status, updatedAt }) as never
    const turns = JSON.parse(sessionTurns({ a: node('a', 's1', 'working', '2026-01-02'), b: node('b', 's1', 'needs_you', '2026-01-01'), c: node('c', 's2', 'needs_you', '2026-01-03') }))
    expect(turns).toEqual({ s2: '2026-01-03' })
  })

  it('keeps the chat you have open listed, and never hides live work with no chat', async () => {
    const { splitClosed } = await import('./ChatList')
    const run = { key: 'run:x', kind: 'run', agentId: 'x', title: 'Step', detail: null, companyId: 'co_a', live: true, at: T } as never
    const rows = [session('a', T), session('b', T), run]
    const keys = (r: { key: string }[]): string[] => r.map((x) => x.key)
    const map = { 'session:a': mark, 'run:x': { at: T, rank: 9 } }
    expect(keys(splitClosed(rows, map).open)).toEqual(['session:b', 'run:x'])
    expect(keys(splitClosed(rows, map).closed)).toEqual(['session:a'])
    expect(keys(splitClosed(rows, map, 'session:a').open)).toEqual(['session:a', 'session:b', 'run:x'])
  })

  it('remembers across a reload and keeps only the newest', async () => {
    const { withClosed, withoutClosed } = await import('../../lib/closedChats')
    let all = {}
    for (let i = 0; i < 510; i++) all = withClosed(all, `session:${i}`, { at: new Date(i * 1000).toISOString(), rank: 0 })
    expect(Object.keys(all)).toHaveLength(500)
    expect(all).not.toHaveProperty(['session:0'])
    expect(all).toHaveProperty(['session:509'])
    expect(withoutClosed(all, 'session:509')).not.toHaveProperty(['session:509'])
  })

  it('takes a closed chat off the sidebar, says how many, and search still finds it', async () => {
    const store = await import('../../state/store')
    const { Sidebar } = await import('../../shell/Sidebar')
    store.setState({ view: { name: 'chats', filter: 'all', chat: 'session:sess_direct' } })
    expect(renderToStaticMarkup(createElement(Sidebar))).toContain('Pricing ideas')
    // the open chat stays listed; once you leave it, it is gone
    store.closeChat('session:sess_direct', { at: T, rank: 0 })
    expect(renderToStaticMarkup(createElement(Sidebar))).toContain('Pricing ideas')
    store.setState({ view: { name: 'chats', filter: 'all', chat: 'agent:agt_julia' } })
    const html = renderToStaticMarkup(createElement(Sidebar))
    expect(html).not.toContain('Pricing ideas')
    expect(html).toContain('data-chatux="closed-more"')
    expect(html).toContain('>1 closed<')
    const { filterRows } = await import('./ChatList')
    expect(filterRows([{ ...(session('sess_direct', T) as object), session: chat('sess_direct', { title: 'Pricing ideas' }) } as never], 'all', 'pricing')).toHaveLength(1)
    store.reopenChat('session:sess_direct')
    expect(store.getState().closedChats).toEqual({})
    expect(renderToStaticMarkup(createElement(Sidebar))).toContain('Pricing ideas')
  })
})

describe('New task in All companies (CHAT-UI.md §12)', () => {
  it('opens the main chat at once: no sheet asking who or where', async () => {
    const { ChatsView } = await import('../../views/ChatsView')
    const store = await import('../../state/store')
    const before = store.getState().activeCompanyId
    store.setState({ activeCompanyId: 'all' })
    const html = renderToStaticMarkup(createElement(ChatsView, { chat: 'new' }))
    expect(html).toContain('data-chatux="new-pane"')
    expect(html).toContain('placeholder="Ask across all your companies')
    store.setState({ activeCompanyId: before })
  })
})

describe('one list of chats (CHAT-UI.md §9)', () => {
  it('no sections and no Show more: the sidebar is only the chats', async () => {
    const { Sidebar } = await import('../../shell/Sidebar')
    const html = renderToStaticMarkup(createElement(Sidebar))
    for (const label of ['With the team', 'One-on-one', 'Tasks', 'Agent sessions']) expect(html).not.toContain(`aria-label="${label}"`)
    expect(html).not.toContain('cx-side-group')
    expect(html).not.toContain('data-chatux="group-more"')
    expect(html).toContain('Pricing ideas')
  })
})

describe('Orca-simple Chats sidebar', () => {
  it('pulls each project’s chats together where its newest chat is, loose chats stay in place', async () => {
    const { groupByProject } = await import('./ChatsSidebar')
    const s = (key: string, repoId: string | null) => ({ key, kind: 'session', session: { id: key, repoId }, companyId: 'co', live: false, at: '' }) as never
    const out = groupByProject([s('a', 'shop'), s('b', null), s('c', 'site'), s('d', 'shop')])
    expect(out.map((e) => (e.kind === 'row' ? e.row.key : `${e.repoId}:${e.rows.map((r) => r.key).join(',')}`))).toEqual(['shop:a,d', 'b', 'site:c'])
  })
})
