/**
 * 5-field cron in an IANA time zone, with the DST rules of the spec:
 *  - a local time that does not exist (spring forward) fires at the next valid local minute;
 *  - a local time that happens twice (fall back) fires once, at its first occurrence.
 * Several slots that fall into one gap all map to the same instant, so they fire once (the run dedupe key is the
 * instant). Standard (Vixie) semantics: when both day-of-month and day-of-week are restricted, either may match.
 */
import { PrincipiaError } from '@principia/protocol'

export interface CronSpec {
  minutes: number[]
  hours: number[]
  doms: Set<number>
  months: Set<number>
  dows: Set<number>
  domStar: boolean
  dowStar: boolean
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const DOWS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']

function bad(msg: string): never {
  throw new PrincipiaError('invalid_args', `cron: ${msg}`)
}

function parseField(field: string, min: number, max: number, names: string[] | null, nameBase: number, label: string): number[] {
  const out = new Set<number>()
  const val = (t: string): number => {
    const up = t.toUpperCase()
    if (names) {
      const i = names.indexOf(up)
      if (i >= 0) return i + nameBase
    }
    if (!/^\d+$/.test(t)) bad(`bad value "${t}" in ${label}`)
    const n = Number(t)
    // day-of-week 7 is Sunday
    if (label === 'day-of-week' && n === 7) return 0
    if (n < min || n > max) bad(`${label} value ${n} out of range ${min}-${max}`)
    return n
  }
  for (const part of field.split(',')) {
    if (!part) bad(`empty item in ${label}`)
    const [range, stepStr, extra] = part.split('/')
    if (extra !== undefined) bad(`bad step in ${label}`)
    const step = stepStr === undefined ? 1 : Number(stepStr)
    if (!Number.isInteger(step) || step < 1) bad(`bad step in ${label}`)
    let lo: number
    let hi: number
    if (range === '*' || range === '?') {
      if (range === '?' && label !== 'day-of-month' && label !== 'day-of-week') bad(`"?" only allowed in day fields`)
      lo = min
      hi = label === 'day-of-week' ? 6 : max
    } else if (range!.includes('-')) {
      const [a, z] = range!.split('-')
      lo = val(a!)
      hi = val(z!)
      if (label === 'day-of-week' && z === '7') hi = 7
      if (hi < lo) bad(`backwards range in ${label}`)
    } else {
      lo = val(range!)
      hi = stepStr === undefined ? lo : label === 'day-of-week' ? 6 : max
    }
    for (let v = lo; v <= hi; v += step) out.add(label === 'day-of-week' ? v % 7 : v)
  }
  return [...out].sort((x, y) => x - y)
}

export function parseCron(expr: string): CronSpec {
  const f = expr.trim().split(/\s+/)
  if (f.length !== 5) bad('expected 5 fields: minute hour day-of-month month day-of-week')
  const [mi, h, dom, mon, dow] = f as [string, string, string, string, string]
  return {
    minutes: parseField(mi, 0, 59, null, 0, 'minute'),
    hours: parseField(h, 0, 23, null, 0, 'hour'),
    doms: new Set(parseField(dom, 1, 31, null, 1, 'day-of-month')),
    months: new Set(parseField(mon, 1, 12, MONTHS, 1, 'month')),
    dows: new Set(parseField(dow, 0, 7, DOWS, 0, 'day-of-week')),
    domStar: dom.startsWith('*') || dom === '?',
    dowStar: dow.startsWith('*') || dow === '?',
  }
}

// ---- time zone arithmetic ---------------------------------------------------------------------------------------

const fmts = new Map<string, Intl.DateTimeFormat>()
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmts.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    })
    fmts.set(tz, f)
  }
  return f
}

const MIN = 60_000
const DAY = 86_400_000

/** The local wall clock at an instant, as "wall ms" (Date.UTC of the local fields), minute precision. */
export function wallAt(tz: string, ms: number): number {
  const p: Record<string, number> = {}
  for (const part of fmt(tz).formatToParts(new Date(Math.floor(ms / MIN) * MIN))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value)
  }
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour! % 24, p.minute!)
}

/** UTC offset in minutes at an instant. */
const offsetAt = (tz: string, ms: number): number => (wallAt(tz, ms) - Math.floor(ms / MIN) * MIN) / MIN

/**
 * The instants at which the local clock shows `wall`: [] in a gap, one normally, two in a fall-back overlap
 * (ascending).
 */
export function instantsOf(tz: string, wall: number): number[] {
  const offs = new Set([offsetAt(tz, wall - DAY), offsetAt(tz, wall), offsetAt(tz, wall + DAY)])
  const out: number[] = []
  for (const o of offs) {
    const t = wall - o * MIN
    if (wallAt(tz, t) === wall && !out.includes(t)) out.push(t)
  }
  return out.sort((a, c) => a - c)
}

/** The instant a local wall time fires at under the DST rules (gap: next valid minute; overlap: first). */
export function fireInstant(tz: string, wall: number): number {
  for (let w = wall, i = 0; i < 24 * 60; w += MIN, i++) {
    const ts = instantsOf(tz, w)
    if (ts.length > 0) return ts[0]!
  }
  throw new PrincipiaError('internal', `no valid local time near ${new Date(wall).toISOString()} in ${tz}`)
}

function dayMatches(c: CronSpec, wallDay: number): boolean {
  const d = new Date(wallDay)
  if (!c.months.has(d.getUTCMonth() + 1)) return false
  const domOk = c.doms.has(d.getUTCDate())
  const dowOk = c.dows.has(d.getUTCDay())
  if (c.domStar && c.dowStar) return true
  if (c.domStar) return dowOk
  if (c.dowStar) return domOk
  return domOk || dowOk
}

const SEARCH_DAYS = 366 * 5

/** The first fire instant strictly after `after` (ms), or null if the cron never fires (e.g. Feb 30). */
export function nextFire(cron: string | CronSpec, tz: string, after: number): number | null {
  const c = typeof cron === 'string' ? parseCron(cron) : cron
  const startWall = wallAt(tz, after)
  // start a day early: a fall-back hour means the wall clock at `after` can be behind a first occurrence
  const day0 = Math.floor(startWall / DAY) * DAY - DAY
  for (let k = 0; k <= SEARCH_DAYS; k++) {
    const day = day0 + k * DAY
    if (!dayMatches(c, day)) continue
    for (const h of c.hours) {
      for (const m of c.minutes) {
        const wall = day + h * 3_600_000 + m * MIN
        if (wall < startWall - 3 * 3_600_000) continue
        const t = fireInstant(tz, wall)
        if (t > after) return t
      }
    }
  }
  return null
}

/** The next `count` fire instants after `from`. */
export function fireTimes(cron: string, tz: string, from: number, count: number): number[] {
  const c = parseCron(cron)
  const out: number[] = []
  let t = from
  while (out.length < count) {
    const n = nextFire(c, tz, t)
    if (n === null) break
    out.push(n)
    t = n
  }
  return out
}
