/**
 * CLI-FIRST.md §8.1: paging and bounded output. Lists take --limit (default 50, max 500 unless the spec says less) and
 * --cursor (base64 {offset, queryHash}: a changed query invalidates it). Responses are capped: 256 KiB for agents,
 * 4 MiB for the founder; single strings over 64 KiB are cut.
 */
import { createHash } from 'node:crypto'
import { HiveError } from '../../shared/errors'
import type { CommandSpec } from '../../shared/commands/types'
import { canonical } from './requests'

export const AGENT_MAX_BYTES = 256 * 1024
export const FOUNDER_MAX_BYTES = 4 * 1024 * 1024
export const STRING_MAX = 64 * 1024

const qhash = (command: string, req: unknown): string => createHash('sha256').update(`${command}\n${canonical(req)}`).digest('hex').slice(0, 12)

export function encodeCursor(offset: number, command: string, req: unknown): string {
  return Buffer.from(JSON.stringify({ o: offset, q: qhash(command, req) })).toString('base64url')
}
export function decodeCursor(cursor: string | undefined, command: string, req: unknown): number {
  if (!cursor) return 0
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown; q?: unknown }
    if (typeof c.o !== 'number' || c.o < 0 || !Number.isInteger(c.o)) throw new Error('offset')
    if (c.q !== qhash(command, req)) throw new HiveError('bad_request', 'This cursor belongs to a different query; start again without --cursor')
    return c.o
  } catch (e) {
    if (e instanceof HiveError) throw e
    throw new HiveError('bad_request', 'That cursor is not valid')
  }
}

export function limitOf(spec: CommandSpec, limit: number | undefined): number {
  const l = spec.list
  if (!l) return 0
  if (limit === undefined || limit === null) return l.defaultLimit
  if (!Number.isFinite(limit) || limit < 1) throw new HiveError('bad_request', '--limit must be 1 or more')
  return Math.min(Math.floor(limit), l.maxLimit)
}

/** The rows of a list result: an array, or { items: [] }. */
function rowsOf(result: unknown): { rows: unknown[]; wrap: (rows: unknown[]) => unknown } | null {
  if (Array.isArray(result)) return { rows: result, wrap: (r) => r }
  if (result && typeof result === 'object' && Array.isArray((result as { items?: unknown }).items)) {
    return { rows: (result as { items: unknown[] }).items, wrap: (r) => ({ ...(result as object), items: r }) }
  }
  return null
}

/** One page of a list (§8.1). Non-list results pass through. */
export function page(spec: CommandSpec, command: string, req: unknown, result: unknown, o: { limit?: number; cursor?: string }): { result: unknown; nextCursor: string | null } {
  if (!spec.list) return { result, nextCursor: null }
  const r = rowsOf(result)
  if (!r) return { result, nextCursor: null }
  const limit = limitOf(spec, o.limit)
  const offset = decodeCursor(o.cursor, command, req)
  const slice = r.rows.slice(offset, offset + limit)
  const next = offset + limit < r.rows.length ? encodeCursor(offset + limit, command, req) : null
  return { result: r.wrap(slice), nextCursor: next }
}

/** Cuts long strings and, when the whole is still over `max`, drops list rows from the end (or summarizes). */
export function bound(result: unknown, max: number): { result: unknown; truncated: boolean } {
  let truncated = false
  const cut = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string' && v.length > STRING_MAX) {
      truncated = true
      return `${v.slice(0, STRING_MAX)}…[truncated ${v.length - STRING_MAX} bytes]`
    }
    if (depth > 40 || !v || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map((x) => cut(x, depth + 1))
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = cut(x, depth + 1)
    return out
  }
  let out = cut(result, 0)
  let size = Buffer.byteLength(JSON.stringify(out ?? null))
  if (size <= max) return { result: out, truncated }
  truncated = true
  const r = rowsOf(out)
  if (r && r.rows.length) {
    let rows = r.rows
    while (rows.length && size > max) {
      rows = rows.slice(0, Math.max(0, Math.floor(rows.length * (max / size) * 0.9)))
      out = r.wrap(rows)
      size = Buffer.byteLength(JSON.stringify(out))
    }
    return { result: out, truncated }
  }
  const json = JSON.stringify(out)
  return { result: { truncated: true, bytes: size, preview: json.slice(0, Math.max(0, max - 512)) }, truncated }
}
