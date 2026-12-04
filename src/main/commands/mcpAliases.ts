/**
 * CLI-FIRST.md §10: the `hive` server's hq_* tools run as registry commands (one copy). The broker hands a General
 * chat's hq_* call here; it goes through dispatch as that chat (caller general) and comes back in the tool's old shape.
 */
import type { Id } from '../../shared/types'
import type { LiveOwner } from '../../shared/engine'
import { aliasOutcome, MCP_ALIASES } from '../../shared/commands/mcp'
import { HIVE_TOOL_COMMANDS } from '../../shared/commands/hiveTools'
import type { DB } from '../db'
import type { CommandLayer } from './dispatch'
import { resolveOwnerCaller } from './callers'

export async function callHqAlias(layer: CommandLayer, sessionId: Id, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const alias = MCP_ALIASES[tool]
  if (!alias) throw new Error(`Unknown tool: ${tool}`)
  // the broker's signal: an interrupted General chat stops a hq_chat_result wait at once (as Hq.result did)
  const r = await layer.call({ v: 1, command: alias.command.split(' '), args: alias.args(args) }, { kind: 'caller', caller: { kind: 'general', sessionId, personId: 'founder' }, ownerId: sessionId, ...(signal ? { signal } : {}) })
  const o = aliasOutcome(alias, r)
  if (!o.ok) throw new Error(o.message)
  return (o.value && typeof o.value === 'object' && !Array.isArray(o.value) ? o.value : { value: o.value }) as Record<string, unknown>
}

/**
 * CLI-FIRST.md §1 rule 4: a `hive` server tool (task_*, company_*, slack_*, hive_workflow_*) as its registry command,
 * through dispatch as the tool's owner (its session, or its step). The answer is the tool's own; a refusal is thrown as
 * the message the tool always gave. `hints` are the line's cross-checks, which the tool still applies.
 */
export async function callHiveTool(layer: CommandLayer, db: DB, owner: LiveOwner, tool: string, args: Record<string, unknown>, hints: object, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const c = HIVE_TOOL_COMMANDS[tool]
  if (!c) throw new Error(`Unknown tool: ${tool}`)
  const ownerId = 'sessionId' in owner ? owner.sessionId : owner.stepId
  const caller = resolveOwnerCaller(db, ownerId)
  if (!caller) throw new Error('This session is not known to Principia. Restart it.')
  const r = await layer.call({ v: 1, command: c.path.split(' '), args: { ...args, [HIVE_LINE_KEY]: hints } }, { kind: 'caller', caller, ownerId, ...(signal ? { signal } : {}) })
  if (!r.ok) throw new Error(r.error.hint ? `${r.error.message} (${r.error.hint})` : r.error.message)
  if (r.status === 'waiting_for_you') return { status: 'waiting_for_you', approval: r.approval, note: 'The founder must approve this in Principia first.' }
  if (r.status === 'in_progress') return { status: 'in_progress' }
  const v = r.result
  return (v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v }) as Record<string, unknown>
}

/** Where a gated tool call carries its line's cross-checks into the composite (never an identity). */
export const HIVE_LINE_KEY = '__line'
