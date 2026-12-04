/**
 * CLI-FIRST.md §10: the `hive` server's hq_* tools run as registry commands (one copy). The broker hands a General
 * chat's hq_* call here; it goes through dispatch as that chat (caller general) and comes back in the tool's old shape.
 */
import type { Id } from '../../shared/types'
import { aliasOutcome, MCP_ALIASES } from '../../shared/commands/mcp'
import type { CommandLayer } from './dispatch'

export async function callHqAlias(layer: CommandLayer, sessionId: Id, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const alias = MCP_ALIASES[tool]
  if (!alias) throw new Error(`Unknown tool: ${tool}`)
  // the broker's signal: an interrupted General chat stops a hq_chat_result wait at once (as Hq.result did)
  const r = await layer.call({ v: 1, command: alias.command.split(' '), args: alias.args(args) }, { kind: 'caller', caller: { kind: 'general', sessionId, personId: 'founder' }, ownerId: sessionId, ...(signal ? { signal } : {}) })
  const o = aliasOutcome(alias, r)
  if (!o.ok) throw new Error(o.message)
  return (o.value && typeof o.value === 'object' && !Array.isArray(o.value) ? o.value : { value: o.value }) as Record<string, unknown>
}
