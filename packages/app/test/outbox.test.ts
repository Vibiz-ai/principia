import type { TranscriptItem } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { pendingOutgoing, SENT_TTL_MS, type Outgoing } from '../src/lib/outbox.ts'

const t0 = Date.parse('2026-12-18T18:00:00.000Z')
const user = (seq: number, text: string, ms: number): TranscriptItem => ({ seq, at: new Date(ms).toISOString(), role: 'user', text, toolName: null })
const out = (localId: string, text: string, status: Outgoing['status'], at = t0): Outgoing => ({ localId, text, at, status })

describe('outbox', () => {
  it('keeps a message until the transcript shows it, once per transcript item', () => {
    const o = [out('a', 'run the tests', 'sent'), out('b', 'run the tests', 'queued')]
    expect(pendingOutgoing(o, [], t0 + 1000).map((x) => x.localId)).toEqual(['a', 'b'])
    expect(pendingOutgoing(o, [user(1, 'run  the tests\n', t0 + 500)], t0 + 1000).map((x) => x.localId)).toEqual(['b'])
  })

  it('ignores older identical messages and never drops sending or failed ones', () => {
    const o = [out('a', 'yes', 'sent'), out('b', 'yes', 'sending'), out('c', 'yes', 'failed')]
    expect(pendingOutgoing(o, [user(1, 'yes', t0 - 10 * 60_000)], t0).map((x) => x.localId)).toEqual(['a', 'b', 'c'])
  })

  it('stops waiting for an accepted message the transcript never shows', () => {
    expect(pendingOutgoing([out('a', 'hi', 'sent')], [], t0 + SENT_TTL_MS + 1)).toEqual([])
    expect(pendingOutgoing([out('a', 'hi', 'queued')], [], t0 + SENT_TTL_MS + 1)).toHaveLength(1)
  })

  it('clears every message that went in together as one', () => {
    const o = [out('a', 'say BANANA', 'queued'), out('b', 'and count the files', 'queued'), out('c', 'and count the files', 'queued')]
    const joined = user(3, 'say BANANA\n\nand count the files', t0 + 500)
    expect(pendingOutgoing(o, [joined], t0 + 1000).map((x) => x.localId)).toEqual(['c'])
  })
})
