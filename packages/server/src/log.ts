import type { Redactor } from './redact.ts'

export type Level = 'debug' | 'info' | 'warn' | 'error'
const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void
  info(msg: string, fields?: Record<string, unknown>): void
  warn(msg: string, fields?: Record<string, unknown>): void
  error(msg: string, fields?: Record<string, unknown>): void
}

/** JSON-lines logger. Every message and field goes through the redactor first: secrets never reach a log. */
export function createLogger(redactor: Redactor, opts: { level?: Level; write?: (line: string) => void } = {}): Logger {
  const min = RANK[opts.level ?? 'info']
  const write = opts.write ?? ((line: string) => process.stderr.write(line))
  const emit = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    if (RANK[level] < min) return
    const plain: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(fields ?? {})) plain[k] = v instanceof Error ? v.message : v
    const f = redactor.value(plain) as Record<string, unknown>
    write(`${JSON.stringify({ t: new Date().toISOString(), level, msg: redactor.string(msg), ...f })}\n`)
  }
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  }
}
