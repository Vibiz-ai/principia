/**
 * CLI-FIRST.md §4, the coarse part of the matrix (pure): may this caller run this command at all? Used by dispatch
 * (before ids are resolved), by agent-context (an agent never sees a command it would be refused) and later by the
 * generated MCP tools. The fine part (which business an id belongs to, `mine`, task trees) is in main/commands/scope.ts.
 */
import { audienceAllowed } from './registry'
import type { Caller, CommandSpec } from './types'

/** Nouns General never reaches: a business's keys, memory and connections (shared/hq.ts). */
export const GENERAL_NEVER = new Set(['keys', 'memory', 'connection'])

/** null = allowed; otherwise the plain reason. */
export function refusal(spec: CommandSpec, caller: Caller): string | null {
  const name = spec.path.join(' ')
  if (!audienceAllowed(spec, caller)) {
    return spec.audience === 'ui' ? `${name} is only in the Mac window` : `${name} is for the founder only`
  }
  if (caller.kind === 'founder') return null
  if (spec.scope === 'founder') return `${name} is for the founder only`
  if (spec.scope === 'any') return null
  const noun = spec.path[0]!
  if (caller.kind === 'general') {
    if (GENERAL_NEVER.has(noun) || (noun === 'search' && spec.path[1] === 'memory')) return 'General cannot reach a business\'s keys, memory or connections'
    if (spec.risk !== 'read' && !spec.general && spec.scope !== 'general' && spec.scope !== 'mine') return `General starts work in a business; ${name} runs inside the business`
    return null
  }
  if (spec.scope === 'general' && spec.risk !== 'read') return `${name} is for the founder and General`
  if (caller.kind === 'slack') {
    if (noun === 'browser') return 'A Slack run has no browser'
    if (spec.risk !== 'read' && !spec.slack) return `A Slack run cannot ${name}`
    // a Slack run starts no agent work, except what the Slack toolset is for (slack start-session: a flagged write)
    if (spec.startsAgent && !spec.slack) return `A Slack run cannot ${name}`
  }
  if (caller.kind === 'task' && spec.risk !== 'read' && spec.scope !== 'mine' && noun !== 'task') return 'A task run changes only its own task and its children'
  return null
}

/**
 * The spec a request actually runs as (§1.2): commands over a union of ops (memory vault, memory proposals) read for
 * their read ops and write for the rest; founder-only ops leave the agent audience; some ops need an approval from
 * anyone else (a spend cap). Specs without `ops` come back unchanged.
 */
export function effectiveSpec(spec: CommandSpec, req: unknown): CommandSpec {
  if (!spec.ops) return spec
  const op = req && typeof req === 'object' ? (req as Record<string, unknown>)[spec.ops.key] : undefined
  if (typeof op === 'string' && spec.ops.read.includes(op)) return { ...spec, risk: 'read' }
  const founder = typeof op === 'string' && !!spec.ops.founder?.includes(op)
  const approval = typeof op === 'string' ? spec.ops.agentApproval?.[op] : undefined
  return {
    ...spec,
    risk: 'write',
    ...(founder ? { audience: 'human' as const, scope: 'founder' as const } : {}),
    ...(approval ? { agentApproval: approval } : {})
  }
}
