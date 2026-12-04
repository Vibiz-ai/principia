/**
 * CLI-FIRST.md §5: an approval card is an Ask, and an Ask hangs on a live agent (asks.agent_id). A shell terminal (or
 * any session Principia tracks no agent for) has no agents row, so its card had nowhere to go and could only expire.
 * The card's root is then made for it: one idle, seen `session` agent for that session, which the card makes Needs you.
 */
import { newId } from '../../shared/ids'
import type { AgentNode } from '../../shared/live'
import type { Session } from '../../shared/types'

export interface AskRootDeps {
  rootOfSession(sessionId: string): AgentNode | null
  rootOfStep(stepId: string): AgentNode | null
  getSession(sessionId: string): Pick<Session, 'id' | 'adapter' | 'repoId' | 'cwd' | 'title'> | null
  insertAgent(a: AgentNode): AgentNode
  /** a root made earlier for a caller with no session (see `caller` below), to reuse it */
  getAgent?(id: string): AgentNode | null
  now?(): Date
}

/**
 * A caller with no session and no step (the founder's paired terminal, founder/cli) gets one root of its own, kept
 * for the app's life, so its cards (founder-only writes, irreversible --yes) reach Needs you, ⌘J and the phone too.
 */
export interface AskRootCaller {
  /** stable key: "founder/cli" */
  key: string
  /** what Needs you calls it: "Terminal" */
  title: string
  cwd: string
}
const callerRoots = new Map<string, string>()
/** tests: forget the roots made for callers with no session */
export function resetCallerRoots(): void {
  callerRoots.clear()
}

/** The live agent an approval card for this caller hangs on; made for a session that has none. */
export function askRootFor(d: AskRootDeps, sessionId: string | null, stepId: string | null, caller?: AskRootCaller): AgentNode | null {
  const found = (sessionId ? d.rootOfSession(sessionId) : null) ?? (stepId ? d.rootOfStep(stepId) : null)
  if (found) return found
  if (!sessionId) {
    if (stepId || !caller) return null
    const known = callerRoots.get(caller.key)
    const again = known && d.getAgent ? d.getAgent(known) : null
    if (again) return again
    const made = makeRoot(d, { sessionId: null, adapter: 'shell', repoId: null, cwd: caller.cwd, title: caller.title })
    callerRoots.set(caller.key, made.id)
    return made
  }
  const s = d.getSession(sessionId)
  if (!s) return null
  return makeRoot(d, { sessionId: s.id, adapter: s.adapter, repoId: s.repoId ?? null, cwd: s.cwd, title: s.title })
}

function makeRoot(d: AskRootDeps, s: { sessionId: string | null; adapter: AgentNode['provider']; repoId: string | null; cwd: string; title: string }): AgentNode {
  const ts = (d.now?.() ?? new Date()).toISOString()
  const id = newId('agent')
  return d.insertAgent({
    id,
    kind: 'session',
    parentId: null,
    rootId: id,
    sessionId: s.sessionId,
    runId: null,
    stepId: null,
    provider: s.adapter,
    repoId: s.repoId,
    cwd: s.cwd,
    title: s.title,
    agentType: null,
    externalId: null,
    toolUseId: null,
    model: null,
    depth: 0,
    background: false,
    attribution: 'exact',
    // idle and seen: only the card itself counts as Needs you
    status: 'idle',
    needs: null,
    seen: true,
    activity: null,
    lastTool: null,
    toolCount: 0,
    memReads: 0,
    filesTouched: [],
    tokensIn: null,
    tokensOut: null,
    costUsd: null,
    modelUsage: null,
    report: null,
    startedAt: ts,
    updatedAt: ts,
    endedAt: null
  })
}
