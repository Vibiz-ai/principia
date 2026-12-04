/**
 * CLI-FIRST.md §14: the command layer never removes an agent rule. Some channels were written for the founder's window
 * and take the founder's voice from the request (a comment `by: 'human'`) or allow moves only the founder makes (a
 * task to done or canceled; taskTools: "Only the founder marks it done"). For every caller but the founder the request
 * is pinned to the agent's voice here, before the handler runs. The Forum pins its author in its handlers
 * (handlers/forum.ts, forum/actor.ts).
 */
import { randomBytes } from 'node:crypto'
import { HiveError } from '../../shared/errors'
import { pathKey } from '../../shared/commands/registry'
import type { Caller, CommandSpec } from '../../shared/commands/types'
import { browserScopeOf } from './composite/extras'

/** Task moves only the founder makes. */
export const FOUNDER_TASK_STATUSES = new Set(['done', 'canceled'])
/** Where a task an agent files starts (taskTools: triage or todo; backlog is the board's own parking spot). */
export const AGENT_NEW_TASK_STATUSES = new Set(['triage', 'backlog', 'todo'])

const forbidden = (m: string): HiveError => new HiveError('forbidden', m)

/** The holder prefix of an agent-filed task's externalId (taskTools: the session or run that filed it). */
export function agentTaskHolder(caller: Caller): string {
  switch (caller.kind) {
    case 'founder':
      return 'founder'
    case 'task':
      return caller.runId ?? caller.taskId
    default:
      return caller.sessionId ?? caller.runId ?? caller.stepId ?? (caller.kind === 'agent' ? caller.agentId : null) ?? `${caller.kind}-${'companyId' in caller ? caller.companyId : 'any'}`
  }
}

/** `<holder>:<request id>` (a random id when the call names none: nothing replays it then). */
export function agentTaskExternalId(caller: Caller, requestId?: string | null): string {
  return `${agentTaskHolder(caller)}:${requestId ? requestId.slice(0, 120) : randomBytes(8).toString('hex')}`
}

/** Returns the request to run (possibly pinned), or throws forbidden. The founder's requests pass unchanged. */
export function guardAgentArgs(spec: CommandSpec, caller: Caller, req: unknown, requestId?: string | null): unknown {
  if (caller.kind === 'founder' || !req || typeof req !== 'object') return req
  const r = req as Record<string, unknown>
  switch (pathKey(spec.path)) {
    case 'task comment':
      if (r.by === 'human') throw forbidden('An agent comments in its own voice; by "human" is the founder\'s')
      return { ...r, by: 'agent' }
    // the old task file tool's rules (taskTools): an agent's or a Slack run's new task is the agent's (source 'agent'),
    // starts on the board (triage, backlog or todo) and is never filed as already done or canceled
    case 'task create': {
      const t = r.task
      if (!t || typeof t !== 'object' || Array.isArray(t)) return req
      const task = t as Record<string, unknown>
      const status = typeof task.status === 'string' ? task.status : 'todo'
      if (FOUNDER_TASK_STATUSES.has(status)) throw forbidden(`Only the founder files a task as ${status}; file it as todo (or triage) and move it to in_review when the work is built and checked`)
      if (!AGENT_NEW_TASK_STATUSES.has(status)) throw forbidden(`A new task from an agent starts on the board (triage, backlog or todo), not ${status}`)
      // an agent's task is keyed like taskTools' (`<session or run>:<request id>`): the board needs a source key for
      // every non-manual task, the prefix is the caller's own (never one the request names) so notes reach its chat,
      // and a retry under the same request id keys the same task (its args hash stays the same, §6)
      return { ...r, task: { ...task, status, source: 'agent', externalId: agentTaskExternalId(caller, requestId) } }
    }
    case 'task update': {
      const patch = (r.patch ?? {}) as Record<string, unknown>
      if (typeof patch.status === 'string' && FOUNDER_TASK_STATUSES.has(patch.status)) {
        throw forbidden(`Only the founder moves a task to ${patch.status}; move it to in_review when the work is built and checked`)
      }
      return req
    }
    // §14: secret values never leave the window. A cookie's value is a session (Stripe, Gmail…): only the founder
    // reads values; everyone else gets names, domains and sizes
    case 'browser cookies list':
      if (r.values === true) throw forbidden('Cookie values are the founder\'s: an agent sees names, domains and sizes only (drop --values)')
      return { ...r, values: false }
    // §12.5: an agent's browser is its own chat's or task's tabs, whatever scope the request names
    case 'browser state':
    case 'browser goto':
    case 'browser nav':
    case 'browser tab':
      return { ...r, scope: browserScopeOf(caller, {}) }
    case 'browser scopes':
      // every chat's tabs of the business: the founder's (and General's) view only
      if (caller.kind !== 'general') throw forbidden('An agent sees only its own tabs: principia browser state')
      return req
    default:
      return req
  }
}
