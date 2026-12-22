import { describe, expect, it } from 'vitest'
import { laterLabel, pickedTime, pickerDays, quickPicks } from '../src/lib/later.ts'

const local = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m)

describe('later quick picks', () => {
  it('in an hour, tonight at 21:00, tomorrow at 9:00', () => {
    const picks = quickPicks(new Date(2026, 11, 18, 14, 25, 41))
    expect(picks.map((p) => p.label)).toEqual(['In 1 hour', 'Tonight 21:00', 'Tomorrow 9:00'])
    expect(picks[0]!.at).toEqual(local(18, 15, 25))
    expect(picks[1]!.at).toEqual(local(18, 21))
    expect(picks[2]!.at).toEqual(local(19, 9))
  })

  it('from 21:00 on, "Tonight" becomes tomorrow at 21:00', () => {
    for (const now of [local(18, 21), local(18, 23, 30)]) {
      const picks = quickPicks(now)
      expect(picks[1]).toEqual({ label: 'Tomorrow 21:00', at: local(19, 21) })
    }
    expect(quickPicks(local(18, 20, 59))[1]).toEqual({ label: 'Tonight 21:00', at: local(18, 21) })
  })

  it('crosses a month end', () => {
    const picks = quickPicks(new Date(2026, 11, 31, 22))
    expect(picks[1]!.at).toEqual(new Date(2027, 0, 1, 21))
    expect(picks[2]!.at).toEqual(new Date(2027, 0, 1, 9))
  })
})

describe('later labels and the picker', () => {
  it('reads as today, tomorrow or a date', () => {
    const now = local(18, 10)
    expect(laterLabel(local(18, 21), now)).toBe('Today 21:00')
    expect(laterLabel(local(19, 9), now)).toBe('Tomorrow 9:00')
    expect(laterLabel(local(21, 9, 5), now)).toBe('Mon 21 Dec 9:05')
    expect(laterLabel(local(19, 9).toISOString(), now)).toBe('Tomorrow 9:00')
  })

  it('offers a week of days and refuses a time already gone', () => {
    const now = local(18, 10)
    const days = pickerDays(now)
    expect(days.map((d) => d.label)).toEqual(['Today', 'Tomorrow', 'Sun 20', 'Mon 21', 'Tue 22', 'Wed 23', 'Thu 24'])
    expect(pickedTime(days[0]!.day, 9, 0, now)).toBeNull()
    expect(pickedTime(days[0]!.day, 10, 30, now)).toEqual(local(18, 10, 30))
    expect(pickedTime(days[1]!.day, 9, 0, now)).toEqual(local(19, 9))
  })
})
