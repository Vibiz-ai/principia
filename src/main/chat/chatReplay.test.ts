import { describe, expect, it } from 'vitest'
import { planChatReplay } from './chatReplay'

const j = (...o: unknown[]): string => o.map((x) => `${JSON.stringify(x)}\n`).join('')

describe('planChatReplay (CLI-FIRST.md §13.3)', () => {
  const init = { type: 'control_request', request_id: 'hive_ab_1', request: { subtype: 'initialize' } }
  const initAnswer = { type: 'control_response', response: { subtype: 'success', request_id: 'hive_ab_1', response: { commands: [], models: [] } } }

  it('keeps the running turn only, minus what the transcript already has, and finds the init answer', () => {
    const out = j(
      initAnswer,
      { type: 'user', uuid: 'u1', isReplay: true, message: { role: 'user', content: 'first' } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'done' }] } },
      { type: 'result', subtype: 'success' },
      { type: 'user', uuid: 'u2', isReplay: true, message: { role: 'user', content: 'second' } },
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'm2' } } },
      { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Thinking' } } },
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Thinking it over' }] } },
      { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'Bash' } } }
    ) + '{"type":"stream_event","ev'
    const input = j(init, { type: 'user', message: { role: 'user', content: 'first' } }, { type: 'user', message: { role: 'user', content: 'second' } })
    const transcript = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'done' }] } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } },
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Thinking it over' }] } }
    ]
    const p = planChatReplay({ out, input, truncated: false, transcript })
    expect(p.init).toEqual({ commands: [], models: [] })
    expect(p.partial).toBe('{"type":"stream_event","ev')
    expect(p.inTurn).toBe(true)
    // the user line and block 0 of m2 are in the transcript; block 1 is not
    expect(p.lines.map((l) => (l.type === 'stream_event' ? `${(l.event as { type: string }).type}:${(l.event as { index?: number }).index ?? ''}` : l.type))).toEqual(['message_start:', 'content_block_start:1'])
  })

  it('reads answers on stdin: allowed, denied, refused', () => {
    const out = j({ type: 'result' }, { type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool' } }, { type: 'control_request', request_id: 'r2', request: { subtype: 'can_use_tool' } }, { type: 'control_request', request_id: 'r3', request: { subtype: 'can_use_tool' } })
    const input = j(
      { type: 'control_response', response: { subtype: 'success', request_id: 'r1', response: { behavior: 'allow' } } },
      { type: 'control_response', response: { subtype: 'success', request_id: 'r2', response: { behavior: 'deny', message: 'no' } } }
    )
    const p = planChatReplay({ out, input, truncated: false, transcript: [] })
    expect([...p.answered]).toEqual([
      ['r1', 'allow'],
      ['r2', 'deny']
    ])
    expect(p.lines).toHaveLength(3)
    expect(p.inTurn).toBe(true)
  })

  it('a ring that lost its start drops the first (cut) line; an idle chat is not in a turn', () => {
    const out = 'pe":"assistant"}\n' + j({ type: 'result', subtype: 'success' })
    const p = planChatReplay({ out, input: 'x"}\n', truncated: true, transcript: [] })
    expect(p.lines).toEqual([])
    expect(p.inTurn).toBe(false)
    expect(p.init).toBeNull()
  })
})
