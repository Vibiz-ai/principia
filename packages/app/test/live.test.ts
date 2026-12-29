import { isIdleNotice, mergeLive, visibleLive, whyStopped } from '@principia/link/live'
import { inlineText, parseMarkdown } from '@principia/link/markdown'
import { gb, meters } from '@principia/link/machine'
import { sendVoice } from '@principia/link/voice'
import { newId, PrincipiaError, VOICE_PART_CHARS, type LiveMessage, type StreamClientMsg, type TranscriptItem } from '@principia/protocol'
import { describe, expect, it, vi } from 'vitest'
import { EventStream } from '../src/lib/stream.ts'
import type { StreamHandlers, Transport } from '../src/lib/transport.ts'

const agentId = newId('agent')
const live = (messageId: string, text: string, final = false, afterSeq = 0): LiveMessage => ({ agentId, messageId, text, final, afterSeq })
const item = (seq: number, role: TranscriptItem['role'], text: string): TranscriptItem => ({ seq, role, text, at: '2026-12-28T09:00:00.000Z', toolName: null })

describe('live replies', () => {
  it('replaces a message as it grows and hides it once the transcript has it', () => {
    let l = mergeLive([], live('a', 'Hello'))
    l = mergeLive(l, live('a', 'Hello there\n', true))
    expect(l).toHaveLength(1)
    expect(visibleLive(l, [item(0, 'user', 'hi')])).toHaveLength(1)
    expect(visibleLive(l, [item(0, 'user', 'hi'), item(1, 'assistant', 'Hello  there')])).toEqual([])
  })
  it('is hidden even when the transcript came first, but not by an older turn saying the same', () => {
    const l = [live('b', 'Done.', true, 4)]
    expect(visibleLive(l, [item(4, 'user', 'x'), item(5, 'assistant', 'Done.')])).toEqual([])
    expect(visibleLive(l, [item(3, 'assistant', 'Done.'), item(4, 'user', 'x')])).toHaveLength(1)
  })
  it('never shows twice when the whole message reaches the transcript before its last live piece', () => {
    expect(visibleLive([live('c', 'Let me')], [item(0, 'user', 'x'), item(1, 'assistant', 'Let me check')])).toEqual([])
  })
  it('knows the idle notice from a question', () => {
    expect(isIdleNotice('Claude is waiting for your input')).toBe(true)
    expect(isIdleNotice('Which database?')).toBe(false)
  })
  it('an interrupted reply goes away with the next message', () => {
    expect(visibleLive([live('d', 'I was say')], [item(0, 'user', 'x'), item(1, 'user', 'stop')])).toEqual([])
  })
})

describe('stream check', () => {
  function driven() {
    const conns: { h: StreamHandlers; sent: StreamClientMsg[] }[] = []
    const close = vi.fn()
    const t: Transport = {
      kind: 'direct',
      call: () => Promise.reject(new Error('unused')),
      openStream(h) {
        const c = { h, sent: [] as StreamClientMsg[] }
        conns.push(c)
        return { send: (m) => c.sent.push(m), close: () => {} }
      },
      close,
    }
    return { t, conns, close }
  }
  it('opens a new connection when the server does not answer, and only then', () => {
    vi.useFakeTimers()
    const d = driven()
    const s = new EventStream({ transport: d.t })
    s.start()
    d.conns[0]!.h.onMessage({ t: 'hello', protocol: '2.0', serverId: 's', seq: 5, connId: 'c' })
    s.check()
    const ping = d.conns[0]!.sent.at(-1) as { t: 'ping'; id: number }
    expect(ping.t).toBe('ping')
    d.conns[0]!.h.onMessage({ t: 'pong', id: ping.id })
    vi.advanceTimersByTime(6000)
    expect(d.conns).toHaveLength(1)
    s.check()
    vi.advanceTimersByTime(9000)
    expect(d.close).toHaveBeenCalledTimes(1)
    expect(d.conns).toHaveLength(2)
    d.conns[1]!.h.onMessage({ t: 'hello', protocol: '2.0', serverId: 's', seq: 9, connId: 'c2' })
    expect(d.conns[1]!.sent[0]).toMatchObject({ t: 'sub', since: 5 })
    s.stop()
    vi.useRealTimers()
  })
  it('a routine check waits behind an upload; the app coming back does not', () => {
    vi.useFakeTimers()
    const d = driven()
    const s = new EventStream({ transport: d.t })
    s.start()
    d.conns[0]!.h.onMessage({ t: 'hello', protocol: '2.0', serverId: 's', seq: 5, connId: 'c' })
    vi.advanceTimersByTime(35_000)
    expect(d.close).not.toHaveBeenCalled()
    s.check()
    vi.advanceTimersByTime(9000)
    expect(d.close).toHaveBeenCalledTimes(1)
    s.stop()
    vi.useRealTimers()
  })
  it('does not sit out a long retry wait when the app comes back', () => {
    vi.useFakeTimers()
    const d = driven()
    const s = new EventStream({ transport: d.t, backoffMs: () => 30_000 })
    s.start()
    d.conns[0]!.h.onClose('gone')
    s.check()
    expect(d.conns).toHaveLength(2)
    vi.advanceTimersByTime(31_000)
    expect(d.conns).toHaveLength(2)
    s.stop()
    vi.useRealTimers()
  })
})

