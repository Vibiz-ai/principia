/**
 * CLI-FIRST.md §12.4: the founder's paired terminal token is a file any process of the founder can read (an agent's
 * too), so a call on it alone never decides what only the founder may decide. Founder-only writes and irreversible
 * commands from a paired terminal are confirmed on the Mac or the phone first; approvals are approved only there.
 * Shared and pure (dispatch decides, the CLI sizes its wait).
 */
import { pathKey } from './registry'
import type { CommandSpec } from './types'

/** How long a paired terminal waits for the founder's tap on the Mac or the phone (and the card's life). */
export const TERMINAL_CONFIRM_S = 120
/** Founder-only writes a paired terminal may run without a confirm: each only stops, refuses or signs out. */
export const TERMINAL_NO_CONFIRM = new Set(['logout', 'approval deny', 'app cli-devices deny', 'app cli-devices revoke', 'app providers sign-in-cancel', 'app update check', 'backup create'])

/** §12.4: a paired terminal's call that the founder confirms on the Mac or phone first. */
export function needsPresence(spec: CommandSpec): boolean {
  if (spec.risk === 'irreversible') return true
  return spec.risk === 'write' && spec.audience !== 'agent' && !TERMINAL_NO_CONFIRM.has(pathKey(spec.path))
}

