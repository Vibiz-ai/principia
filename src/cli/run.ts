/**
 * CLI-FIRST.md §13.2: the `principia` command line. argv -> one envelope (shared/commands/argv.ts, driven by the
 * registry) -> the local socket -> human text or `--json`, and the exit codes of §2. Inside a Principia session the
 * token and socket come from the env (PRINCIPIA_TOKEN, PRINCIPIA_SOCKET); the token is never on argv. Pure apart from
 * the injected io (tests run it with fakes).
 */
import { needsPresence, TERMINAL_CONFIRM_S } from '../shared/commands/presence'
import { randomBytes } from 'node:crypto'
import { ArgvError, parseArgv } from '../shared/commands/argv'
import { COMMANDS, matchArgv, NOUNS, pathKey } from '../shared/commands/registry'
import type { CallEnvelope, CallResult, CommandSpec } from '../shared/commands/types'
import { EXIT, exitCodeOf, STREAM_APP_CLOSING } from '../shared/commands/types'
import { COMMAND_SCHEMA, COMMAND_SCHEMA_STRING, parseSchema } from '../shared/commands/version'
import { isLocalServe } from './serve'
import { afterLogout, runLogin, type LoginIo } from './login'

export interface CliIo {
  env: Record<string, string | undefined>
  out(s: string): void
  err(s: string): void
  /** one call over the socket; throws Unreachable-like errors (name 'Unreachable') when nobody listens */
  call(socket: string, env: CallEnvelope, timeoutMs: number): Promise<CallResult>
  /** a streaming call (watch); resolves when the stream ends */
  stream(socket: string, env: CallEnvelope, onReply: (r: CallResult) => void, onLine: (l: unknown) => void): Promise<void>
  /** the founder's paired token, when this terminal is not inside a Principia session (§12.4) */
  founderToken?(): string | null
  /** the app's own socket (<userData>/run/principia.sock), for a terminal outside every Principia session */
  defaultSocket?(): string | null
  /** `principia mcp` */
  mcp?(socket: string, token: string | null): Promise<number>
  /** `principia serve` and `serve service …` (src/cli/serve.ts): run by the CLI itself, never over the socket */
  serve?(args: readonly string[]): Promise<number>
  /** §12.4: the founder token file of this terminal (`principia login` / `logout`) */
  login?: LoginIo
  /** §12.2: runs a provider's sign-in in this terminal (`business login`), stdio inherited; resolves with its exit code */
  runInteractive?(argv: readonly string[], env: Record<string, string>): Promise<number>
  /** all of stdin when it is a pipe or a file; null when it is a terminal (nothing piped) */
  readStdin?(): Promise<string | null>
}

const HELP_FLAGS = new Set(['--help', '-h', 'help'])
/** Flags that ask for help anywhere (before `--`); the bare word `help` only where it cannot be an argument. */
const HELP_SWITCHES = new Set(['--help', '-h'])
const ENVELOPE = new Set(['json', 'request-id', 'retry-request', 'limit', 'cursor', 'yes', 'wait', 'business', 'approval-timeout', 'args'])

/**
 * Does this argv ask for help? `--help` / `-h` (before `--`), `principia help …`, or a trailing `help` after words that
 * are not a whole command (`principia task help`). Never `principia chat send s_x help`: there `help` is the text.
 */
export function helpOf(argv: readonly string[]): { help: boolean; args: string[] } {
  const args = [...argv]
  if (args[0] === 'help') return { help: true, args: args.slice(1) }
  const dd = args.indexOf('--')
  const head = dd >= 0 ? args.slice(0, dd) : args
  if (head.some((a) => HELP_SWITCHES.has(a))) return { help: true, args: args.filter((a, i) => !(HELP_SWITCHES.has(a) && (dd < 0 || i < dd))) }
  if (args.length > 1 && args[args.length - 1] === 'help') {
    const before = args.slice(0, -1).filter((a) => !a.startsWith('-'))
    if (!matchArgv(before)) return { help: true, args: args.slice(0, -1) }
  }
  return { help: false, args }
}

