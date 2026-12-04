/**
 * CLI-FIRST.md §13.6: the window is one client of the command layer. `cmd('task create', args)` runs the same command
 * the `principia` CLI runs, through preload `window.hive.cmd.run` → IPC `cmd:run` → dispatch() as founder/ui (scope,
 * request ids, paging, audit). `commandLine()` is the line that does the same from a terminal ("Copy as command").
 *
 * The per-channel facade (`hive.<domain>.<method>`) also ends in dispatch (CommandLayer.ui), unpaged; views use it for
 * the window's own lists and use cmd() for composite commands and anything new.
 */
import { byPath, pathKey } from '@shared/commands/registry'
import { formatCommand } from '@shared/commands/argv'
import type { CallMeta, CallResult, CommandSpec } from '@shared/commands/types'
import type { RendererHiveError } from './hive'

/** read at call time, so the pure parts (commandLine) load in tests without a window */
const hive = (): Window['hive'] => window.hive

export class CommandError extends Error implements RendererHiveError {
  constructor(
    readonly code: RendererHiveError['code'],
    message: string,
    readonly hint?: string
  ) {
    super(message)
    this.name = 'HiveError'
  }
}

function specOf(path: string): CommandSpec {
  const spec = byPath(path.trim().split(/\s+/))
  if (!spec) throw new CommandError('bad_request' as RendererHiveError['code'], `Unknown command: ${path}`)
  return spec
}

/** A request id for one of the window's writes (§6: a retried request replays its first outcome). */
export function newRequestId(): string {
  const b = new Uint8Array(12)
  crypto.getRandomValues(b)
  return `ui_${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}`
}

export interface CmdOptions {
  requestId?: string
  cursor?: string
  limit?: number
}

/** The full answer of a command (its meta: next cursor, audit id, replayed). Errors are thrown as CommandError. */
export async function cmdCall(path: string, args: Record<string, unknown> = {}, o: CmdOptions = {}): Promise<Extract<CallResult, { ok: true }>> {
  const spec = specOf(path)
  const requestId = o.requestId ?? (spec.risk === 'read' ? undefined : newRequestId())
  const r = await hive().cmd.run({ command: [...spec.path], args, ...(requestId ? { requestId } : {}), ...(o.cursor ? { cursor: o.cursor } : {}), ...(o.limit ? { limit: o.limit } : {}) })
  if (!r.ok) throw new CommandError(r.error.code as RendererHiveError['code'], r.error.message, r.error.hint)
  return r
}

/** Run a command as founder/ui and return its result. */
export async function cmd<T = unknown>(path: string, args: Record<string, unknown> = {}, o: CmdOptions = {}): Promise<T> {
  const r = await cmdCall(path, args, o)
  return ('result' in r ? r.result : null) as T
}

/** One page of a list command. */
export async function cmdPage<T>(path: string, args: Record<string, unknown> = {}, o: CmdOptions = {}): Promise<{ rows: T[]; next: string | null; meta: CallMeta }> {
  const r = await cmdCall(path, args, o)
  const rows = ('result' in r && Array.isArray(r.result) ? r.result : []) as T[]
  return { rows, next: r.meta.nextCursor ?? null, meta: r.meta }
}

/** `principia task create 'Fix it' --business co_1`: what a click did, as a line for a paired terminal. */
export function commandLine(path: string, args: Record<string, unknown> = {}): string {
  return formatCommand(specOf(path), args)
}

/** The command's own words ("task create"), for labels and tests. */
export const commandName = (path: string): string => pathKey(specOf(path).path)

/** "Copy as command": the line on the clipboard. */
export async function copyCommand(path: string, args: Record<string, unknown> = {}): Promise<string> {
  const line = commandLine(path, args)
  await hive().clipboard.writeText({ text: line })
  const { toast } = await import('../state/store')
  toast(`Copied: ${line.length > 80 ? `${line.slice(0, 79)}…` : line}`)
  return line
}

/** The menu row every action menu carries (§13.6), and its handler. */
export const COPY_AS_COMMAND = { id: 'copy-command', label: 'Copy as Command' } as const
