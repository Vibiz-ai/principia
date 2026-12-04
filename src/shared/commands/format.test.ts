import { describe, expect, it } from 'vitest'
import { formatArgv, formatCommand, parseArgv, shellWord } from './argv'
import { byPath, COMMANDS } from './registry'

/** zsh's reading of a line made of bare and single-quoted words (all formatCommand writes) */
function shellSplit(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let has = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (c === "'") {
      const j = line.indexOf("'", i + 1)
      cur += line.slice(i + 1, j)
      i = j
      has = true
    } else if (c === '\\') {
      cur += line[++i]
      has = true
    } else if (c === ' ') {
      if (has) out.push(cur)
      cur = ''
      has = false
    } else {
      cur += c
      has = true
    }
  }
  if (has) out.push(cur)
  return out
}

const roundTrip = (path: string, args: Record<string, unknown>): Record<string, unknown> => {
  const spec = byPath(path)!
  const line = formatCommand(spec, args)
  const words = shellSplit(line)
  expect(words[0]).toBe('principia')
  return parseArgv(words.slice(1)).envelope.args as Record<string, unknown>
}

describe('Copy as command: formatCommand is parseArgv backwards', () => {
  it('a positional goes bare, the business as --business', () => {
    const spec = byPath('worktree create')!
    expect(formatCommand(spec, { project: 'site', title: 'Fix the footer', companyId: 'co_1' })).toBe("principia worktree create site --title 'Fix the footer' --business co_1")
  })

  it('round-trips text, numbers, booleans, JSON objects, lists and awkward strings', () => {
    const cases: [string, Record<string, unknown>][] = [
      ['task create', { task: { title: "Fix the footer's link", companyId: 'co_1', priority: 2 } }],
      ['project add', { paths: ['/Users/me/code/a b', '/tmp/x'], companyId: 'co_9' }],
      ['worktree create', { project: 'site', title: '42', prompt: 'line one\nline two', companyId: 'co_1' }],
      ['activity list', { caller: 'founder/ui', since: '2026-01-01' }],
      ['activity undo', { id: 'aud_123' }],
      ['chat send', { id: 's_1', text: '--not a flag' }],
      ['project list', {}],
      ['business show', { companyId: 'co_1' }]
    ]
    for (const [path, args] of cases) {
      if (!byPath(path)) continue
      expect(roundTrip(path, args), path).toEqual(args)
    }
  })

  it('every command with simple args round-trips (the whole registry)', () => {
    for (const spec of COMMANDS) {
      const args: Record<string, unknown> = {}
      for (const p of spec.positional ?? []) args[p] = spec.variadic && p === spec.positional![spec.positional!.length - 1] ? ['one thing', 'two'] : 'some value'
      args.note = 'true'
      args.count = 3
      const words = shellSplit(formatCommand(spec, args)).slice(1)
      expect(parseArgv(words).envelope.args, spec.path.join(' ')).toEqual(args)
    }
  })

  it('quotes only what a shell would misread', () => {
    expect(shellWord('co_1')).toBe('co_1')
    expect(shellWord('a b')).toBe("'a b'")
    expect(shellWord("it's")).toBe("'it'\\''s'")
    expect(shellWord('$HOME')).toBe("'$HOME'")
    expect(shellWord('')).toBe("''")
    expect(formatArgv(byPath('activity list')!, {})).toEqual(['activity', 'list'])
  })
})
