/**
 * CLI-FIRST.md §13.6.1: a founder-only command from a paired terminal waits on an approval card whose root has no
 * session and no run (askRoot.ts "Terminal"). The Agents page shows it with Approve and Deny (⌘J and the status bar's
 * "needs you" land there); before, no page rendered it.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentNode, Ask } from '@shared/live'
import type { AuthorDraft } from '@shared/authoring'

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  const useSyncExternalStore = <T,>(sub: (cb: () => void) => () => void, get: () => T): T => actual.useSyncExternalStore(sub, get, get)
  return { ...actual, default: { ...actual, useSyncExternalStore }, useSyncExternalStore }
})
vi.stubGlobal('window', { hive: { on: () => () => {} }, addEventListener: () => {}, removeEventListener: () => {}, innerHeight: 900, innerWidth: 1440 })
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })

const T = new Date(Date.now() - 60_000).toISOString()
const root = { id: 'agent_term', kind: 'session', parentId: null, rootId: 'agent_term', sessionId: null, runId: null, stepId: null, provider: 'shell', repoId: null, cwd: '/', title: 'Terminal', agentType: null, externalId: null, toolUseId: null, model: null, depth: 0, background: false, attribution: 'exact', status: 'idle', needs: null, seen: true, activity: null, lastTool: null, toolCount: 0, memReads: 0, filesTouched: [], tokensIn: null, tokensOut: null, costUsd: null, modelUsage: null, report: null, startedAt: T, updatedAt: T, endedAt: null } as unknown as AgentNode
const ask = (p: Partial<Ask> = {}): Ask => ({ id: 'ask_term', agentId: 'agent_term', rootId: 'agent_term', sessionId: null, runId: null, stepId: null, provider: 'shell', kind: 'command', channel: 'cli', title: 'Run `business create --name Harbor`?', detail: 'From your paired terminal', toolName: null, toolInput: null, question: null, options: [{ id: 'approve', label: 'Approve', kind: 'allow' }, { id: 'deny', label: 'Deny', kind: 'deny' }], status: 'open', answer: null, answeredVia: null, createdAt: T, answeredAt: null, expiresAt: null, cmdApprovalId: 'apr_1', ...p }) as Ask

beforeAll(async () => {
  const store = await import('../../state/store')
  store.setState({ ready: true, settings: { experimental: { companies: false, departments: false }, sidebarNav: {} } as never, agents: { agent_term: root }, asks: { ask_term: ask() } } as never)
})

describe('the Agents page shows the cards with no chat to sit in', () => {
  it('a paired terminal\'s command card renders with Approve and Deny', async () => {
    const { NeedsYouCards } = await import('./NeedsYouCards')
    const html = renderToStaticMarkup(createElement(NeedsYouCards, { scope: null }))
    expect(html).toContain('data-agents="needs-you"')
    expect(html).toContain('business create --name Harbor')
    expect(html).toContain('Approve')
    expect(html).toContain('Deny')
  })
  it('TeamView mounts it with Departments off (the default) too', async () => {
    const { TeamView } = await import('../../views/TeamView')
    const html = renderToStaticMarkup(createElement(TeamView))
    expect(html).toContain('Turn on departments')
    expect(html).toContain('business create --name Harbor')
  })
  it('only sessionless, runless open asks in scope; chats and runs show their own', async () => {
    const { sessionlessAsks } = await import('./NeedsYouCards')
    const inScope = new Set(['a1', 'a2', 'a3', 'a4'])
    const list = [ask({ id: 'a1' }), ask({ id: 'a2', sessionId: 's_1' }), ask({ id: 'a3', runId: 'run_1' }), ask({ id: 'a4', status: 'answered' }), ask({ id: 'a5' })]
    expect(sessionlessAsks(list, inScope).map((a) => a.id)).toEqual(['a1'])
  })
  it('openApproval\'s focused draft shows even when decided; pending ones are not repeated', async () => {
    const { draftsToShow } = await import('./NeedsYouCards')
    const d = (id: string, status: AuthorDraft['status'] = 'pending'): AuthorDraft => ({ id, status }) as AuthorDraft
    expect(draftsToShow([d('d1')], d('d2', 'approved')).map((x) => x.id)).toEqual(['d2', 'd1'])
    expect(draftsToShow([d('d1')], d('d1')).map((x) => x.id)).toEqual(['d1'])
    expect(draftsToShow([], null)).toEqual([])
  })
})
