import type { z } from 'zod'

type Shapeish = { shape?: Record<string, unknown>; unwrap?: () => unknown; def?: { type?: string; innerType?: unknown; in?: unknown; options?: unknown[] } } | undefined

function objectShape(schema: unknown): Record<string, unknown> | null {
  let s = schema as Shapeish
  for (let i = 0; i < 6 && s; i++) {
    if (s.shape && typeof s.shape === 'object') return s.shape
    const inner = s.def?.innerType ?? s.def?.in ?? (typeof s.unwrap === 'function' ? s.unwrap() : undefined)
    s = inner as Shapeish
  }
  return null
}

/**
 * Where a channel's request takes a companyId, so a business caller's own can be filled in: [] = top level
 * ({ companyId }), ['task'] = one level down ({ task: { companyId } }); null = it takes none.
 */
export function companyPath(schema: z.ZodType | undefined): string[] | null {
  const shape = objectShape(schema)
  if (!shape) {
    // a union of ops (memory vault, memory proposals): top level when its ops take a companyId
    const options = (schema as Shapeish)?.def?.options
    if (Array.isArray(options) && options.length && options.some((o) => { const sh = objectShape(o); return !!sh && 'companyId' in sh })) return []
    return null
  }
  if ('companyId' in shape) return []
  // one level down only where it is required ({ task: { companyId } } on create, never an update's patch)
  for (const [k, v] of Object.entries(shape)) {
    const inner = objectShape(v)
    const co = inner?.companyId as { safeParse?: (x: unknown) => { success: boolean } } | undefined
    if (co && typeof co.safeParse === 'function' && !co.safeParse(undefined).success) return [k]
  }
  return null
}

/** Does a channel's request schema have a companyId field (top level or one down)? */
export function schemaTakesCompany(schema: z.ZodType | undefined): boolean {
  return companyPath(schema) !== null
}
