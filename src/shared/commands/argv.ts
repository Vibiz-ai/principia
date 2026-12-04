/**
 * CLI-FIRST.md §1.1: argv -> a call envelope, driven by the registry (the CLI and tests use it; pure).
 *   principia task create "Fix the footer" --brief "…" --company-id co_x --json --request-id r_12345678
 * Positionals fill the spec's `positional` names in order; `--some-flag v` becomes args.someFlag ("v", a number when it
 * is one, true/false); `--args '{…}'` merges a JSON object; repeated flags become arrays. Envelope flags (--json,
 * --request-id, --retry-request, --limit, --cursor, --yes, --wait, --business, --approval-timeout) are lifted out.
 */
import { closestPaths, matchArgv } from './registry'
import type { CallEnvelope, CommandSpec } from './types'
import { COMMAND_SCHEMA_STRING } from './version'

export interface ParsedArgv {
  spec: CommandSpec
  envelope: CallEnvelope
  json: boolean
}
export class ArgvError extends Error {
  constructor(
    message: string,
    readonly hint?: string
  ) {
    super(message)
  }
}

const camel = (s: string): string => s.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase())
function value(raw: string): unknown {
  if (raw === 'true') return true
  if (raw === 'false') return false
  // a JSON object or array (`--task '{"title":"x"}'`): the request's nested fields
  if (/^\s*[[{]/.test(raw)) {
    try {
      return JSON.parse(raw) as unknown
    } catch {
      /* plain text that starts with a bracket */
    }
  }
  if (/^-?\d+(\.\d+)?$/.test(raw) && raw.length < 16) return Number(raw)
  return raw
}

const ENVELOPE_FLAGS = new Set(['json', 'request-id', 'retry-request', 'limit', 'cursor', 'yes', 'wait', 'business', 'approval-timeout'])

/** Flag types the caller knows beyond the spec's own (a channel command's, from agent-context): camelCase name -> type. */
export type FlagTypes = ReadonlyMap<string, string>

/** Is `--name` a switch (takes no value) for this command: the spec's flags, the given types, or --json/--yes/--no-*. */
function isSwitch(spec: CommandSpec, name: string, types?: FlagTypes): boolean {
  if (name === 'json' || name === 'yes' || name.startsWith('no-')) return true
  const key = camel(name)
  const f = spec.flags?.find((x) => x.name === key)
  if (f) return f.type === 'boolean'
  return types?.get(key) === 'boolean'
}

function flagType(spec: CommandSpec, name: string, types?: FlagTypes): string | undefined {
  const key = camel(name)
  return spec.flags?.find((x) => x.name === key)?.type ?? types?.get(key)
}

export function parseArgv(argv: readonly string[], o: { flagTypes?: FlagTypes } = {}): ParsedArgv {
  const words: string[] = []
  let i = 0
  while (i < argv.length && !argv[i]!.startsWith('-')) words.push(argv[i++]!)
  const m = matchArgv(words)
  if (!m) throw new ArgvError(`Unknown command: ${words.join(' ') || '(none)'}`, `Did you mean: ${closestPaths(words).join(', ')}`)
  const positionals = [...m.rest]
  const args: Record<string, unknown> = {}
  const env: Record<string, unknown> = {}
  const put = (target: Record<string, unknown>, k: string, v: unknown): void => {
    if (k in target) target[k] = Array.isArray(target[k]) ? [...(target[k] as unknown[]), v] : [target[k], v]
    else target[k] = v
  }
  for (; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (!a.startsWith('--')) {
      positionals.push(a)
      continue
    }
    const eq = a.indexOf('=')
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2)
    let raw: string | undefined = eq > 0 ? a.slice(eq + 1) : undefined
    // a switch never takes the next word (`--enter 'echo hi'` types the text), except an explicit true / false
    const boolean = isSwitch(m.spec, name, o.flagTypes)
    const next = argv[i + 1]
    if (raw === undefined && next !== undefined && !next.startsWith('--') && (!boolean || next === 'true' || next === 'false')) {
      raw = next
      i++
    }
    if (name === 'args') {
      if (raw === undefined) throw new ArgvError('--args needs a JSON object')
      let obj: unknown
      try {
        obj = JSON.parse(raw)
      } catch {
        throw new ArgvError('--args is not valid JSON')
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new ArgvError('--args must be a JSON object')
      Object.assign(args, obj)
      continue
    }
    if (ENVELOPE_FLAGS.has(name)) {
      put(env, name, raw === undefined ? true : raw)
      continue
    }
    if (name.startsWith('no-') && raw === undefined) put(args, camel(name.slice(3)), false)
    // a flag declared as text stays text (`--code 0370` is a code, not the number 370)
    else put(args, camel(name), raw === undefined ? true : flagType(m.spec, name, o.flagTypes) === 'string' ? raw : value(raw))
  }
  const names = m.spec.positional ?? []
  if (positionals.length > names.length && !names.length) throw new ArgvError(`${m.spec.path.join(' ')} takes no positional arguments`, 'Use --name value flags or --args JSON')
  if (m.spec.variadic && names.length) {
    // the last positional is a list: every remaining word is one item
    const last = names[names.length - 1]!
    names.slice(0, -1).forEach((n, k) => {
      if (positionals[k] !== undefined && !(n in args)) args[n] = positionals[k]
    })
    const rest = positionals.slice(names.length - 1)
    if (rest.length && !(last in args)) args[last] = rest
  } else {
    if (positionals.length > names.length) {
      // the last positional takes the rest (free text: "agent ask ag_1 write the post")
      const head = positionals.slice(0, names.length - 1)
      const tail = positionals.slice(names.length - 1).join(' ')
      positionals.splice(0, positionals.length, ...head, tail)
    }
    names.forEach((n, k) => {
      if (positionals[k] !== undefined && !(n in args)) args[n] = positionals[k]
    })
  }
  const timeoutS = env['approval-timeout'] !== undefined ? parseDurationS(env['approval-timeout']) : undefined
  if (timeoutS === null) throw new ArgvError('--approval-timeout takes a duration such as 90, 90s, 1m, 2h or 24h', 'Plain numbers are seconds; between 1m and 24h')
  if (env.limit !== undefined && (typeof env.limit !== 'string' || !/^\d+$/.test(env.limit) || Number(env.limit) < 1)) throw new ArgvError('--limit is a whole number, 1 or more')
  const str = (k: string): string | undefined => (typeof env[k] === 'string' ? (env[k] as string) : env[k] === undefined ? undefined : String(env[k]))
  const requestId = str('retry-request') ?? str('request-id')
  const envelope: CallEnvelope = {
    v: 1,
    schema: COMMAND_SCHEMA_STRING,
    command: m.spec.path,
    args,
    ...(requestId ? { requestId } : {}),
    ...(str('cursor') ? { cursor: str('cursor') } : {}),
    ...(env.limit !== undefined ? { limit: Number(env.limit) } : {}),
    ...(env.wait !== undefined ? { wait: Number(env.wait) } : {}),
    ...(env.yes ? { yes: true } : {}),
    ...(timeoutS !== undefined ? { approvalTimeoutS: timeoutS } : {})
  }
  if (str('business') && !('companyId' in args)) args.companyId = str('business')
  return { spec: m.spec, envelope, json: !!env.json }
}

/** `--approval-timeout` value -> seconds: `90`, `90s`, `1m`, `1.5h`, `24h`, `1h30m`. null when it is not a duration. */
export function parseDurationS(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null
  if (typeof raw !== 'string') return null
  const t = raw.trim().toLowerCase()
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t) > 0 ? Number(t) : null
  if (!/^(\d+(\.\d+)?(s|m|h|d))+$/.test(t)) return null
  const mult: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 }
  let total = 0
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)(s|m|h|d)/g)) total += Number(m[1]) * mult[m[2]!]!
  return total > 0 ? Math.round(total) : null
}

