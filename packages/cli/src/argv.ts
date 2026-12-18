/**
 * argv -> {command, args, globals}. The command is spelled as words (`principia agent launch` = agent.launch,
 * `principia project env set` = project.env.set); its flags come from its args schema (schema.ts). Required fields
 * may also be given as positionals, in the schema's order: `principia agent send agt_… "hello"`.
 */
import { COMMANDS, getCommand, type AnyCommand } from '@principia/protocol'
import { fieldsOf, type Field } from './schema.ts'

export interface Globals {
  json: boolean
  help: boolean
  url?: string
  authToken?: string
  socket?: string
  wait?: number
  idempotencyKey?: string
  /** raw JSON args, or '-' for stdin */
  args?: string
  timeoutS?: number
  retries?: number
}

/** Global flags. They are checked against every registry field so a command can never shadow them (test). */
export const GLOBAL_FLAGS = {
  json: { kind: 'boolean', help: 'print machine-readable JSON (the result, or {error} / {status, approval})' },
  help: { kind: 'boolean', help: 'show help' },
  url: { kind: 'string', help: `principiad URL (default: $PRINCIPIA_URL, the local unix socket, then the saved login)` },
  'auth-token': { kind: 'string', help: 'bearer token: a device or agent token (default: $PRINCIPIA_TOKEN or the saved login)' },
  socket: { kind: 'string', help: "path to principiad's unix socket" },
  wait: { kind: 'number', help: 'seconds to wait for an owner approval before answering pending_approval (0-600)' },
  'idempotency-key': { kind: 'string', help: 'reuse this idempotency key (default: a fresh key per invocation)' },
  args: { kind: 'string', help: "all args as one JSON object, or '-' to read it from stdin; flags override its keys" },
  timeout: { kind: 'number', help: 'transport timeout in seconds' },
  retries: { kind: 'number', help: 'retries of transport errors with the same idempotency key (default 2)' },
} as const

export class UsageError extends Error {
  override name = 'UsageError'
}

/** Splits `--flag=value`. */
function splitFlag(tok: string): { name: string; inline?: string } {
  const body = tok.replace(/^--?/, '')
  const eq = body.indexOf('=')
  return eq === -1 ? { name: body } : { name: body.slice(0, eq), inline: body.slice(eq + 1) }
}

const isFlag = (tok: string): boolean => tok.startsWith('-') && tok.length > 1 && !/^-\d/.test(tok)

function setGlobal(g: Globals, name: keyof typeof GLOBAL_FLAGS, raw: string | true): void {
  const spec = GLOBAL_FLAGS[name]
  if (spec.kind === 'boolean') {
    const v = raw === true ? true : parseBool(raw, `--${name}`)
    if (name === 'json') g.json = v
    else g.help = v
    return
  }
  if (raw === true) throw new UsageError(`--${name} needs a value`)
  if (spec.kind === 'number') {
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new UsageError(`--${name} expects a number, got "${raw}"`)
    if (name === 'wait') g.wait = n
    else if (name === 'timeout') g.timeoutS = n
    else g.retries = n
    return
  }
  if (name === 'url') g.url = raw
  else if (name === 'auth-token') g.authToken = raw
  else if (name === 'socket') g.socket = raw
  else if (name === 'idempotency-key') g.idempotencyKey = raw
  else g.args = raw
}

function parseBool(raw: string, what: string): boolean {
  if (/^(true|1|yes)$/i.test(raw)) return true
  if (/^(false|0|no)$/i.test(raw)) return false
  throw new UsageError(`${what} expects true or false, got "${raw}"`)
}

/** Every command's words, e.g. ['project','env','set']. */
export const commandWords = (name: string): string[] => name.split('.')

/** The longest registry command that the leading words spell, and how many words it used. */
export function matchCommand(words: string[]): { command: AnyCommand; used: number } | null {
  for (let n = words.length; n >= 1; n--) {
    const c = getCommand(words.slice(0, n).join('.'))
    if (c) return { command: c, used: n }
  }
  return null
}

/** Commands under a word prefix, for group help (`principia agent`). */
export function commandsUnder(words: string[]): AnyCommand[] {
  const prefix = words.join('.') + '.'
  return COMMANDS.filter((c) => c.name.startsWith(prefix))
}

export interface Leading {
  globals: Globals
  /** the leading non-flag words (command words and maybe positionals) */
  words: string[]
  /** the remaining tokens, unparsed, in order (flags and later positionals) */
  rest: string[]
}

