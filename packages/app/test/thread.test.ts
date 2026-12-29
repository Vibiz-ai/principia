import type { TranscriptItem } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { stepFailed, stepLine, summarize, toThread } from '../src/lib/thread.ts'

let seq = 0
const T = '2026-12-18T18:00:00.000Z'
const it_ = (role: TranscriptItem['role'], text: string, toolName: string | null = null): TranscriptItem => ({ seq: seq++, at: T, role, text, toolName })

describe('thread', () => {
  it('folds tool runs between messages into one steps block', () => {
    const blocks = toThread([
      it_('user', 'fix it'),
      it_('tool_use', 'ls', 'Bash'),
      it_('tool_result', 'a.ts'),
      it_('tool_use', 'a.ts', 'Read'),
      it_('tool_result', '...'),
      it_('assistant', 'Found it.'),
      it_('tool_use', 'a.ts', 'Edit'),
    ])
    expect(blocks.map((b) => b.kind)).toEqual(['user', 'steps', 'text', 'steps'])
    const first = blocks[1]
    expect(first?.kind === 'steps' && first.steps.length).toBe(4)
    expect(first?.kind === 'steps' && first.summary).toBe('1 command · 1 file read')
  })

  it('marks a run with a failing result', () => {
    expect(stepFailed(it_('tool_result', 'Error: ENOENT'))).toBe(true)
    expect(stepFailed(it_('tool_result', 'npm ERR! code 1\nexit code 1'))).toBe(true)
    expect(stepFailed(it_('tool_result', 'all 12 tests passed'))).toBe(false)
    expect(stepFailed(it_('tool_use', 'Error: in a command', 'Bash'))).toBe(false)
    const b = toThread([it_('tool_use', 'pnpm test', 'Bash'), it_('tool_result', 'Error: 2 failed')])
    expect(b[0]?.kind === 'steps' && b[0].failed).toBe(true)
  })

  it('names counts in plain words', () => {
    expect(summarize([it_('tool_use', 'x', 'Bash'), it_('tool_use', 'y', 'Bash'), it_('tool_use', 'z', 'Grep'), it_('tool_use', 'w', 'Edit')])).toBe(
      '1 edit · 2 commands · 1 search',
    )
    expect(summarize([it_('system', 'compacted')])).toBe('System note')
  })

  it('drops empty agent messages', () => {
    expect(toThread([it_('assistant', '  ')])).toEqual([])
  })
})

describe('what Claude Code writes as the user', () => {
  const u = (text: string) => it_('user', text)
  const kinds = (items: TranscriptItem[]) => toThread(items).map((b) => (b.kind === 'steps' ? `steps:${b.summary}` : `${b.kind}:${b.text}`))

  it('folds into the steps, never a bubble of yours', () => {
    const report = 'Another Claude session sent a message:\n<agent-message from="a1">\n[Subagent hand-back] The text below is the report.\n  **Done:** 3 sites\n</agent-message>\n\nThat "other Claude session" is an agent working inside this same session.'
    const task = '<task-notification>\n<task-id>a1</task-id>\n<summary>Agent "Site" finished</summary>\n<result>x</result>\n</task-notification>'
    const got = toThread([it_('tool_use', 'ls', 'Bash'), u(report), u(task), u('<system-reminder>\n<x>Read</x>\n</system-reminder>'), it_('assistant', 'All done')])
    expect(got.map((b) => b.kind)).toEqual(['steps', 'text'])
    const run = got[0] as Extract<(typeof got)[number], { kind: 'steps' }>
    expect(run.summary).toBe('1 command · 1 agent report')
    expect(run.steps.map(stepLine)).toEqual(['Bash ls', 'Agent report **Done:** 3 sites', 'Task Agent "Site" finished'])
    expect(kinds([u('This session is being continued from a previous conversation that ran out of context.\n<system-reminder>a</system-reminder>\nSummary: b')])).toEqual(['steps:Earlier messages summarized'])
    expect(kinds([u('Base directory for this skill: /home/x/.claude/skills/vibiz-email\n\n# Email')])).toEqual(['steps:Read a skill'])
    expect(kinds([u('[Request interrupted by user]')])).toEqual(['steps:You stopped it'])
    // cut by the server before its end tag
    expect(kinds([u('<agent-message from="a1">\nlong rep')])).toEqual(['steps:1 agent report'])
  })

  it('reads a text full of blank lines at once', () => {
    const t = Date.now()
    expect(kinds([u(`a${'\n'.repeat(200_000)}b`)])).toHaveLength(1)
    expect(kinds([u('hello\n\n<system-reminder>\na\n\nb\n</system-reminder>\nbye')])[0]).toMatch(/^user:hello\s+bye$/)
    expect(Date.now() - t).toBeLessThan(500)
  })

  it('keeps what you said next to it, without the tags', () => {
    expect(kinds([u('<system-reminder>x</system-reminder>\nbuy the domains')])).toEqual(['user:buy the domains'])
    expect(kinds([u(`${'<task-notification><summary>ok</summary></task-notification>'}\nand now?`)])).toEqual(['steps:Task update', 'user:and now?'])
    expect(kinds([u('\n\n<pasted_content id="8ecf">\nhello there\n</pasted_content id="8ecf">\n')])).toEqual(['user:hello there'])
    expect(kinds([u('<command-message>loop</command-message>\n<command-name>/loop</command-name>\n<command-args>5m check</command-args>')])).toEqual(['user:/loop 5m check'])
    expect(kinds([u('what does <agent-message> mean? and a < b')])).toEqual(['user:what does <agent-message> mean? and a < b'])
  })
})
