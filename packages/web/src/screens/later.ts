/** Messages for later: the quick picks (In 1 hour, Tonight 21:00, Tomorrow 9:00) and how a time reads. */

export interface LaterPick {
  label: string
  at: Date
}

const pad = (n: number) => String(n).padStart(2, '0')
const hm = (d: Date) => `${d.getHours()}:${pad(d.getMinutes())}`
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function at(day: Date, h: number, m = 0, plusDays = 0): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + plusDays, h, m)
}

/** In 1 hour (to the minute); Tonight 21:00 (from 21:00 on: tomorrow's); Tomorrow 9:00. Local time. */
export function quickPicks(now: Date): LaterPick[] {
  const hour = new Date(now.getTime() + 3_600_000)
  hour.setSeconds(0, 0)
  const lateNow = now.getHours() >= 21
  return [
    { label: 'In 1 hour', at: hour },
    lateNow ? { label: 'Tomorrow 21:00', at: at(now, 21, 0, 1) } : { label: 'Tonight 21:00', at: at(now, 21) },
    { label: 'Tomorrow 9:00', at: at(now, 9, 0, 1) },
  ]
}

/** "Today 21:00", "Tomorrow 9:00", "Mon 21 Dec 9:00" (local). */
export function laterLabel(when: Date | string, now: Date = new Date()): string {
  const d = typeof when === 'string' ? new Date(when) : when
  const days = Math.round((at(d, 0).getTime() - at(now, 0).getTime()) / 86_400_000)
  if (days === 0) return `Today ${hm(d)}`
  if (days === 1) return `Tomorrow ${hm(d)}`
  return `${WEEKDAY[d.getDay()]} ${d.getDate()} ${MONTH[d.getMonth()]} ${hm(d)}`
}

/** The custom picker's days: today and the next `n - 1`. */
export function pickerDays(now: Date, n = 7): Array<{ label: string; day: Date }> {
  return Array.from({ length: n }, (_, i) => {
    const day = at(now, 0, 0, i)
    return { label: i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : `${WEEKDAY[day.getDay()]} ${day.getDate()}`, day }
  })
}

/** A day plus an hour and minute (local); null when that time has already passed. */
export function pickedTime(day: Date, hour: number, minute: number, now: Date): Date | null {
  const d = at(day, hour, minute)
  return d.getTime() > now.getTime() ? d : null
}
