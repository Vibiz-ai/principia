/**
 * CLI-FIRST.md §13.6: `cmd:run`, the Mac window's door into the command layer. A command path plus its args runs
 * through dispatch() as founder/ui: the same pipeline (scope, request ids, paging, audit) the CLI and agents use.
 */
import { handle } from '../ipc'
import { commandLayer } from '../commands/hooks'
import { FOUNDER_UI, type CallResult } from '../../shared/commands/types'
import { COMMAND_SCHEMA_STRING } from '../../shared/commands/version'

export function registerCmdHandlers(): void {
  handle('cmd:run', async (req): Promise<CallResult> => {
    const command = typeof req.command === 'string' ? req.command.trim().split(/\s+/) : req.command
    const layer = commandLayer()
    if (!layer)
      return { ok: false, error: { code: 'unreachable', message: 'The command layer is not running in this Principia.' }, meta: { command: command.join(' '), requestId: req.requestId ?? null, caller: 'founder/ui', schema: COMMAND_SCHEMA_STRING } }
    return layer.call(
      {
        v: 1,
        schema: COMMAND_SCHEMA_STRING,
        command,
        args: req.args ?? {},
        ...(req.requestId ? { requestId: req.requestId } : {}),
        ...(req.cursor ? { cursor: req.cursor } : {}),
        ...(req.limit ? { limit: req.limit } : {})
      },
      { kind: 'caller', caller: FOUNDER_UI }
    )
  })
}