/** First pass: global flags anywhere before the first command flag, and the leading words. */
export function parseLeading(argv: string[]): Leading {
  const globals: Globals = { json: false, help: false }
  const words: string[] = []
  let i = 0
  for (; i < argv.length; i++) {
    const tok = argv[i]!
    if (tok === '--') break
    if (tok === '-h') {
      globals.help = true
      continue
    }
    if (!isFlag(tok)) {
      words.push(tok)
      continue
    }
    const { name, inline } = splitFlag(tok)
    if (name in GLOBAL_FLAGS) {
      const key = name as keyof typeof GLOBAL_FLAGS
      if (GLOBAL_FLAGS[key].kind === 'boolean' || inline !== undefined) setGlobal(globals, key, inline ?? true)
      else {
        const v = argv[i + 1]
        if (v === undefined) throw new UsageError(`--${name} needs a value`)
        setGlobal(globals, key, v)
        i++
      }
      continue
    }
    break
  }
  return { globals, words, rest: argv.slice(i) }
}

/** Second pass: the command's own flags and positionals into an args object (not validated yet). */
export function parseCommandArgs(command: AnyCommand, positionals: string[], rest: string[], globals: Globals): Record<string, unknown> {
  const fields = fieldsOf(command.args)
  const byFlag = new Map<string, Field>(fields.map((f) => [f.flag, f]))
  const byKey = new Map<string, Field>(fields.map((f) => [f.key, f]))
  const args: Record<string, unknown> = {}
  const pos = [...positionals]

  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!
    if (tok === '--') {
      pos.push(...rest.slice(i + 1))
      break
    }
    if (tok === '-h') {
      globals.help = true
      continue
    }
    if (!isFlag(tok)) {
      pos.push(tok)
      continue
    }
    const { name, inline } = splitFlag(tok)
    if (name in GLOBAL_FLAGS) {
      const key = name as keyof typeof GLOBAL_FLAGS
      if (GLOBAL_FLAGS[key].kind === 'boolean' || inline !== undefined) setGlobal(globals, key, inline ?? true)
      else {
        const v = rest[++i]
        if (v === undefined) throw new UsageError(`--${name} needs a value`)
        setGlobal(globals, key, v)
      }
      continue
    }
    let field = byFlag.get(name) ?? byKey.get(name)
    let negated = false
    if (!field && name.startsWith('no-')) {
      const f = byFlag.get(name.slice(3)) ?? byKey.get(name.slice(3))
      if (f?.kind === 'boolean') {
        field = f
        negated = true
      }
    }
    if (!field) throw new UsageError(`unknown flag --${name} for "${command.name}" (see: principia ${commandWords(command.name).join(' ')} --help)`)
    if (field.kind === 'boolean') {
      const v = inline !== undefined ? parseBool(inline, `--${name}`) : true
      args[field.key] = negated ? !v : v
      continue
    }
    let raw = inline
    if (raw === undefined) {
      raw = rest[i + 1]
      if (raw === undefined) throw new UsageError(`--${field.flag} needs a value`)
      i++
    }
    addValue(args, field, raw)
  }

  // positionals fill the required fields not given by flags, in the schema's order
  const open = fields.filter((f) => f.required && !(f.key in args))
  if (pos.length > open.length) {
    throw new UsageError(
      `unexpected argument "${pos[open.length]}" for "${command.name}"` + (open.length ? ` (positionals: ${open.map((f) => f.flag).join(', ')})` : ''),
    )
  }
  pos.forEach((raw, idx) => addValue(args, open[idx]!, raw))
  return args
}

function addValue(args: Record<string, unknown>, field: Field, raw: string): void {
  const flag = `--${field.flag}`
  if (field.nullable && raw === 'null') {
    args[field.key] = null
    return
  }
  switch (field.kind) {
    case 'string':
      args[field.key] = raw
      return
    case 'number': {
      const n = Number(raw)
      if (raw.trim() === '' || !Number.isFinite(n)) throw new UsageError(`${flag} expects a number, got "${raw}"`)
      args[field.key] = n
      return
    }
    case 'list': {
      const items = raw.startsWith('[') ? (parseJson(raw, flag) as unknown[]) : raw.split(',').filter((s) => s !== '')
      const parsed = items.map((it) => {
        if (field.itemKind !== 'number' || typeof it === 'number') return it
        const n = Number(it)
        if (!Number.isFinite(n)) throw new UsageError(`${flag} expects numbers, got "${String(it)}"`)
        return n
      })
      const prev = Array.isArray(args[field.key]) ? (args[field.key] as unknown[]) : []
      args[field.key] = [...prev, ...parsed]
      return
    }
    case 'json':
      args[field.key] = parseJson(raw, flag)
      return
    case 'boolean':
      args[field.key] = parseBool(raw, flag)
      return
  }
}

export function parseJson(raw: string, what: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new UsageError(`${what} expects JSON, got ${JSON.stringify(raw.slice(0, 80))}`)
  }
}
