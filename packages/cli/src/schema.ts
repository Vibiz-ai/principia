/**
 * Turns a command's zod args schema into CLI flags. Everything here is derived from the registry at runtime: no
 * command has hand-written flags.
 *
 * Field kinds:
 *   string   --name value            (enums, literals and unions of those included)
 *   number   --limit 20
 *   boolean  --force | --no-force | --force=false
 *   list     --states idle,busy  or  --states idle --states busy   (arrays of strings/enums)
 *   json     --trigger '{"kind":"cron",...}'   (objects, unions of objects, arrays of objects)
 */
import type { z } from 'zod'

export type FieldKind = 'string' | 'number' | 'boolean' | 'list' | 'json'

export interface Field {
  /** the args key, e.g. projectId */
  key: string
  /** the flag, e.g. project-id */
  flag: string
  kind: FieldKind
  /** for lists: how each item is parsed */
  itemKind?: 'string' | 'number'
  required: boolean
  nullable: boolean
  defaultValue?: unknown
  /** allowed values when the field is a closed set of strings */
  choices?: string[]
  description?: string
}

interface Def {
  type: string
  innerType?: ZodLike
  in?: ZodLike
  out?: ZodLike
  element?: ZodLike
  options?: ZodLike[]
  entries?: Record<string, string>
  values?: unknown[]
  defaultValue?: unknown
}
interface ZodLike {
  _zod: { def: Def }
  shape?: Record<string, ZodLike>
  description?: string
}

const WRAPPERS = new Set(['optional', 'default', 'prefault', 'nullable', 'readonly', 'catch', 'nonoptional'])

function unwrap(s: ZodLike): { core: ZodLike; optional: boolean; nullable: boolean; defaultValue?: unknown; hasDefault: boolean } {
  let core = s
  let optional = false
  let nullable = false
  let hasDefault = false
  let defaultValue: unknown
  for (;;) {
    const d = core._zod.def
    if (d.type === 'pipe' && d.in) {
      core = d.in
      continue
    }
    if (!WRAPPERS.has(d.type) || !d.innerType) break
    if (d.type === 'optional') optional = true
    if (d.type === 'nullable') nullable = true
    if (d.type === 'default' || d.type === 'prefault') {
      hasDefault = true
      defaultValue = typeof d.defaultValue === 'function' ? (d.defaultValue as () => unknown)() : d.defaultValue
    }
    core = d.innerType
  }
  return { core, optional, nullable, hasDefault, ...(hasDefault ? { defaultValue } : {}) }
}

/** The string values a schema allows, or null if it is not a closed set; `open` when a plain string is also allowed. */
function stringish(s: ZodLike): { ok: boolean; choices: string[]; open: boolean } {
  const d = unwrap(s).core._zod.def
  if (d.type === 'string') return { ok: true, choices: [], open: true }
  if (d.type === 'enum' && d.entries) return { ok: true, choices: Object.values(d.entries).map(String), open: false }
  if (d.type === 'literal' && d.values && d.values.every((v) => typeof v === 'string')) {
    return { ok: true, choices: d.values as string[], open: false }
  }
  if (d.type === 'union' && d.options) {
    const parts = d.options.map(stringish)
    if (parts.every((p) => p.ok)) return { ok: true, choices: parts.flatMap((p) => p.choices), open: parts.some((p) => p.open) }
  }
  return { ok: false, choices: [], open: false }
}

export const kebab = (k: string): string => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)

export function fieldsOf(argsSchema: z.ZodType): Field[] {
  const shape = (argsSchema as unknown as ZodLike).shape
  if (!shape) return []
  const out: Field[] = []
  for (const [key, schema] of Object.entries(shape)) {
    const u = unwrap(schema)
    const d = u.core._zod.def
    const base = {
      key,
      flag: kebab(key),
      required: !u.optional && !u.hasDefault,
      nullable: u.nullable,
      ...(u.hasDefault ? { defaultValue: u.defaultValue } : {}),
      ...(schema.description ?? u.core.description ? { description: schema.description ?? u.core.description } : {}),
    }
    const str = stringish(u.core)
    if (d.type === 'boolean') out.push({ ...base, kind: 'boolean' })
    else if (d.type === 'number') out.push({ ...base, kind: 'number' })
    else if (str.ok) out.push({ ...base, kind: 'string', ...(str.open ? {} : { choices: str.choices }) })
    else if (d.type === 'array' && d.element) {
      const el = unwrap(d.element).core._zod.def
      const es = stringish(d.element)
      if (es.ok) out.push({ ...base, kind: 'list', itemKind: 'string', ...(es.open ? {} : { choices: es.choices }) })
      else if (el.type === 'number') out.push({ ...base, kind: 'list', itemKind: 'number' })
      else out.push({ ...base, kind: 'json' })
    } else out.push({ ...base, kind: 'json' })
  }
  return out
}