/** Is there a `--flag word` whose meaning depends on the flag's type (a switch never takes the word)? */
function ambiguousFlags(spec: CommandSpec, args: readonly string[]): boolean {
  if (spec.flags) return false
  for (let i = 0; i < args.length - 1; i++) {
    const a = args[i]!
    if (a === '--') return false
    if (!a.startsWith('--') || a.includes('=')) continue
    const name = a.slice(2)
    if (ENVELOPE.has(name) || name.startsWith('no-')) continue
    if (!args[i + 1]!.startsWith('--')) return true
  }
  return false
}
const newRequestId = (): string => `r_${randomBytes(9).toString('base64url')}`

/** How long to wait for an answer: longer for commands that wait on purpose. */
export function timeoutFor(spec: CommandSpec, env: CallEnvelope): number {
  const a = (env.args ?? {}) as Record<string, unknown>
  const n = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  let s = 60
  const key = pathKey(spec.path)
  // `wait` and `terminal wait` both wait up to their --timeout (default 600 s, at most 3300 s)
  if (key === 'wait' || key === 'terminal wait') s = Math.min(n(a.timeout, 600), 3300) + 30
  else if (key === 'chat result') s = Math.min(n(a.waitS, n(env.wait, 0)), 600) + 30
  else if (key === 'business setup') s = 420
  else if (key === 'project clone') s = 330
  else if (key === 'worktree pr create') s = 210
  // a founder-only command from a paired terminal waits for the founder's tap on the Mac or the phone
  if (needsPresence(spec)) s = Math.max(s, TERMINAL_CONFIRM_S + 30)
  if (env.wait) s = Math.max(s, Math.min(env.wait, 3300) + 30)
  return s * 1000
}

function topHelp(): string {
  const lines = [`principia: Principia's command line (commands ${COMMAND_SCHEMA_STRING})`, '', 'Usage: principia <noun> <verb> [args] [--flags] [--json]', '', 'Nouns:']
  for (const noun of NOUNS) {
    const of = COMMANDS.filter((c) => c.path[0] === noun && c.audience !== 'ui')
    if (!of.length) continue
    const one = of.length === 1 && of[0]!.path.length === 1
    lines.push(`  ${noun.padEnd(14)} ${one ? of[0]!.summary : `${of.length} commands`}`)
  }
  lines.push(
    '',
    'Run Principia without its window: principia serve (--detach), or as a login service: principia serve service install',
    'Your own terminal: principia login (pairs it as you; the Mac shows a code to approve), principia logout ends it.',
    'Start with: principia agent-context --json   (exactly what you may run here)',
    'Every command: --json (the full answer), --help. Writes: --request-id / --retry-request <id>. Lists: --limit, --cursor.',
    'Exit codes: 0 ok, 1 error, 2 usage, 3 waiting for the founder, 4 version mismatch, 5 forbidden, 6 not reachable, 7 wait timed out, 8 denied or expired.'
  )
  return lines.join('\n')
}

function nounHelp(noun: string): string | null {
  const of = COMMANDS.filter((c) => c.path[0] === noun && c.audience !== 'ui')
  if (!of.length) return null
  const w = Math.max(...of.map((c) => pathKey(c.path).length))
  return [`principia ${noun}:`, ...of.map((c) => `  ${pathKey(c.path).padEnd(w)}  ${c.summary}${c.audience === 'human' ? ' (founder)' : ''}`), '', `principia ${noun} <verb> --help for one command`].join('\n')
}

// ---------- output ----------

const short = (v: unknown, max = 160): string => {
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  if (s === undefined) return ''
  const one = s.replace(/\s+/g, ' ')
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}
function rowLine(x: unknown): string {
  if (!x || typeof x !== 'object') return short(x, 200)
  const r = x as Record<string, unknown>
  const id = r.identifier ?? r.id ?? r.sessionId ?? r.command ?? r.name
  const label = r.title ?? r.name ?? r.summary ?? r.path ?? r.event
  const status = r.status ?? r.outcome ?? r.turn
  const parts = [id, label !== id ? label : undefined, status !== undefined ? `[${short(status, 30)}]` : undefined].filter((p) => p !== undefined && p !== null && p !== '')
  return parts.length ? parts.map((p) => short(p, 90)).join('  ') : short(x, 200)
}
export function humanResult(result: unknown): string {
  if (result === null || result === undefined) return 'OK'
  if (typeof result === 'string') return result
  if (typeof result !== 'object') return String(result)
  if (Array.isArray(result)) return result.length ? result.map(rowLine).join('\n') : '(none)'
  const r = result as Record<string, unknown>
  if (Array.isArray(r.lines) && r.lines.every((l) => typeof l === 'string')) return (r.lines as string[]).join('\n')
  if (typeof r.text === 'string' && Object.keys(r).length <= 4) return r.text
  if (Array.isArray(r.items)) return humanResult(r.items)
  return Object.entries(r)
    .map(([k, v]) => `${k}: ${v !== null && typeof v === 'object' ? short(v) : String(v)}`)
    .join('\n')
}