// ---------- the other way: args -> the `principia …` line ("Copy as command", CLI-FIRST.md §13.6) ----------

const kebab = (s: string): string => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
/** A word as zsh/bash read it: bare when it is safe, else in single quotes. */
export function shellWord(w: string): string {
  if (w !== '' && /^[A-Za-z0-9_@%+=:,./-]+$/.test(w)) return w
  return `'${w.replace(/'/g, `'\\''`)}'`
}
/** Would parseArgv read this text back as the same string from `--flag <text>`? */
function plainText(spec: CommandSpec, key: string, v: string): boolean {
  if (v.startsWith('--')) return false
  if (spec.flags?.find((f) => f.name === key)?.type === 'string') return true
  return value(v) === v
}

/**
 * The argv words of a call: `task create --task '{"title":"x"}' --business co_1`. A string positional goes bare in its
 * place; `companyId` is `--business`; everything else is `--kebab value` (objects and lists as JSON). A value
 * parseArgv would read back as another type (a text "42") goes in `--args`. parseArgv(formatArgv(…)) gives the args
 * back (tested), so the line pasted into a terminal does what the click did.
 */
export function formatArgv(spec: CommandSpec, args: Record<string, unknown> = {}): string[] {
  const out: string[] = [...spec.path]
  const rest: Record<string, unknown> = {}
  const names = spec.positional ?? []
  const used = new Set<string>()
  // positionals in order, while each one is a plain string (or the variadic list of them)
  for (let k = 0; k < names.length; k++) {
    const n = names[k]!
    const v = args[n]
    const last = k === names.length - 1
    if (spec.variadic && last && Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && !x.startsWith('-') && x !== '')) {
      out.push(...(v as string[]))
      used.add(n)
      break
    }
    // a positional is taken as typed (never read as a number or JSON)
    if (typeof v !== 'string' || v === '' || v.startsWith('-')) break
    out.push(v)
    used.add(n)
  }
  for (const [key, v] of Object.entries(args)) {
    if (used.has(key) || v === undefined) continue
    if (key === 'companyId' && typeof v === 'string' && plainText(spec, key, v)) {
      out.push('--business', v)
      continue
    }
    if (typeof v === 'string') {
      if (plainText(spec, key, v)) out.push(`--${kebab(key)}`, v)
      else rest[key] = v
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      if (spec.flags?.find((f) => f.name === key)?.type === 'string') rest[key] = v
      else out.push(`--${kebab(key)}`, String(v))
    } else if (v === null) rest[key] = v
    else out.push(`--${kebab(key)}`, JSON.stringify(v))
  }
  if (Object.keys(rest).length) out.push('--args', JSON.stringify(rest))
  return out
}

/** The whole line, quoted for a shell: `principia task create 'Fix the footer' --business co_1`. */
export function formatCommand(spec: CommandSpec, args: Record<string, unknown> = {}): string {
  return ['principia', ...formatArgv(spec, args)].map(shellWord).join(' ')
}
