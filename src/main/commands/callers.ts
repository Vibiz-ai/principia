/**
 * CLI-FIRST.md §3.1: who is calling. Resolved from what Principia knows about the token's owner (its session or step
 * row), never from the request's content (the author broker's rule).
 *   session in co_personal          -> general
 *   session / run holding a task     -> task
 *   run started by a Slack trigger   -> slack
 *   anything else in a business      -> agent
 */
import { PERSONAL_COMPANY_ID } from '../../shared/company'
import type { Caller, PersonId } from '../../shared/commands/types'
import type { DB } from '../db'

interface RunRow {
  id: string
  company_id: string | null
  task_id: string | null
  trigger_ext: string | null
  slack_json: string | null
}

function runRow(db: DB, runId: string): RunRow | undefined {
  try {
    return db.prepare('SELECT id, company_id, task_id, trigger_ext, slack_json FROM runs WHERE id = ?').get(runId) as RunRow | undefined
  } catch {
    return undefined
  }
}

/** The caller an owner (s_… session, st_… step, r_… run) acts as; null when the owner is unknown. */
export function resolveOwnerCaller(db: DB, ownerId: string, personId: PersonId = 'founder'): Caller | null {
  if (ownerId.startsWith('s_')) {
    const s = db.prepare('SELECT id, company_id, task_id, company_agent_id FROM sessions WHERE id = ?').get(ownerId) as
      | { id: string; company_id: string | null; task_id: string | null; company_agent_id: string | null }
      | undefined
    if (!s) return null
    const companyId = s.company_id ?? PERSONAL_COMPANY_ID
    if (companyId === PERSONAL_COMPANY_ID) return { kind: 'general', sessionId: s.id, personId }
    if (s.task_id) return { kind: 'task', companyId, taskId: s.task_id, runId: null, stepId: null, sessionId: s.id, personId }
    return { kind: 'agent', companyId, sessionId: s.id, agentId: s.company_agent_id, runId: null, stepId: null, personId }
  }
  let stepId: string | null = null
  let runId = ownerId
  if (ownerId.startsWith('st_')) {
    const st = db.prepare('SELECT run_id FROM run_steps WHERE id = ?').get(ownerId) as { run_id: string } | undefined
    if (!st) return null
    stepId = ownerId
    runId = st.run_id
  } else if (!ownerId.startsWith('r_')) return null
  const r = runRow(db, runId)
  if (!r) return null
  const companyId = r.company_id ?? PERSONAL_COMPANY_ID
  if (r.trigger_ext === 'slack' || r.slack_json) return { kind: 'slack', companyId, runId: r.id, sessionId: null, stepId, triggerId: null, personId }
  if (companyId === PERSONAL_COMPANY_ID) return { kind: 'general', sessionId: null, runId: r.id, stepId, personId }
  if (r.task_id) return { kind: 'task', companyId, taskId: r.task_id, runId: r.id, stepId, personId }
  return { kind: 'agent', companyId, sessionId: null, agentId: null, runId: r.id, stepId, personId }
}

/**
 * §3.2 "never widens": the child's caller must not reach more than the parent's. Founder and General may start work
 * anywhere; a business caller only in its own business, and a Slack or task caller's children stay that kind.
 */
export function narrowChild(parent: Caller | null, child: Caller): Caller | null {
  if (!parent || parent.kind === 'founder' || parent.kind === 'general') return child
  if (child.kind === 'general' || child.kind === 'founder') return null
  if (child.companyId !== parent.companyId) return null
  if (parent.kind === 'slack' && child.kind !== 'slack') {
    return { kind: 'slack', companyId: child.companyId, runId: child.runId ?? null, sessionId: 'sessionId' in child ? (child.sessionId ?? null) : null, stepId: child.stepId ?? null, triggerId: null, personId: child.personId }
  }
  if (parent.kind === 'task' && child.kind === 'agent') {
    return { kind: 'task', companyId: child.companyId, taskId: parent.taskId, runId: child.runId, stepId: child.stepId, sessionId: child.sessionId, personId: child.personId }
  }
  return child
}
