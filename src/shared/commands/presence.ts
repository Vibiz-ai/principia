/**
 * CLI-FIRST.md §3.3 / §12.4: the founder's paired terminal token is a file any process of the founder can read (an
 * agent's too), and a process an agent starts through screen, tmux, osascript or Terminal.app looks exactly like the
 * founder typing, so the socket's peer check cannot be the only guard. A call on that token alone therefore never
 * changes anything: every write (anything that is not a pure read) from a paired terminal is confirmed with one tap on
 * the Mac or the phone first, on a card that shows the exact command and its arguments in full. Reads stay instant.
 * Approvals are approved only on the Mac or the phone. Shared and pure (dispatch decides, the CLI sizes its wait).
 */
import { pathKey } from './registry'
import type { CommandSpec } from './types'

/** How long a paired terminal waits for the founder's tap on the Mac or the phone (and the card's life). */
export const TERMINAL_CONFIRM_S = 120
/**
 * Writes a paired terminal may run without a confirm: each only takes power away from that same terminal (it signs
 * itself out, or ends its own trust window), so a process that borrowed the token gains nothing by running it.
 */
export const TERMINAL_NO_CONFIRM = new Set(['logout', 'app cli-devices untrust'])
/** `app cli-devices trust`: a short window in which a paired terminal's plain writes run without a card (§3.3). */
export const TERMINAL_TRUST_COMMAND = 'app cli-devices trust'
export const TERMINAL_TRUST_MAX_MIN = 60

/** §3.3: a paired terminal's call that the founder confirms on the Mac or phone first: every write. */
export function needsPresence(spec: CommandSpec): boolean {
  if (spec.risk === 'read') return false
  return !TERMINAL_NO_CONFIRM.has(pathKey(spec.path))
}

/**
 * While the founder's tapped "trust this terminal for N minutes" lasts, which of its writes skip the card: plain
 * writes only. Irreversible commands, founder decisions on approvals and the trust command itself always ask.
 */
export function trustSkipsCard(spec: CommandSpec): boolean {
  return spec.risk === 'write' && !spec.approval && pathKey(spec.path) !== TERMINAL_TRUST_COMMAND
}
