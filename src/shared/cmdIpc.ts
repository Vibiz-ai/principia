/**
 * CLI-FIRST.md §13.6: the Mac window's door into the command layer. `cmd:run` takes a command path (the same words the
 * `principia` CLI takes) and runs it through dispatch() as founder/ui: the window is one client of the registry, like
 * the CLI, MCP, the phone and Slack. The per-channel facade (`window.hive.<domain>.<method>`) goes through the same
 * layer (`CommandLayer.ui`); `cmd:run` adds the composite commands (activity, business show, worktree create…) and
 * request ids for the window's writes.
 */
import type { CallResult } from './commands/types'

export interface CmdRunRequest {
  /** ['task', 'create'] or 'task create' */
  command: string | string[]
  args?: Record<string, unknown>
  /** a write's request id: a retried click replays the first outcome (§6) */
  requestId?: string
  cursor?: string
  limit?: number
}

export interface CmdInvokeMap {
  'cmd:run': [CmdRunRequest, CallResult]
}
export const CMD_CHANNELS = ['cmd:run'] as const satisfies readonly (keyof CmdInvokeMap)[]
