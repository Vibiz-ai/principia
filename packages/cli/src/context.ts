/** Help text and `principia agent-context --json`, both generated from the registry. */
import { z } from 'zod'
import { AGENT_ENV, COMMANDS, PROTOCOL_VERSION, type AnyCommand } from '@principia/protocol'
import { GLOBAL_FLAGS, commandWords } from './argv.ts'
import { EXIT } from './format.ts'
import { fieldsOf, type Field } from './schema.ts'

/** Commands that are not in the registry: they run locally and do not call principiad's /v1/cmd. */
export const LOCAL_COMMANDS = [
  { cli: 'hook <Event>', summary: 'Claude Code hook shim: reads the hook JSON on stdin and forwards it; never blocks more than 2s (PermissionRequest waits for the owner); fails open' },
  { cli: 'notify <json>', summary: 'Codex notify shim: forwards the JSON argument; never blocks more than 2s; fails open' },
  { cli: 'agent-context [command words]', summary: 'This description of the CLI (--json: machine-readable; with command words: that command in full, result schema included)' },
  { cli: 'serve [args…]', summary: 'Start principiad in the foreground ($PRINCIPIA_SERVER_BIN or principiad on PATH)' },
  { cli: 'service install', summary: 'Write the systemd user units (Linux) or LaunchAgents (macOS) for the session daemon and principiad' },
  { cli: 'login --url <url> --auth-token <token>', summary: 'Save the URL and device token this CLI uses when no socket or env is present' },
] as const

export const positionalsOf = (c: AnyCommand): Field[] => fieldsOf(c.args).filter((f) => f.required)

function usageLine(c: AnyCommand): string {
  const pos = positionalsOf(c).map((f) => `<${f.flag}>`)
  return ['principia', ...commandWords(c.name), ...pos, '[flags]'].join(' ')
}

function flagLine(f: Field): string {
  const value = f.kind === 'boolean' ? '' : f.kind === 'list' ? ' <a,b,…>' : f.kind === 'json' ? ' <json>' : f.kind === 'number' ? ' <n>' : ' <value>'
  const bits: string[] = []
  if (f.required) bits.push('required')
  if (f.choices?.length) bits.push(`one of: ${f.choices.join(', ')}`)
  if (f.defaultValue !== undefined) bits.push(`default ${JSON.stringify(f.defaultValue)}`)
  if (f.nullable) bits.push("'null' clears")
  return `  --${f.flag}${value}${bits.length ? `   (${bits.join('; ')})` : ''}`
}

export function commandHelp(c: AnyCommand): string {
  const fields = fieldsOf(c.args)
  const traits = [`scope ${c.scope}`, `approval ${c.approval}`, c.mutates ? 'mutates (sends an idempotency key)' : 'read-only']
  return [
    usageLine(c),
    '',
    c.summary,
    traits.join(' · '),
    '',
    fields.length ? 'Flags:' : 'No flags.',
    ...fields.map(flagLine),
    '',
    'Required flags may also be given as positionals, in the order shown. Add --json for JSON output.',
  ].join('\n')
}

export function groupHelp(words: string[], cmds: AnyCommand[]): string {
  return [`principia ${words.join(' ')} <command>`, '', ...cmds.map((c) => `  ${commandWords(c.name).join(' ').padEnd(24)} ${c.summary}`)].join('\n')
}

export function topHelp(): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length)) + 2
  return [
    `principia — Principia v2 CLI (protocol ${PROTOCOL_VERSION})`,
    '',
    'Usage: principia <command words> [positionals] [--flags] [--json]',
    '',
    'Commands:',
    ...COMMANDS.map((c) => `  ${commandWords(c.name).join(' ').padEnd(width)} ${c.summary}`),
    '',
    'Local:',
    ...LOCAL_COMMANDS.map((l) => `  ${l.cli.padEnd(width)} ${l.summary}`),
    '',
    'Global flags:',
    ...Object.entries(GLOBAL_FLAGS).map(([k, v]) => `  --${k.padEnd(width - 2)} ${v.help}`),
    '',
    'principia <command words> --help shows a command\'s flags. principia agent-context --json describes everything as JSON.',
  ].join('\n')
}

function jsonSchema(s: z.ZodType, io: 'input' | 'output'): unknown {
  const out = z.toJSONSchema(s, { io, unrepresentable: 'any' }) as Record<string, unknown>
  delete out.$schema
  return out
}

/** The machine-readable description agents read (like orca's agent-context). Stable keys; additive changes only. */
export function agentContext(only?: AnyCommand): Record<string, unknown> {
  if (only) return { protocol: PROTOCOL_VERSION, command: describe(only, true) }
  return {
    tool: 'principia',
    protocol: PROTOCOL_VERSION,
    invocation: 'principia <command words> [positionals] [--flags] --json',
    notes: [
      'Command words are the registry name split on dots: agent.launch -> "principia agent launch".',
      'Flags are the args keys in kebab-case. Required args may be positionals, in the order listed in "positionals".',
      'Lists take a,b,c or repeated flags; json-kind flags take a JSON value; --args takes the whole args object as JSON (or - for stdin).',
      'Mutating commands send a fresh idempotency key per invocation; pass --idempotency-key to retry the same intent.',
      'principia agent-context --json <command words> adds the JSON schema of that command\'s result.',
      'With --json, stdout holds the result on success, {"status":"pending_approval","approval":…} on exit 3, or {"error":{code,message,hint?}} on failure.',
    ],
    environment: {
      [AGENT_ENV.url]: 'principiad URL (set for agents)',
      [AGENT_ENV.token]: 'bearer token (set for agents)',
      [AGENT_ENV.agentId]: 'your own agent id (set for agents)',
      [AGENT_ENV.projectId]: 'your project id (set for agents)',
      [AGENT_ENV.port]: "your worktree's port (set for agents)",
    },
    exitCodes: {
      [EXIT.ok]: 'ok',
      [EXIT.error]: 'error',
      [EXIT.usage]: 'usage or invalid args',
      [EXIT.pending]: 'waiting for the owner to approve (re-run with the same --idempotency-key and --wait to get the result)',
      [EXIT.unavailable]: 'principiad unreachable, paused, busy or rate limited: retry later',
      [EXIT.denied]: 'not allowed (auth, scope, revoked, approval denied or expired)',
    },
    globalFlags: Object.fromEntries(Object.entries(GLOBAL_FLAGS).map(([k, v]) => [`--${k}`, { kind: v.kind, help: v.help }])),
    commands: COMMANDS.map((c) => describe(c, false)),
    local: LOCAL_COMMANDS,
  }
}

/** One command; result schemas only on request (they make the full listing ~10x bigger). */
function describe(c: AnyCommand, withResult: boolean): Record<string, unknown> {
  return {
    name: c.name,
    cli: `principia ${commandWords(c.name).join(' ')}`,
    summary: c.summary,
    scope: c.scope,
    approval: c.approval,
    mutates: c.mutates,
    idempotent: c.idempotent,
    ...('maxWaitS' in c && c.maxWaitS !== undefined ? { maxWaitS: c.maxWaitS } : {}),
    positionals: positionalsOf(c).map((f) => f.flag),
    flags: fieldsOf(c.args).map((f) => ({
      flag: `--${f.flag}`,
      key: f.key,
      kind: f.kind,
      required: f.required,
      ...(f.choices ? { choices: f.choices } : {}),
      ...(f.defaultValue !== undefined ? { default: f.defaultValue } : {}),
    })),
    args: jsonSchema(c.args, 'input'),
    ...(withResult ? { result: jsonSchema(c.result, 'output') } : {}),
  }
}
