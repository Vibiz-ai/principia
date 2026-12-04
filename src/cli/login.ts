/**
 * CLI-FIRST.md §12.4: `principia login` pairs this terminal as the founder. Outside every Principia session only: it
 * reaches the app's own socket with no token, asks to pair, prints the 4-digit code Principia shows on the Mac, and
 * waits for the founder's Approve. The founder token it gets is written to `<userData>/cli/founder.token` (0600, in a
 * 0700 folder); every later `principia …` from this terminal uses it. `principia logout` revokes it and removes the file.
 */
import type { CallResult } from '../shared/commands/types'
import { EXIT, exitCodeOf } from '../shared/commands/types'
import { COMMAND_SCHEMA_STRING } from '../shared/commands/version'
import type { CliIo } from './run'

export const LOGIN_WAIT_MS = 130_000

export interface LoginIo {
  /** writes the founder token file (0600); returns its path */
  saveToken(token: string): string
  /** removes it; true when there was one */
  removeToken(): boolean
  /** "ana@macbook (ttys003)": what the Mac card calls this terminal */
  label(): string
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`)
  if (i >= 0 && args[i + 1] && !args[i + 1]!.startsWith('--')) return args[i + 1]
  const eq = args.find((a) => a.startsWith(`--${name}=`))
  return eq ? eq.slice(name.length + 3) : undefined
}

export async function runLogin(args: readonly string[], io: CliIo, socket: string | null): Promise<number> {
  const json = args.includes('--json')
  if (io.env.HIVE_SPAWN_ID) {
    io.err('principia: login pairs the founder\'s own terminal; it cannot run inside a Principia session')
    return EXIT.forbidden
  }
  if (!io.login) {
    io.err('principia: this build cannot pair a terminal')
    return EXIT.error
  }
  if (!socket) {
    io.err('principia: Principia is not reachable (is it running? principia serve starts it)')
    return EXIT.unreachable
  }
  const label = flagValue(args, 'name') ?? io.login.label()
  let start: CallResult
  try {
    start = await io.call(socket, { v: 1, schema: COMMAND_SCHEMA_STRING, command: ['login'], args: { label } }, 15_000)
  } catch (e) {
    io.err(`principia: Principia is not reachable (${e instanceof Error ? e.message : String(e)})`)
    return EXIT.unreachable
  }
  if (!start.ok || start.status) {
    if (json) io.out(JSON.stringify(start))
    else if (!start.ok) io.err(`principia: ${start.error.message}`)
    return exitCodeOf(start)
  }
  const s = start.result as { pairingId: string; code: string; secret: string; expiresAt: string }
  if (json) io.err(JSON.stringify({ pairingId: s.pairingId, code: s.code, expiresAt: s.expiresAt }))
  else io.err(`Code ${s.code}\nPrincipia shows the same code on your Mac: check it, then click Approve. Waiting (2 minutes)…`)
  let done: CallResult
  try {
    done = await io.call(socket, { v: 1, schema: COMMAND_SCHEMA_STRING, command: ['login', 'wait'], args: { pairingId: s.pairingId, secret: s.secret } }, LOGIN_WAIT_MS)
  } catch (e) {
    io.err(`principia: Principia is not reachable (${e instanceof Error ? e.message : String(e)})`)
    return EXIT.unreachable
  }
  if (!done.ok || done.status) {
    if (json) io.out(JSON.stringify(done))
    else if (!done.ok) io.err(`principia: ${done.error.message}`)
    return exitCodeOf(done)
  }
  const r = done.result as { token: string; tokenId: string; label: string }
  const file = io.login.saveToken(r.token)
  if (json) io.out(JSON.stringify({ ok: true, result: { paired: true, id: r.tokenId, label: r.label, file } }))
  else io.out(`Paired as the founder (${r.tokenId}). Try: principia business list\nprincipia logout ends it.`)
  return EXIT.ok
}

/**
 * After `principia logout`: the founder's own terminal drops its file once the app ended the token (or no longer knows
 * it). A refusal (forbidden) never removes the file: an agent's logout must not sign the founder out. `ownsFile` is false
 * inside a Principia session or when the token came from PRINCIPIA_TOKEN rather than the founder's file.
 */
export function afterLogout(io: CliIo, r: CallResult | null, json: boolean, ownsFile = true): number {
  if (r && !r.ok && r.error.code === 'forbidden') {
    if (!json) io.err(`principia: ${r.error.message}`)
    return EXIT.forbidden
  }
  const ended = !!r && (r.ok || r.error.code === 'token_expired')
  const removed = ownsFile && ended ? (io.login?.removeToken() ?? false) : false
  if (r && r.ok) return EXIT.ok
  if (r && !r.ok && r.error.code === 'token_expired') {
    if (!json) io.out(removed ? 'Signed out (this terminal\'s token had already ended).' : 'This terminal is not paired.')
    return EXIT.ok
  }
  return r ? exitCodeOf(r) : EXIT.error
}
