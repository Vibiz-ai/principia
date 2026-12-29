import { chatStatus } from '@principia/link/status'
import type { Subagent } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { canClear } from '../src/lib/cleared.ts'
import { detailLine, elapsed, shortModel, shouldPoll, sortSubagents, spokenTime, summary } from '../src/lib/subagents.ts'
import { agent } from './helpers.ts'

const NOW = Date.parse('2026-12-28T10:10:00.000Z')
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString()
const sub = (over: Partial<Subagent> = {}): Subagent => ({
  id: 's1',
  name: 'Read the docs',
  kind: 'Explore',
  model: 'claude-haiku-4-5-20251001',
  status: 'running',
  startedAt: at(252),
  lastActivityAt: at(1),
  endedAt: null,
  tokens: 12_340,
  outputTokens: 400,
  toolUses: 5,
  now: 'Bash pnpm test',
  depth: 1,
  ...over,
})
const done = (over: Partial<Subagent> = {}) => sub({ status: 'done', endedAt: at(60), ...over })

describe('the strip’s line', () => {
  it('counts the running ones, their tokens and the longest time', () => {
    const items = [sub({ tokens: 400_000 }), sub({ id: 's2', startedAt: at(10), tokens: 12_000 }), done({ id: 's3', tokens: 900_000 })]
    const l = summary({ items, running: 2, total: 3, tokens: 1_312_000 }, NOW)
    expect(l).toMatchObject({ status: 'working', text: '2 subagents · 412k tokens · 4m 12s', spoken: '2 subagents running, 412k tokens, 4 minutes' })
  })
  it('says what they cost in all once none runs', () => {
    expect(summary({ items: [done()], running: 0, total: 12, tokens: 1_200_000 }, NOW)).toMatchObject({ status: 'done', text: '12 subagents done · 1.2M tokens' })
    expect(summary({ items: [done()], running: 0, total: 1, tokens: 500 }, NOW)?.text).toBe('1 subagent done · 500 tokens')
  })
  it('does not call a stopped one done', () => {
    const stopped = done({ id: 's2', status: 'stopped' })
    expect(summary({ items: [done(), stopped], running: 0, total: 2, tokens: 500 }, NOW)?.text).toBe('1 subagent done · 1 stopped · 500 tokens')
    expect(summary({ items: [stopped], running: 0, total: 1, tokens: 500 }, NOW)).toMatchObject({ status: 'stopped', text: '1 subagent stopped · 500 tokens' })
  })
  it('is not there without subagents', () => {
    expect(summary({ items: [], running: 0, total: 0, tokens: 0 }, NOW)).toBeNull()
  })
})

describe('the list', () => {
  it('has the running ones first, then the latest to end', () => {
    const items = [done({ id: 'old', endedAt: at(300) }), sub({ id: 'first' }), done({ id: 'new', endedAt: at(5) }), sub({ id: 'second', startedAt: at(20) })]
    expect(sortSubagents(items).map((x) => x.id)).toEqual(['second', 'first', 'new', 'old'])
    expect(items[0]!.id).toBe('old')
  })
  it('says kind, model, time, tokens and tool uses, and leaves out what is not known', () => {
    expect(detailLine(sub(), NOW)).toBe('Explore · haiku-4-5 · 4m 12s · 12.3k tokens · 5 tool uses')
    expect(detailLine(sub({ kind: null, model: null, toolUses: 1 }), NOW)).toBe('4m 12s · 12.3k tokens · 1 tool use')
    expect(shortModel('gpt-5-codex')).toBe('gpt-5-codex')
  })
  it('stops the time at the end, and never goes below zero', () => {
    expect(elapsed(done(), NOW)).toBe(192_000)
    expect(elapsed(sub({ status: 'stopped', lastActivityAt: at(200) }), NOW)).toBe(52_000)
    expect(elapsed(sub({ startedAt: at(-30) }), NOW)).toBe(0)
  })
  it('reads times out in words', () => {
    expect([10_000, 60_000, 3_600_000, 7_500_000].map(spokenTime)).toEqual(['less than a minute', '1 minute', '1 hour', '2 hours 5 minutes'])
  })
})

describe('asking again', () => {
  const on = { running: 1, said: 0, foreground: true, focused: true, connected: true, supported: true }
  it('goes on only while something runs and the chat is on screen', () => {
    expect(shouldPoll(on)).toBe(true)
    expect(shouldPoll({ ...on, running: 0, said: 2 })).toBe(false)
    expect(shouldPoll({ ...on, running: null, said: 2 })).toBe(true)
    for (const off of ['foreground', 'focused', 'connected', 'supported']) expect(shouldPoll({ ...on, [off]: false })).toBe(false)
  })
})

describe('a chat with subagents at work', () => {
  it('works although its turn is over, and is not cleared', () => {
    const a = agent({ state: 'idle', subagentsRunning: 3 })
    expect(chatStatus(a)).toBe('working')
    expect(canClear(a)).toBe(false)
    expect(chatStatus({ ...a, subagentsRunning: 0 })).toBe('done')
    expect(canClear({ ...a, subagentsRunning: 0 })).toBe(true)
  })
  it('still says that it asked something, failed or ended', () => {
    expect(chatStatus(agent({ state: 'needs_input', stateDetail: 'Which one?', subagentsRunning: 1 }))).toBe('reply')
    expect(chatStatus(agent({ state: 'failed', subagentsRunning: 1 }))).toBe('failed')
    expect(chatStatus(agent({ state: 'done', subagentsRunning: 1 }))).toBe('done')
  })
})
