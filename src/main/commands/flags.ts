/**
 * CLI-FIRST.md §10: a command's flags and JSON Schema, from its spec (composites) or its channel's zod request schema
 * (z.toJSONSchema). agent-context, `principia <command> --help` and the generated MCP tools all read these, so the CLI
 * and MCP take exactly the same arguments.
 */
import type { CommandSpec, FlagSpec } from '../../shared/commands/types'
import { channelOf, pathKey } from '../../shared/commands/registry'
import { hiveToolOf } from '../../shared/commands/hiveTools'
import { forumToolOf } from '../../shared/commands/seatTools'

/** requestSchema's key for a hive tool's own input schema */
export const TOOL_SCHEMA_PREFIX = 'tool:'

export interface FlagView {
  name: string
  flag: string
  type: string
  required: boolean
  description: string | null
  enum?: readonly unknown[]
}

export const kebab = (s: string): string => s.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)

const JSON_TYPE: Record<FlagSpec['type'], string> = { string: 'string', number: 'number', boolean: 'boolean', json: 'object' }

/** A composite's flags as a JSON Schema object (additional properties allowed: envelope flags ride along). */
export function schemaOfFlags(flags: readonly FlagSpec[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  for (const f of flags) {
    properties[f.name] = { ...(f.type === 'json' ? {} : { type: JSON_TYPE[f.type] }), description: f.description, ...(f.enum ? { enum: f.enum } : {}) }
  }
  const required = flags.filter((f) => f.required).map((f) => f.name)
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

/** The command's input schema: its flags (composite) or its channel's request schema; null when it takes nothing known. */
export function inputSchemaOf(spec: CommandSpec, requestSchema?: (channel: string) => Record<string, unknown> | null): Record<string, unknown> | null {
  if (spec.flags) {
    const schema = schemaOfFlags(spec.flags)
    // a business-scoped composite takes `--business` (an envelope flag on the CLI): over MCP, where there is no
    // envelope flag, it is a property of the tool (dispatch's liftBusiness reads it), so General can name the business
    if (spec.scope === 'business' && !spec.flags.some((f) => f.name === 'business' || f.name === 'companyId')) {
      ;(schema.properties as Record<string, unknown>).business = { type: 'string', description: 'The business, by name or id (leave it out inside a business: its own)' }
    }
    return schema
  }
  // a hive server tool as a command (hiveTools.ts): the tool's own schema, asked for as `tool:<name>`
  const tool = hiveToolOf(spec.path) ?? forumToolOf(spec.path)
  if (tool) {
    try {
      return requestSchema?.(`${TOOL_SCHEMA_PREFIX}${tool}`) ?? null
    } catch {
      return null
    }
  }
  const ch = channelOf(spec)
  // a composite with no flags of its own: its positional args are what it takes (backup verify <id>, approval show <id>)
  if (!ch) return spec.positional?.length ? schemaOfPositional(spec.positional) : null
  if (!requestSchema) return null
  try {
    return requestSchema(ch)
  } catch {
    return null
  }
}

/** Positional args as a JSON Schema object: strings named as the spec names them. */
function schemaOfPositional(names: readonly string[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  for (const n of names) properties[n] = { type: 'string', description: `The ${n} (also the first word on the CLI)` }
  return { type: 'object', properties }
}

/** The object branch of a schema (a request that is `{…} | undefined` is an anyOf). */
function objectOf(schema: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!schema) return null
  if (schema.type === 'object' || schema.properties) return schema
  for (const k of ['anyOf', 'oneOf']) {
    const alts = schema[k]
    if (Array.isArray(alts)) {
      const o = alts.find((a) => a && typeof a === 'object' && ((a as Record<string, unknown>).type === 'object' || (a as Record<string, unknown>).properties))
      if (o) return o as Record<string, unknown>
    }
  }
  return null
}

function typeOf(p: Record<string, unknown>): string {
  if (typeof p.type === 'string') return p.type
  if (Array.isArray(p.type)) return p.type.filter((t) => t !== 'null').join('|') || 'any'
  if (Array.isArray(p.enum)) return 'string'
  if (Array.isArray(p.anyOf)) return [...new Set((p.anyOf as Record<string, unknown>[]).map((a) => typeOf(a)).filter((t) => t !== 'null'))].join('|') || 'any'
  return 'any'
}

/** Top-level flags of a command (one level: nested objects are passed as JSON, `--task '{…}'` or `--args '{…}'`). */
export function flagsOfSchema(spec: CommandSpec, schema: Record<string, unknown> | null): FlagView[] {
  if (spec.flags) return spec.flags.map((f) => ({ name: f.name, flag: `--${kebab(f.name)}`, type: f.type, required: !!f.required, description: f.description, ...(f.enum ? { enum: f.enum } : {}) }))
  const o = objectOf(schema)
  const props = (o?.properties ?? {}) as Record<string, Record<string, unknown>>
  const req = new Set(Array.isArray(o?.required) ? (o!.required as string[]) : [])
  return Object.entries(props).map(([name, p]) => ({
    name,
    flag: `--${kebab(name)}`,
    type: typeOf(p ?? {}),
    required: req.has(name),
    description: typeof p?.description === 'string' ? p.description : null,
    ...(Array.isArray(p?.enum) ? { enum: p.enum as unknown[] } : {})
  }))
}

/** `principia task create --task <json> [--request-id <id>] [--json]` */
export function usageOf(spec: CommandSpec, schema: Record<string, unknown> | null): string {
  const pos = spec.positional ?? []
  const flags = flagsOfSchema(spec, schema).filter((f) => !pos.includes(f.name))
  const one = (f: FlagView): string => (f.type === 'boolean' ? f.flag : `${f.flag} <${f.type === 'object' || f.type === 'array' ? 'json' : f.name}>`)
  return [
    `principia ${pathKey(spec.path)}`,
    ...pos.map((p) => `<${p}>`),
    ...flags.filter((f) => f.required).map(one),
    ...flags.filter((f) => !f.required).map((f) => `[${one(f)}]`),
    ...(spec.risk !== 'read' ? ['[--request-id <id>]'] : []),
    ...(spec.list ? ['[--limit <n>] [--cursor <c>]'] : []),
    '[--json]'
  ].join(' ')
}
