/**
 * CLI-FIRST.md §2 step 10: the call a handler runs inside (same pattern as authorCompany in author/wire.ts). Handlers
 * that spawn sessions or runs read it to stamp who started them and at what depth (§8.2), and the token minter reads it
 * to make the new owner's token a child of the caller's (§3.2).
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Caller } from '../../shared/commands/types'

export interface CallContext {
  caller: Caller
  /** the command path ('task create') */
  command: string
  requestId: string | null
  /** the caller's token depth (founder/UI: 0) */
  depth: number
  /** the caller's token id (null: the founder through the UI or phone) */
  tokenId: string | null
  /** the caller's owner (its session / step id), stamped on what it starts */
  ownerId: string | null
  auditId: string | null
  /**
   * The command layer already confirmed this call (§5): the founder approved its card, or ran it with `--yes`. A
   * handler's own native confirm is skipped then (a second confirm with no window would freeze main).
   */
  confirmed?: boolean
}

const store = new AsyncLocalStorage<CallContext>()

export function runInCall<T>(ctx: CallContext, fn: () => T): T {
  return store.run(ctx, fn)
}
export function currentCall(): CallContext | null {
  return store.getStore() ?? null
}

/**
 * §8.2: what a session or run row is stamped with when a call creates it: the caller's label when it is not the
 * founder (null = the founder), and the depth of the new work (the caller's token depth; founder/UI: 0).
 */
export function spawnStamp(): { startedBy: string | null; depth: number } | null {
  const c = currentCall()
  if (!c) return null
  if (c.caller.kind === 'founder') return { startedBy: null, depth: 0 }
  return { startedBy: c.ownerId ?? `${c.caller.kind}`, depth: c.depth }
}
