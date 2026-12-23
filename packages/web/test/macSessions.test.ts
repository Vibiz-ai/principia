import { describe, expect, it } from 'vitest'
import { macSessionsLine } from '../src/lib/macSessions.tsx'

const now = Date.parse('2026-12-23T10:00:00Z')
const base = { running: false, lastSyncAt: '2026-12-23T09:57:00Z', sessions: 1234, sent: 0, error: null }

describe('the Mac sessions line', () => {
  it('says when the Mac last synced and how many sessions the VM holds', () => {
    expect(macSessionsLine(base, now)).toBe('Mac sessions synced 3 min ago · 1,234 sessions')
    expect(macSessionsLine({ ...base, running: true, sent: 40 }, now)).toBe("Sending this Mac's sessions to the VM… 40 so far")
    expect(macSessionsLine({ ...base, error: 'server offline' }, now)).toBe('Mac sessions: the last sync failed (server offline); synced 3 min ago · 1,234 sessions')
    expect(macSessionsLine({ ...base, lastSyncAt: null, sessions: null }, now)).toBeNull()
    expect(macSessionsLine(null, now)).toBeNull()
  })
})
