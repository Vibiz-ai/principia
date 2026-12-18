import { describe, expect, it } from 'vitest'
import { fireTimes, nextFire, parseCron } from '../src/cron.ts'

const times = (cron: string, tz: string, from: string, n: number) => fireTimes(cron, tz, Date.parse(from), n).map((t) => new Date(t).toISOString())

describe('cron parsing', () => {
  it('parses lists, ranges, steps and names', () => {
    const c = parseCron('*/15 9-17 1,15 JAN-MAR mon-fri')
    expect(c.minutes).toEqual([0, 15, 30, 45])
    expect(c.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17])
    expect([...c.doms]).toEqual([1, 15])
    expect([...c.months]).toEqual([1, 2, 3])
    expect([...c.dows]).toEqual([1, 2, 3, 4, 5])
    expect([...parseCron('0 0 * * 7').dows]).toEqual([0])
    expect([...parseCron('0 0 * * 5-7').dows].sort()).toEqual([0, 5, 6])
  })

  it('rejects bad expressions', () => {
    expect(() => parseCron('* * * *')).toThrow(/5 fields/)
    expect(() => parseCron('60 * * * *')).toThrow(/out of range/)
    expect(() => parseCron('*/0 * * * *')).toThrow(/step/)
    expect(() => parseCron('5-1 * * * *')).toThrow(/backwards/)
  })

  it('day-of-month and day-of-week match either when both are restricted', () => {
    // the 13th, or any Friday (Dec 2026: Fri 18, 25; the 13th is a Sunday)
    expect(times('0 12 13 * 5', 'UTC', '2026-12-12T00:00:00Z', 3)).toEqual(['2026-12-13T12:00:00.000Z', '2026-12-18T12:00:00.000Z', '2026-12-25T12:00:00.000Z'])
  })

  it('returns null for a cron that never fires', () => {
    expect(nextFire('0 0 30 2 *', 'UTC', Date.parse('2026-01-01T00:00:00Z'))).toBeNull()
  })
})

describe('cron in a time zone with DST', () => {
  it('fires in the routine’s own zone', () => {
    expect(times('0 9 * * 1-5', 'America/Argentina/Buenos_Aires', '2026-12-18T00:00:00Z', 2)).toEqual(['2026-12-18T12:00:00.000Z', '2026-12-21T12:00:00.000Z'])
  })

  it('a local time that does not exist (spring forward) fires at the next valid minute', () => {
    // Madrid 2026-03-29: 02:00 CET jumps to 03:00 CEST (01:00Z)
    expect(times('30 2 * * *', 'Europe/Madrid', '2026-03-28T00:00:00Z', 3)).toEqual(['2026-03-28T01:30:00.000Z', '2026-03-29T01:00:00.000Z', '2026-03-30T00:30:00.000Z'])
    // New York 2026-03-08: 02:00 EST jumps to 03:00 EDT (07:00Z)
    expect(times('15 2 * * *', 'America/New_York', '2026-03-07T12:00:00Z', 2)).toEqual(['2026-03-08T07:00:00.000Z', '2026-03-09T06:15:00.000Z'])
  })

  it('several slots inside one gap fire once', () => {
    expect(times('*/15 * * * *', 'Europe/Madrid', '2026-03-29T00:40:00Z', 3)).toEqual(['2026-03-29T00:45:00.000Z', '2026-03-29T01:00:00.000Z', '2026-03-29T01:15:00.000Z'])
  })

  it('a local time that happens twice (fall back) fires once, at its first occurrence', () => {
    // Madrid 2026-10-25: 03:00 CEST falls back to 02:00 CET; 02:30 happens at 00:30Z and 01:30Z
    expect(times('30 2 * * *', 'Europe/Madrid', '2026-10-24T12:00:00Z', 2)).toEqual(['2026-10-25T00:30:00.000Z', '2026-10-26T01:30:00.000Z'])
    expect(times('*/30 * * * *', 'Europe/Madrid', '2026-10-24T23:50:00Z', 5)).toEqual([
      '2026-10-25T00:00:00.000Z',
      '2026-10-25T00:30:00.000Z',
      '2026-10-25T02:00:00.000Z',
      '2026-10-25T02:30:00.000Z',
      '2026-10-25T03:00:00.000Z',
    ])
  })

  it('asking from inside the repeated hour does not fire the repeat', () => {
    // 01:10Z is the second 02:10 in Madrid; the next 02:30 already happened (00:30Z), so the next is tomorrow
    expect(times('30 2 * * *', 'Europe/Madrid', '2026-10-25T01:10:00Z', 1)).toEqual(['2026-10-26T01:30:00.000Z'])
  })

  it('handles a 30-minute DST shift (Lord Howe)', () => {
    // Australia/Lord_Howe 2026-10-04: 02:00 -> 02:30 local
    expect(times('15 2 4 10 *', 'Australia/Lord_Howe', '2026-10-01T00:00:00Z', 1)).toEqual(['2026-10-03T15:30:00.000Z'])
  })
})