function printResult(io: CliIo, r: CallResult, json: boolean): void {
  if (r.meta?.warning) io.err(`principia: warning: ${r.meta.warning}`)
  if (json) {
    io.out(JSON.stringify(r, null, 2))
    return
  }
  if (!r.ok) {
    io.err(`principia: ${r.error.message} (${r.error.code})${r.error.hint ? `\n${r.error.hint}` : ''}`)
    return
  }
  if (r.status === 'waiting_for_you') {
    io.out(`Waiting for the founder: ${r.approval.summary}\nApproval ${r.approval.id} (${r.approval.kind.replace('_', ' ')}), expires ${r.approval.expiresAt}\nprincipia wait --for approval --approval ${r.approval.id}`)
    return
  }
  if (r.status === 'in_progress') {
    io.out(`Still running (request ${r.meta.requestId}). principia request show ${r.meta.requestId}`)
    return
  }
  io.out(humanResult(r.result))
  if (r.meta.nextCursor) io.out(`… more: --cursor ${r.meta.nextCursor}`)
  if (r.meta.truncated) io.err(`principia: the answer was cut${r.meta.hint ? `: ${r.meta.hint}` : ''}`)
}

function socketOf(env: CliIo['env']): string | null {
  return env.PRINCIPIA_SOCKET?.trim() || null
}

