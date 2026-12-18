/** Human output (the default). `--json` bypasses all of this and prints the result as is. */
import type { ErrorCode } from '@principia/protocol'

const PREFERRED = ['id', 'name', 'state', 'status', 'kind', 'title', 'cli', 'enabled', 'projectId', 'agentId', 'createdAt', 'at']
const MAX_COLS = 6
const MAX_CELL = 48

const isPrimitive = (v: unknown): boolean => v === null || ['string', 'number', 'boolean'].includes(typeof v)

function cell(v: unknown): string {
  const s = v === null || v === undefined ? '-' : isPrimitive(v) ? String(v) : JSON.stringify(v)
  const one = s.replace(/\s+/g, ' ')
  return one.length > MAX_CELL ? one.slice(0, MAX_CELL - 1) + '…' : one
}

function table(items: Record<string, unknown>[]): string {
  if (items.length === 0) return '(none)'
  const keys = new Set<string>()
  for (const it of items) for (const [k, v] of Object.entries(it)) if (isPrimitive(v)) keys.add(k)
  const cols = [...PREFERRED.filter((k) => keys.has(k)), ...[...keys].filter((k) => !PREFERRED.includes(k))].slice(0, MAX_COLS)
  const rows = [cols, ...items.map((it) => cols.map((c) => cell(it[c])))]
  const widths = cols.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)))
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n')
}

function block(obj: Record<string, unknown>, indent = ''): string {
  const lines: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue
    if (isPrimitive(v)) {
      const s = String(v)
      lines.push(s.includes('\n') ? `${indent}${k}:\n${s.replace(/^/gm, indent + '  ')}` : `${indent}${k}: ${s}`)
    } else if (Array.isArray(v) && v.every(isPrimitive)) lines.push(`${indent}${k}: ${v.length ? v.join(', ') : '[]'}`)
    else if (!Array.isArray(v) && typeof v === 'object') lines.push(`${indent}${k}:`, block(v as Record<string, unknown>, indent + '  '))
    else lines.push(`${indent}${k}: ${JSON.stringify(v)}`)
  }
  return lines.join('\n')
}

/**
 * Text safe to print to a terminal: control characters other than newline and tab (ESC, BEL, C1 codes like CSI) are
 * shown as \xNN instead of acting. Results carry untrusted text (a contact's request, a peer reply, an agent's
 * words), and escape sequences could hide or rewrite what the owner reads before approving, or set the clipboard.
 */
export function terminalSafe(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
}

export function formatResult(result: unknown): string {
  return terminalSafe(formatAny(result))
}

function formatAny(result: unknown): string {
  if (result === null || result === undefined) return 'ok'
  if (isPrimitive(result)) return String(result)
  if (Array.isArray(result)) return result.every((r) => r && typeof r === 'object') ? table(result as Record<string, unknown>[]) : JSON.stringify(result)
  const obj = result as Record<string, unknown>
  if (Array.isArray(obj.items) && obj.items.every((r) => r && typeof r === 'object')) {
    const rest = Object.fromEntries(Object.entries(obj).filter(([k, v]) => k !== 'items' && v !== null && v !== undefined))
    const out = [table(obj.items as Record<string, unknown>[])]
    if (Object.keys(rest).length) out.push(block(rest))
    return out.join('\n')
  }
  return block(obj)
}

/**
 * Exit codes, for scripts and agents:
 *   0 ok · 1 other error · 2 usage / invalid args · 3 waiting for an owner approval · 4 unreachable or busy (retry later)
 *   5 not allowed (auth, scope, revoked, denied)
 */
export const EXIT = { ok: 0, error: 1, usage: 2, pending: 3, unavailable: 4, denied: 5 } as const

export function exitCodeFor(code: ErrorCode): number {
  switch (code) {
    case 'bad_request':
    case 'unknown_command':
    case 'invalid_args':
      return EXIT.usage
    case 'unavailable':
    case 'timeout':
    case 'paused':
    case 'rate_limited':
    case 'in_progress':
      return EXIT.unavailable
    case 'unauthorized':
    case 'forbidden':
    case 'revoked':
    case 'presence_required':
    case 'approval_denied':
    case 'approval_expired':
    case 'sandbox_violation':
    case 'bad_signature':
      return EXIT.denied
    default:
      return EXIT.error
  }
}
