import { describe, expect, it } from 'vitest'
import { argsOf, canUndo, filterActivity, outcomeLabel, whoLabel, type ActivityEntry } from './activity'

const e = (o: Partial<ActivityEntry>): ActivityEntry => ({ id: 'au_1', at: '2026-01-01T00:00:00Z', personId: 'founder', callerKind: 'founder', callerId: 'founder/ui', companyId: 'co_1', command: 'task create', channel: 'tasks:create', args: '{"task":{"title":"x"}}', requestId: null, outcome: 'ok', errorCode: null, durationMs: 3, approvalId: null, undo: null, undoneBy: null, ...o })

describe('Activity rows', () => {
  it('names the caller in plain words', () => {
    expect(whoLabel(e({}))).toBe('You (Mac)')
    expect(whoLabel(e({ callerId: 'founder/cli' }))).toBe('You (terminal)')
    expect(whoLabel(e({ callerId: 'founder/phone' }))).toBe('You (phone)')
    expect(whoLabel(e({ callerKind: 'general', callerId: 'general/s_1' }))).toBe('General')
    expect(whoLabel(e({ callerKind: 'agent', callerId: 'agent:co_1/s_2' }))).toBe('An agent')
  })

  it('says how it ended, and undo only when it ran and was not undone', () => {
    expect(outcomeLabel(e({}))).toEqual({ text: 'Done', tone: 'passed' })
    expect(outcomeLabel(e({ outcome: 'error', errorCode: 'not_found' })).text).toBe('Failed: not found')
    expect(outcomeLabel(e({ undoneBy: 'au_2' })).text).toBe('Undone')
    const undo = { path: ['task', 'update'], args: {} }
    expect(canUndo(e({ undo }))).toBe(true)
    expect(canUndo(e({ undo, undoneBy: 'au_2' }))).toBe(false)
    expect(canUndo(e({ undo, outcome: 'error' }))).toBe(false)
    expect(canUndo(e({}))).toBe(false)
  })

  it('filters by who, failures and text', () => {
    const rows = [e({ id: '1' }), e({ id: '2', callerKind: 'agent', callerId: 'agent:co_1/s', command: 'chat start' }), e({ id: '3', outcome: 'error', command: 'project remove' })]
    expect(filterActivity(rows, 'you').map((r) => r.id)).toEqual(['1', '3'])
    expect(filterActivity(rows, 'agents').map((r) => r.id)).toEqual(['2'])
    expect(filterActivity(rows, 'failed').map((r) => r.id)).toEqual(['3'])
    expect(filterActivity(rows, 'all', 'chat').map((r) => r.id)).toEqual(['2'])
  })

  it('reads the recorded args back for Copy as command', () => {
    expect(argsOf(e({}))).toEqual({ task: { title: 'x' } })
    expect(argsOf(e({ args: '[unserializable]' }))).toEqual({})
    expect(argsOf(e({ args: null }))).toEqual({})
  })
})
