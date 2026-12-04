/**
 * QA pass 3 of the UI phase (CLI-FIRST.md §13.6), open bugs as it.fails. Found in a built, isolated instance (temp
 * HIVE_USER_DATA, driven through the renderer's DevTools protocol and the real `principia` CLI). Each it.fails passes
 * once the bug is fixed; flip it to `it` then.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CompanyPassport } from '@shared/company'
import type { AgentNode, Ask } from '@shared/live'
import type { Session } from '@shared/types'

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  const useSyncExternalStore = <T,>(sub: (cb: () => void) => () => void, get: () => T): T => actual.useSyncExternalStore(sub, get, get)
  return { ...actual, default: { ...actual, useSyncExternalStore }, useSyncExternalStore }
})
vi.stubGlobal('window', { hive: { on: () => () => {} }, addEventListener: () => {}, removeEventListener: () => {}, innerHeight: 900, innerWidth: 1440, matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) })
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })

const T = new Date(Date.now() - 60_000).toISOString()
const company = (id: string, name: string, system: string | null): CompanyPassport =>
  ({ id, name, slug: id, color: 'var(--series-1)', sortOrder: 0, system, archivedAt: null, repoIds: [], createdAt: '', updatedAt: '', mission: '', brandVoice: '', audience: '', products: '', goals: '', context: '', constraints: '', autopilot: false, pausedAt: null, taskPrefix: 'AC' }) as CompanyPassport

beforeAll(async () => {
  const store = await import('../state/store')
  const agent = { id: 'chat_acme', kind: 'session', parentId: null, rootId: 'chat_acme', sessionId: 'sess_acme', runId: null, stepId: null, provider: 'claude', repoId: null, cwd: '/', title: 'acme chat', agentType: null, externalId: null, toolUseId: null, model: null, depth: 0, background: false, attribution: 'exact', status: 'needs_you', needs: 'permission', activity: null, lastTool: null, toolCount: 0, memReads: 0, filesTouched: [], tokensIn: null, tokensOut: null, costUsd: null, modelUsage: null, report: null, startedAt: T, updatedAt: T, endedAt: null, companyId: 'co_acme' } as unknown as AgentNode
  const ask = { id: 'ask_acme', agentId: 'chat_acme', rootId: 'chat_acme', sessionId: 'sess_acme', runId: null, stepId: null, provider: 'claude', kind: 'command', channel: 'cli', title: 'An agent in Acme Labs wants to forget its browser cookies', detail: null, toolName: null, toolInput: null, question: null, options: [], status: 'open', answer: null, answeredVia: null, createdAt: T, answeredAt: null, expiresAt: null, companyId: 'co_acme' } as unknown as Ask
  const session = { id: 'sess_acme', title: 'acme shell', profileId: 'p', adapter: 'shell', repoId: null, cwd: '/', status: 'running', pid: 1, cols: 80, rows: 24, exitCode: null, startedAt: T, endedAt: null, companyId: 'co_acme' } as unknown as Session
  store.setState({
    ready: true,
    settings: { experimental: { companies: true, departments: false }, sidebarNav: {} } as never,
    companies: [company('co_acme', 'Acme Labs', null), company('co_personal', 'General', 'personal')],
    companiesLoaded: true,
    agents: { chat_acme: agent },
    asks: { ask_acme: ask },
    sessions: [session],
    tasks: [],
    departments: [],
    companyAgents: [],
    repos: []
  })
})

const statusBar = async (): Promise<string> => {
  const { StatusBar } = await import('./StatusBar')
  return renderToStaticMarkup(createElement(StatusBar as ComponentType<object>, {}))
}

describe('§13.6: General holds the main chat and Needs you, for every business', () => {
  it('in All companies the status bar shows the business card (control)', async () => {
    const store = await import('../state/store')
    store.setState({ activeCompanyId: 'all', view: { name: 'chats', filter: 'all' } })
    expect(await statusBar()).toContain('1 needs you')
  })

  // live: an agent in Acme Labs runs `principia browser cookies clear` and waits on a delete approval. In All companies
  // the status bar says "1 needs you" and ⌘J opens the card. Switch to General (the person icon on the rail): the
  // status bar says only "Idle", ⌘J does nothing, and General's page lists nothing that waits. StatusBar counts
  // useNeeds(companyId) and goNextNeedsYou uses scopeCompanyId(): both treat General (co_personal) as one more
  // business, so the place §13.6 puts Needs you shows none of the businesses' cards.
  it.fails('in General the status bar shows what waits in every business', async () => {
    const store = await import('../state/store')
    store.setState({ activeCompanyId: 'co_personal', view: { name: 'chats', filter: 'all' } })
    expect(await statusBar()).toContain('1 needs you')
  })
})
