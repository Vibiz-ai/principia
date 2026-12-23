import { describe, expect, it } from 'vitest'
import { ALL, filterChips, filterId, keyFromParam, keyToParam, metaLine, placeOf, searchArgs, snippetSegments, timeAgo } from '../src/lib/sessions.ts'

describe('snippetSegments', () => {
  it('splits [[hits]] into bold pieces', () => {
    expect(snippetSegments('fix the [[login]] bug in [[auth]]')).toEqual([
      { text: 'fix the ', hit: false },
      { text: 'login', hit: true },
      { text: ' bug in ', hit: false },
      { text: 'auth', hit: true },
    ])
  })
  it('merges touching hits, drops empty pieces, keeps an unclosed [[ as text', () => {
    expect(snippetSegments('[[a]][[b]] c')).toEqual([
      { text: 'ab', hit: true },
      { text: ' c', hit: false },
    ])
    expect(snippetSegments('x [[]] y')).toEqual([{ text: 'x  y', hit: false }])
    expect(snippetSegments('open [[never closed')).toEqual([{ text: 'open [[never closed', hit: false }])
    expect(snippetSegments('')).toEqual([])
  })
})

describe('timeAgo', () => {
  const now = new Date(2026, 11, 23, 12).getTime()
  it('short relative times, then the date', () => {
    expect(timeAgo(new Date(now - 20_000).toISOString(), now)).toBe('now')
    expect(timeAgo(new Date(now - 5 * 60_000).toISOString(), now)).toBe('5m ago')
    expect(timeAgo(new Date(now - 3 * 3600_000).toISOString(), now)).toBe('3h ago')
    expect(timeAgo(new Date(now - 2 * 86400_000).toISOString(), now)).toBe('2d ago')
    expect(timeAgo(new Date(2026, 11, 3, 9).toISOString(), now)).toBe('Dec 3')
    expect(timeAgo(new Date(2025, 6, 4, 9).toISOString(), now)).toBe('Jul 4, 2025')
    expect(timeAgo('not a date', now)).toBe('')
    // a clock a little ahead is not "in the future"
    expect(timeAgo(new Date(now + 5000).toISOString(), now)).toBe('now')
  })
})

describe('filters', () => {
  it('chips: All, Claude, Codex, one per machine (deduped)', () => {
    const chips = filterChips([{ machine: 'server' }, { machine: 'Mac' }, { machine: 'Mac' }])
    expect(chips.map((c) => [filterId(c.filter), c.label])).toEqual([
      ['all', 'All'],
      ['cli:claude', 'Claude'],
      ['cli:codex', 'Codex'],
      ['machine:server', 'Server'],
      ['machine:Mac', 'Mac'],
    ])
  })
  it('args for session.search', () => {
    expect(searchArgs('  login   bug ', ALL)).toEqual({ query: 'login bug', limit: 50 })
    expect(searchArgs('', { kind: 'cli', cli: 'codex' })).toEqual({ query: '', limit: 50, cli: 'codex' })
    expect(searchArgs('x', { kind: 'machine', machine: 'Mac' }, 20)).toEqual({ query: 'x', limit: 20, machine: 'Mac' })
    expect(searchArgs('a'.repeat(600), ALL).query).toHaveLength(500)
  })
})

describe('rows', () => {
  it('place: repo as owner/repo, else the cwd tail', () => {
    expect(placeOf({ repo: 'github.com/acme/web', cwd: '/x' })).toBe('acme/web')
    expect(placeOf({ repo: 'https://github.com/acme/web.git', cwd: null })).toBe('acme/web')
    expect(placeOf({ repo: 'acme/web', cwd: null })).toBe('acme/web')
    expect(placeOf({ repo: null, cwd: '/Users/me/Projects/web' })).toBe('Projects/web')
    expect(placeOf({ repo: null, cwd: '/' })).toBe('/')
    expect(placeOf({ repo: null, cwd: null })).toBe('')
  })
  it('meta line', () => {
    const now = Date.parse('2026-12-23T12:00:00Z')
    expect(metaLine({ machine: 'server', cli: 'claude', updatedAt: '2026-12-23T09:00:00Z', turns: 12 }, now)).toBe('Server · Claude · 3h ago · 12 turns')
    expect(metaLine({ machine: 'Mac', cli: 'codex', updatedAt: '2026-12-23T11:59:30Z', turns: 1 }, now)).toBe('Mac · Codex · now · 1 turn')
  })
})

describe('key as a route segment', () => {
  it('round-trips whether or not the router decoded it', () => {
    const key = 'Mac mini:claude:3f2a/b%c?d#e'
    const p = keyToParam(key)
    expect(p).not.toMatch(/[/:?#\s]/)
    expect(keyFromParam(p)).toBe(key)
    expect(keyFromParam(decodeURIComponent(p))).toBe(key)
    expect(keyFromParam([p])).toBe(key)
    expect(keyFromParam(undefined)).toBe('')
    expect(keyFromParam('%E0%A4%A')).toBe('%E0%A4%A')
  })
})
