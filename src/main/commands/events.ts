/**
 * CLI-FIRST.md §9 (scoping only in the foundation): which business an event belongs to, and whether a caller may see
 * it. `watch` / `wait` stream the same events the window gets (ipc onEmit), filtered by this.
 */
import { PERSONAL_COMPANY_ID } from '../../shared/company'
import type { Caller } from '../../shared/commands/types'
import { callerCompany } from '../../shared/commands/types'
import { WATCH_EXCLUDED } from './composites'
import { idsOf, ownsEntity, type ScopeHost } from './scope'

/** The business of an event: its payload's companyId, else the first id in it that resolves; 'global' when none. */
export function eventCompany(event: string, payload: unknown, host: ScopeHost): string | 'global' {
  const p = payload as Record<string, unknown> | null
  if (p && typeof p === 'object') {
    const direct = p.companyId
    if (typeof direct === 'string') return direct
    for (const k of ['session', 'run', 'ask', 'agent', 'task', 'message']) {
      const inner = p[k] as Record<string, unknown> | undefined
      if (inner && typeof inner === 'object' && typeof inner.companyId === 'string') return inner.companyId
    }
    for (const x of idsOf(p)) {
      const co = host.companyOf(x.kind, x.id)
      if (co) return co
    }
    // an entity row (session, run, ask) carries its own id
    if (typeof p.id === 'string') {
      for (const x of idsOf({ id: p.id })) {
        const co = host.companyOf(x.kind, x.id)
        if (co) return co
      }
    }
  }
  void event
  return 'global'
}

/** May this caller see this event on watch? The founder and General: all; others: their business's only. */
export function eventVisible(caller: Caller, event: string, company: string | 'global'): boolean {
  if (WATCH_EXCLUDED.has(event)) return false
  if (caller.kind === 'founder' || caller.kind === 'general') return true
  const own = callerCompany(caller)
  return company !== 'global' && company === (own ?? PERSONAL_COMPANY_ID)
}

/**
 * §11 "chat list: B (agents: M)", "ask list: M": a business caller's watch carries its own chats' and asks' events
 * (and those of what it started), never a sibling session's. Events about no session (tasks, the board) pass.
 */
export function eventOwned(caller: Caller, event: string, payload: unknown, host: ScopeHost): boolean {
  if (caller.kind === 'founder' || caller.kind === 'general') return true
  const p = payload as Record<string, unknown> | null
  if (!p || typeof p !== 'object') return true
  const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
  const inner = (k: string): Record<string, unknown> | null => (p[k] && typeof p[k] === 'object' ? (p[k] as Record<string, unknown>) : null)
  const session = event.startsWith('session:') ? (str(p.id) ?? str(inner('session')?.id) ?? str(p.sessionId)) : (str(p.sessionId) ?? str(inner('session')?.id) ?? str(inner('ask')?.sessionId))
  const ask = event.startsWith('ask:') ? (inner('ask') ?? p) : null
  const run = str(ask?.runId)
  const step = str(ask?.stepId)
  if (!session && !run && !step) return true
  return (!!session && ownsEntity(caller, 'session', session, host)) || (!!run && ownsEntity(caller, 'run', run, host)) || (!!step && ownsEntity(caller, 'step', step, host))
}