describe('voice upload', () => {
  it('sends parts in order, retries a dropped one with the same id, and returns the text', async () => {
    const base64 = 'A'.repeat(VOICE_PART_CHARS + 8)
    const seen: string[] = []
    let dropped = false
    const text = await sendVoice(
      async (a) => {
        if (a.part === 1 && !dropped) {
          dropped = true
          throw new PrincipiaError('unavailable', 'relay')
        }
        seen.push(`${a.uploadId}:${a.part}/${a.parts}:${a.audio.length}`)
        return { text: a.part === 1 ? 'hola' : null }
      },
      { base64, mime: 'audio/mp4' },
      { sleep: async () => undefined },
    )
    expect(text).toBe('hola')
    const id = seen[0]!.split(':')[0]
    expect(seen).toEqual([`${id}:0/2:${VOICE_PART_CHARS}`, `${id}:1/2:8`])
  })
  it('a failure that is not about the connection is not retried', async () => {
    const call = vi.fn(() => Promise.reject(new PrincipiaError('conflict', 'no')))
    await expect(sendVoice(call, { base64: 'AAAA', mime: 'audio/mp4' })).rejects.toMatchObject({ code: 'conflict' })
    expect(call).toHaveBeenCalledTimes(1)
  })
})

describe('markdown', () => {
  it('reads what agents write', () => {
    const b = parseMarkdown('## Title\n\nSome **bold** and `co_de*x*`.\n\n- one\n  - two\n1. three\n\n| a | b |\n|---|---|\n| 1 | **2** |\n\n> q\n\n---\n```ts\nconst a = 1\n\n# not a title\n```\nend')
    expect(b.map((x) => x.t)).toEqual(['heading', 'p', 'list', 'table', 'quote', 'hr', 'code', 'p'])
    expect(b[1]).toEqual({ t: 'p', children: [{ t: 'text', text: 'Some ' }, { t: 'bold', children: [{ t: 'text', text: 'bold' }] }, { t: 'text', text: ' and ' }, { t: 'code', text: 'co_de*x*' }, { t: 'text', text: '.' }] })
    expect(b[2]).toMatchObject({ items: [{ depth: 0, marker: '•' }, { depth: 1 }, { depth: 0, marker: '1.' }] })
    expect(b[6]).toEqual({ t: 'code', lang: 'ts', text: 'const a = 1\n\n# not a title' })
  })
  it('leaves names, maths and paths alone, and links only the web', () => {
    const plain = 'use snake_case_name and __init__.py, 2 * 3 * 4, src/*.ts'
    expect(inlineText((parseMarkdown(plain)[0] as unknown as { children: never }).children)).toContain('snake_case_name')
    expect(JSON.stringify(parseMarkdown('2 * 3 * 4 a_b_c'))).not.toContain('italic')
    expect(JSON.stringify(parseMarkdown('[x](javascript:alert(1))'))).not.toContain('"link"')
    expect(parseMarkdown('see https://a.dev/x_y_z.')[0]).toMatchObject({ children: [{ text: 'see ' }, { t: 'link', href: 'https://a.dev/x_y_z' }, { text: '.' }] })
  })
  it('nests and closes emphasis like Markdown does', () => {
    const show = (s: string): string => {
      const w = (n: any[]): string => n.map((x) => (x.t === 'text' ? x.text : `<${x.t}>${x.text ?? w(x.children)}</>`)).join('')
      return w((parseMarkdown(s)[0] as any).children)
    }
    expect(show('**a *b* c** d')).toBe('<bold>a <italic>b</> c</> d')
    expect(show('***x*** y')).toBe('<bold><italic>x</></> y')
    expect(show('**Watch `Vary`.** ok')).toBe('<bold>Watch <code>Vary</>.</> ok')
    expect(show('[**a**](https://b.c/d) *(e)*')).toBe('<link><bold>a</></> <italic>(e)</>')
    expect(show('**open and ~~gone~~ __init__.py')).toBe('**open and <strike>gone</> __init__.py')
    expect(show('``a `b` c`` and `d`')).toBe('<code>a `b` c</> and <code>d</>')
    expect(show('src/**/*.ts and **/*.js')).toBe('src/**/*.ts and **/*.js')
    expect((parseMarkdown('## C# ##')[0] as any).children[0].text).toBe('C#')
  })
  it('an open code fence is already code', () => {
    expect(parseMarkdown('a\n```sh\nls')).toEqual([{ t: 'p', children: [{ t: 'text', text: 'a' }] }, { t: 'code', lang: 'sh', text: 'ls' }])
  })
  it('stays fast on long text', () => {
    const many = ['**a `b [c *d _e ~~f ', '[', '[\\', '`_', '`', '**a ', '__a ', '*', '_a', '![', '[a](https://b ', '[a](http://', '[a](mailto:', 'https://a.b!!!!'].map((x) => x.repeat(100_000 / x.length))
    many.push(`# a${' '.repeat(100_000)}b`, `a|b\n-${' '.repeat(100_000)}x|-`, `https://a.b/${'!'.repeat(100_000)}x`, `**${'a** '.repeat(20_000)}`)
    for (const m of many) {
      const t = Date.now()
      parseMarkdown(m)
      expect(Date.now() - t, m.slice(0, 20)).toBeLessThan(400)
    }
  })
})

