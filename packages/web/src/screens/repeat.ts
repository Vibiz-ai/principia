/** Repeat a chat: a schedule the owner picks, turned into a 5-field cron in their own time zone. */
import type { TranscriptItem } from '@principia/protocol'

export type RepeatSchedule =
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekdays'; hour: number; minute: number }
  | { kind: 'weekly'; day: number; hour: number; minute: number }
  | { kind: 'hours'; every: number }

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
/** "Every N hours" choices that divide a day evenly */
export const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12]

const clampInt = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)))

/** minute hour day-of-month month day-of-week */
export function cronOf(s: RepeatSchedule): string {
  if (s.kind === 'hours') return `0 ${clampInt(s.every, 1, 23) === 1 ? '*' : `*/${clampInt(s.every, 1, 23)}`} * * *`
  const m = clampInt(s.minute, 0, 59)
  const h = clampInt(s.hour, 0, 23)
  if (s.kind === 'daily') return `${m} ${h} * * *`
  if (s.kind === 'weekdays') return `${m} ${h} * * 1-5`
  return `${m} ${h} * * ${clampInt(s.day, 0, 6)}`
}

const time = (h: number, m: number) => `${h}:${String(m).padStart(2, '0')}`

export function describeSchedule(s: RepeatSchedule): string {
  if (s.kind === 'hours') return s.every === 1 ? 'Every hour' : `Every ${s.every} hours`
  if (s.kind === 'daily') return `Every day at ${time(s.hour, s.minute)}`
  if (s.kind === 'weekdays') return `Weekdays at ${time(s.hour, s.minute)}`
  return `Every ${WEEKDAYS[s.day]} at ${time(s.hour, s.minute)}`
}

/** The device's IANA zone (the owner's), UTC when the runtime does not say. */
export function ownerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** The chat's first message from the owner: what the routine will be told each time. */
export function firstPrompt(items: TranscriptItem[]): string {
  return items.find((i) => i.role === 'user' && i.text.trim())?.text.trim() ?? ''
}

/** "HH:MM" -> hour and minute, or null. */
export function parseTime(t: string): { hour: number; minute: number } | null {
  const m = /^\s*(\d{1,2})(?::(\d{2}))?\s*$/.exec(t)
  if (!m) return null
  const hour = Number(m[1])
  const minute = m[2] ? Number(m[2]) : 0
  return hour <= 23 && minute <= 59 ? { hour, minute } : null
}
