/**
 * CLI-FIRST.md §11 (workflow run: "agents: author run grants"): the agent path of commands whose window handler
 * assumes the founder. An agent's `workflow run` goes through the author broker exactly like hive_workflow_run: a
 * standing grant pinned to the workflow's content runs it, otherwise the founder gets the broker's approval card.
 * There is one copy of that rule (AuthorBroker.run); this only finds the broker's owner for the caller.
 */
import { HiveError } from '../../shared/errors'
import type { Caller } from '../../shared/commands/types'
import type { DraftOwner } from '../author/drafts'
import type { AgentRoute } from './dispatch'

export interface AgentRouteDeps {
  /** AuthorBroker.run */
  run(owner: string | DraftOwner, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>
  /** the broker's owner for a step (a run's headless step), null if unknown */
  stepOwner(c: { runId: string; stepId: string; taskId: string | null }): DraftOwner | null
  /** the founder-window handler (prompt runs: limits already applied by the layer) */
  invoke(channel: 'runs:start', req: unknown): Promise<unknown>
  /** carries the caller's business across the broker's awaits (author/wire.ts authorCompany) */
  inCompany<T>(companyId: string | null, fn: () => Promise<T>): Promise<T>
}

/** The broker's owner of a non-founder caller: its session, else its step. */
export function brokerOwnerOf(c: Caller, d: Pick<AgentRouteDeps, 'stepOwner'>): string | DraftOwner | null {
  if (c.kind === 'founder') return null
  if (c.sessionId) return c.sessionId
  if (c.stepId && c.runId) return d.stepOwner({ runId: c.runId, stepId: c.stepId, taskId: c.kind === 'task' ? c.taskId : null })
  return null
}

export function makeAgentRoutes(d: AgentRouteDeps): Record<string, AgentRoute> {
  return {
    'runs:start': async (req, ctx) => {
      const target = (req as { target?: { kind?: string; workflowId?: string; inputs?: Record<string, string> } }).target
      if (target?.kind !== 'workflow') return d.invoke('runs:start', req)
      const owner = brokerOwnerOf(ctx.caller, d)
      if (!owner) throw new HiveError('forbidden', 'Only an agent chat or a workflow step can run a workflow; ask the founder')
      return d.inCompany(ctx.companyId, () => d.run(owner, { workflow_id: target.workflowId, inputs: target.inputs ?? {}, wait_s: 0 }, new AbortController().signal))
    }
  }
}