it('machine sizes read as people say them', () => {
  expect(gb(32 * 1024 ** 3)).toBe('32 GB')
  const m = { hostname: 'x', os: 'Ubuntu', arch: 'x64', cpu: { model: 'AMD', cores: 8, usedPct: 3 }, memory: { total: 32 * 1024 ** 3, used: 2 * 1024 ** 3 }, swap: null, disk: { total: 0, used: null }, bootedAt: '2026-12-18T09:00:00.000Z', cloud: null }
  expect(meters(m).map((x) => x.pct)).toEqual([3, 6.25, null])
})

describe('titles', () => {
  it('reads a short bold line above something as a title', () => {
    expect(parseMarkdown('**Next steps:**\n\n- one').map((b) => b.t)).toEqual(['heading', 'list'])
    expect(parseMarkdown('**All done.**').map((b) => b.t)).toEqual(['p'])
    expect(parseMarkdown('**Done:** three\n\nmore').map((b) => b.t)).toEqual(['p', 'p'])
  })
})

describe('why a chat stopped', () => {
  const a = (state: 'failed' | 'interrupted' | 'busy', stateReason: 'memory_cap' | 'stopped' | 'crash' | null, stateDetail: string | null = null) =>
    whyStopped({ state, stateReason, stateDetail, limits: { wallTimeMin: 240, stuckAfterMin: 20, dailyBudgetUsd: null, memoryMaxMb: 12288 } })
  it('says it in words, and nothing when you stopped it', () => {
    expect(a('failed', 'memory_cap')).toMatch(/out of memory.*12 GB/)
    expect(a('failed', 'crash', 'exit code 1')).toMatch(/unexpectedly: exit code 1/)
    expect(a('interrupted', 'stopped')).toBeNull()
    expect(a('busy', null)).toBeNull()
  })
})
