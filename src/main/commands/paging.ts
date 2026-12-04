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

/**
 * A cursor is an offset plus an anchor: the id of the first row of the first page. Lists that grow at the top while
 * someone pages (newest-first logs: `activity list` adds a row on every call) shift the offset by how far the anchor
 * moved, so no row comes twice.
 */
export function encodeCursor(offset: number, command: string, req: unknown, anchor?: string | null): string {
  return Buffer.from(JSON.stringify({ o: offset, q: qhash(command, req), ...(anchor ? { a: anchor } : {}) })).toString('base64url')
}
export function decodeCursor(cursor: string | undefined, command: string, req: unknown): number {
  return readCursor(cursor, command, req).offset
}
function readCursor(cursor: string | undefined, command: string, req: unknown): { offset: number; anchor: string | null } {
  if (!cursor) return { offset: 0, anchor: null }
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown; q?: unknown; a?: unknown }
    if (typeof c.o !== 'number' || c.o < 0 || !Number.isInteger(c.o)) throw new Error('offset')
    if (c.q !== qhash(command, req)) throw new HiveError('bad_request', 'This cursor belongs to a different query; start again without --cursor')
    return { offset: c.o, anchor: typeof c.a === 'string' ? c.a : null }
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

const rowId = (row: unknown): string | null => (row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string' ? (row as { id: string }).id : null)

/**
 * One page of a list (§8.1). Non-list results pass through. `more`: the handler paged itself (a native list given
 * offset + limit rows) and may have more than it returned.
 */
export interface Page {
  result: unknown
  nextCursor: string | null
  /** where this page starts (from the anchor) and how many rows it holds; absent for a result that is not a list */
  at?: { offset: number; anchor: string | null; rows: number; more: boolean }
}
export function page(spec: CommandSpec, command: string, req: unknown, result: unknown, o: { limit?: number; cursor?: string; more?: boolean }): Page {
  if (!spec.list) return { result, nextCursor: null }
  const r = rowsOf(result)
  if (!r) return { result, nextCursor: null }
  const limit = limitOf(spec, o.limit)
  const c = readCursor(o.cursor, command, req)
  // the offset counts from the anchor (the first row of the first page), wherever that row is now
  const at = c.anchor ? Math.max(0, r.rows.findIndex((x) => rowId(x) === c.anchor)) : 0
  const anchor = c.anchor ?? rowId(r.rows[0])
  const start = at + c.offset
  const slice = r.rows.slice(start, start + limit)
  const hasMore = start + limit < r.rows.length || (!!o.more && slice.length === limit)
  const next = hasMore ? encodeCursor(c.offset + limit, command, req, anchor) : null
  return { result: r.wrap(slice), nextCursor: next, at: { offset: c.offset, anchor, rows: slice.length, more: hasMore } }
}

/**
 * §8.1: a page that `bound` cut to fit the size cap points at the first row it left out, so walking the cursors never
 * loses a row. Returns the cursor to use and a hint, or the page's own cursor when nothing was cut.
 */
export function cursorAfterBound(p: Page, kept: number | null, command: string, req: unknown): { nextCursor: string | null; hint: string | null } {
  if (!p.at || kept === null || kept >= p.at.rows) return { nextCursor: p.nextCursor, hint: null }
  return {
    nextCursor: encodeCursor(p.at.offset + kept, command, req, p.at.anchor),
    hint: `This page was cut to ${kept} of ${p.at.rows} rows to fit the size limit; the next cursor starts at the first row left out (or use a smaller --limit).`
  }
}

/**
 * Cuts long strings and, when the whole is still over `max`, drops list rows from the end (or summarizes). `kept`: how
 * many list rows the result holds when rows were dropped (null when no row was dropped). A single row too big for the
 * cap comes back as a stub (`{ id, truncated, bytes }`) so a page always moves forward.
 */
export function bound(result: unknown, max: number): { result: unknown; truncated: boolean; kept: number | null } {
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
  if (size <= max) return { result: out, truncated, kept: null }
  truncated = true
  const r = rowsOf(out)
  if (r && r.rows.length) {
    const all = r.rows
    let rows = all
    while (rows.length && size > max) {
      // shrink by the overshoot, at least one row a turn
      const n = Math.min(rows.length - 1, Math.floor(rows.length * (max / size) * 0.95))
      rows = rows.slice(0, Math.max(0, n))
      out = r.wrap(rows)
      size = Buffer.byteLength(JSON.stringify(out))
    }
    if (!rows.length) {
      // the first row alone is over the cap: a stub of it, so the next cursor moves past it
      const first = all[0]
      const stub = { id: rowId(first), truncated: true, bytes: Buffer.byteLength(JSON.stringify(first ?? null)) }
      out = r.wrap([stub])
      size = Buffer.byteLength(JSON.stringify(out))
      rows = [stub]
    }
    if (size <= max) return { result: out, truncated, kept: rows.length }
  }
  // what is outside the rows is itself over the cap: a preview of the whole
  const json = JSON.stringify(out)
  return { result: { truncated: true, bytes: size, preview: json.slice(0, Math.max(0, max - 512)) }, truncated, kept: null }
}