/** Runs one CLI invocation; resolves with the exit code. */
export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  const args = [...argv]
  if (!args.length || (args.length === 1 && HELP_FLAGS.has(args[0]!))) {
    io.out(topHelp())
    return args.length ? EXIT.ok : EXIT.usage
  }
  if (args[0] === '--version' || args[0] === '-v') {
    io.out(`principia ${COMMAND_SCHEMA_STRING}`)
    return EXIT.ok
  }
  // version matching (§10): the app sets PRINCIPIA_SCHEMA in every session; this CLI ships with the app
  const appSchema = parseSchema(io.env.PRINCIPIA_SCHEMA)
  if (appSchema && appSchema.major !== COMMAND_SCHEMA.major) {
    io.err(`principia: this CLI speaks commands ${COMMAND_SCHEMA_STRING}, this Principia session ${io.env.PRINCIPIA_SCHEMA}. Restart the session (or update Principia).`)
    return EXIT.version
  }
  if (appSchema && appSchema.minor !== COMMAND_SCHEMA.minor) io.err(`principia: warning: CLI commands ${COMMAND_SCHEMA_STRING}, session ${io.env.PRINCIPIA_SCHEMA}; some commands may differ.`)

  const inside = !!io.env.HIVE_SPAWN_ID
  // a session's env names its socket; the founder's own terminal reaches the app at its default one (§12.4)
  const socket = socketOf(io.env) ?? (!inside ? (io.defaultSocket?.() ?? null) : null)
  // §12.4: the founder's paired token only outside every Principia session
  const envToken = io.env.PRINCIPIA_TOKEN?.trim() || null
  const token = envToken || (!inside ? (io.founderToken?.() ?? null) : null)
  // logout may remove the founder token file only from the founder's own terminal, signing out with that file's token
  const ownsFounderFile = !inside && !envToken

  if (isLocalServe(args) && io.serve) return io.serve(args)
  // §12.4: pairing has no token yet; it is the CLI's own two calls (login, login wait)
  if (args[0] === 'login' && !args.some((a) => HELP_SWITCHES.has(a))) return runLogin(args.slice(1), io, socket)
  // §12.4: a Principia session never signs the founder's terminal out; the file is not its to touch
  if (args[0] === 'logout' && inside && !token && !args.some((a) => HELP_SWITCHES.has(a))) {
    io.err('principia: logout is for the founder\'s own terminal; it cannot run inside a Principia session')
    return EXIT.forbidden
  }
  if (args[0] === 'logout' && !token) {
    if (ownsFounderFile) io.login?.removeToken()
    io.out('This terminal is not paired.')
    return EXIT.ok
  }

  if (args[0] === 'mcp') {
    if (!socket) {
      io.err('principia: PRINCIPIA_SOCKET is not set (run inside a Principia session)')
      return EXIT.unreachable
    }
    if (!io.mcp) return EXIT.error
    return io.mcp(socket, token)
  }

  const h = helpOf(args)
  const wantsHelp = h.help
  if (wantsHelp) args.splice(0, args.length, ...h.args)
  if (wantsHelp && !args.length) {
    io.out(topHelp())
    return EXIT.ok
  }
  const words = args.filter((a) => !a.startsWith('-'))
  const m = matchArgv(words)
  if (wantsHelp || !m) {
    if (!m) {
      const nh = nounHelp(words[0] ?? '')
      if (nh) {
        io.out(nh)
        return wantsHelp ? EXIT.ok : EXIT.usage
      }
      if (wantsHelp) {
        io.out(topHelp())
        return EXIT.ok
      }
    } else {
      // one command: its usage and flags from Principia (exactly what this caller may pass), else the registry
      const spec = m.spec
      if (socket) {
        try {
          const r = await io.call(socket, { v: 1, schema: COMMAND_SCHEMA_STRING, command: ['agent-context'], args: { command: pathKey(spec.path) }, ...(token ? { token } : {}) }, 10_000)
          const c = r.ok && !r.status ? ((r.result as { commands?: { usage: string; summary: string; flags: { flag: string; type: string; required: boolean; description: string | null }[]; examples: string[]; risk: string; approval: string | null }[] }).commands ?? [])[0] : undefined
          if (c) {
            io.out([c.summary, '', `Usage: ${c.usage}`, ...(c.flags.length ? ['', 'Flags:', ...c.flags.map((f) => `  ${f.flag.padEnd(22)} ${f.type}${f.required ? ', required' : ''}${f.description ? `  ${f.description}` : ''}`)] : []), ...(c.approval ? ['', `Asks the founder first (${c.approval.replace('_', ' ')}).`] : []), ...(c.examples.length ? ['', 'Examples:', ...c.examples.map((e) => `  ${e}`)] : [])].join('\n'))
            return EXIT.ok
          }
          if (r.ok) {
            io.out(`${spec.summary}\n\nYou may not run principia ${pathKey(spec.path)} here.`)
            return EXIT.ok
          }
        } catch {
          /* offline: the registry's own words */
        }
      }
      io.out(`${spec.summary}\n\nUsage: principia ${pathKey(spec.path)}${(spec.positional ?? []).map((p) => ` <${p}>`).join('')} [--flags] [--json]`)
      return EXIT.ok
    }
  }

  // a channel command's flag types come from Principia (its request schema): a switch never swallows the next word
  let flagTypes: Map<string, string> | undefined
  if (socket && m && ambiguousFlags(m.spec, args)) {
    try {
      const r = await io.call(socket, { v: 1, schema: COMMAND_SCHEMA_STRING, command: ['agent-context'], args: { command: pathKey(m.spec.path) }, ...(token ? { token } : {}) }, 10_000)
      const c = r.ok && !r.status ? ((r.result as { commands?: { flags: { name: string; type: string }[] }[] }).commands ?? [])[0] : undefined
      if (c) flagTypes = new Map(c.flags.map((f) => [f.name, f.type]))
    } catch {
      /* the call itself will say Principia is not reachable */
    }
  }

  let parsed
  try {
    parsed = parseArgv(args, flagTypes ? { flagTypes } : {})
  } catch (e) {
    if (e instanceof ArgvError) {
      io.err(`principia: ${e.message}${e.hint ? `\n${e.hint}` : ''}`)
      return EXIT.usage
    }
    throw e
  }
  const { spec, envelope, json } = parsed
  // §11/§14: a key's value comes from stdin only, never argv (where `ps` and the shell history see it)
  if (pathKey(spec.path) === 'keys set') {
    const a = (envelope.args && typeof envelope.args === 'object' ? envelope.args : {}) as Record<string, unknown>
    if ('value' in a) {
      io.err('principia: a key\'s value is never passed as a flag (anyone can read it in `ps`)\nPipe it in: printf %s "$VALUE" | principia keys set NAME')
      return EXIT.usage
    }
    const raw = io.readStdin ? await io.readStdin().catch(() => null) : null
    const value = raw?.replace(/\r?\n$/, '') ?? ''
    if (!value) {
      io.err('principia: keys set reads the value from stdin\nPipe it in: printf %s "$VALUE" | principia keys set NAME')
      return EXIT.usage
    }
    envelope.args = { ...a, value }
  }
  if (!socket) {
    io.err('principia: Principia is not reachable: PRINCIPIA_SOCKET is not set (run this inside a Principia session, or pair this terminal)')
    return EXIT.unreachable
  }
  // a write gets its request id here, so a transport failure can say how to retry it safely (§6)
  if (spec.risk !== 'read' && !envelope.requestId) envelope.requestId = newRequestId()
  const env: CallEnvelope = { ...envelope, ...(token ? { token } : {}) }

  try {
    if (spec.stream) {
      let code: number = EXIT.ok
      /** the reason of the server's closing line; null: the connection just dropped */
      let closed: string | null = null
      await io.stream(
        socket,
        env,
        (r) => {
          code = exitCodeOf(r)
          // --json is JSON lines: the reply is one line too, like every event after it
          if (json) io.out(JSON.stringify(r))
          else if (!r.ok) printResult(io, r, json)
        },
        (line) => {
          const ev = line as { event?: string; payload?: { reason?: string } }
          if (ev?.event === 'stream:closed') closed = ev.payload?.reason ?? 'closed'
          if (json) io.out(JSON.stringify(line))
          else {
            const l = line as { at?: string; event?: string; companyId?: string; payload?: unknown }
            io.out(`${l.at ?? ''} ${l.event ?? ''} ${l.companyId ?? ''} ${short(l.payload, 200)}`.trim())
          }
        }
      )
      // §9: a stream that ends without its closing line, or because Principia is going away, is not a normal end: a
      // supervising agent tells "Principia quit or restarted, reconnect" from "done" by the exit code
      if (code === EXIT.ok && (closed === null || closed === STREAM_APP_CLOSING)) {
        io.err(closed === null ? 'principia: the connection to Principia dropped (it quit, crashed or restarted)' : 'principia: Principia is closing (quit or restart); run it again once it is back')
        return EXIT.unreachable
      }
      return code
    }
    const r = await io.call(socket, env, timeoutFor(spec, env))
    const key = pathKey(spec.path)
    if (key === 'logout') {
      // an ended token is still a sign-out (afterLogout says so); any other failure says why
      if (r.ok || json || (r.error.code !== 'token_expired' && r.error.code !== 'forbidden')) printResult(io, r, json)
      if (r.ok && !json) io.out('Signed out: this terminal is no longer paired.')
      return afterLogout(io, r, json, ownsFounderFile)
    }
    printResult(io, r, json)
    // §12.2: `business login claude` signs the business in right here, in the founder's terminal
    if (key === 'business login' && r.ok && !r.status && !json && io.runInteractive) {
      const v = r.result as { argv?: string[]; env?: Record<string, string>; run?: boolean; provider?: string } | null
      if (v?.run !== false && Array.isArray(v?.argv) && v.argv.length && v.env) {
        io.err(`Signing this business in to ${v.provider}: ${v.argv.join(' ')}`)
        const code = await io.runInteractive(v.argv, v.env)
        if (code !== 0) {
          io.err(`principia: the sign-in exited ${code}; run it again with principia business login ${v.provider}`)
          return EXIT.error
        }
      }
    }
    return exitCodeOf(r)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    io.err(`principia: Principia is not reachable (${msg}).${env.requestId ? ` Request ${env.requestId}: run it again with --retry-request ${env.requestId}; it never runs twice.` : ''}`)
    return EXIT.unreachable
  }
}
