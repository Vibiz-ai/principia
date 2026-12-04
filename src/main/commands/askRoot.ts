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
  now?(): Date
}

/** The live agent an approval card for this caller hangs on; made for a session that has none. */
export function askRootFor(d: AskRootDeps, sessionId: string | null, stepId: string | null): AgentNode | null {
  const found = (sessionId ? d.rootOfSession(sessionId) : null) ?? (stepId ? d.rootOfStep(stepId) : null)
  if (found || !sessionId) return found
  const s = d.getSession(sessionId)
  if (!s) return null
  const ts = (d.now?.() ?? new Date()).toISOString()
  const id = newId('agent')
  return d.insertAgent({
    id,
    kind: 'session',
    parentId: null,
    rootId: id,
    sessionId: s.id,
    runId: null,
    stepId: null,
    provider: s.adapter,
    repoId: s.repoId ?? null,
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
