import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DirectTransport } from '../src/lib/direct.ts'
import { EventStream } from '../src/lib/stream.ts'
import { FailoverTransport, TransportError, type StreamHandlers, type Transport } from '../src/lib/transport.ts'
import { FakeWs, ok } from './helpers.ts'

const hello = { t: 'hello', protocol: '2.0', serverId: 's', seq: 5, connId: 'c' } as const
const status = { cmd: 'status', args: {}, wait: 0 }

/** transports the test switches on and off; closing one ends its calls and says nothing to its stream, as the real ones do */
function lab() {
  const up = { relay: true, direct: true }
  const made: string[] = []
  const streams: { kind: string; h: StreamHandlers }[] = []
  const make = (kind: 'relay' | 'direct') => (): Transport => {
    made.push(kind)
    let closed = false
    return {
      kind,
      async call() {
        await Promise.resolve()
        if (closed || !up[kind]) throw new TransportError(`${kind} down`)
        return ok('status', {})
      },
      openStream(h) {
        streams.push({ kind, h })
        return { send: () => {}, close: () => {} }
      },
      close: () => void (closed = true),
    }
  }
  return { up, made, streams, f: new FailoverTransport([make('relay'), make('direct')]) }
}

describe('failover while the app loads several things at once', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('moves on once however many calls fail together', async () => {
    const l = lab()
    l.up.relay = false
    const all = await Promise.all(Array.from({ length: 5 }, () => l.f.call(status)))
    expect(all.every((r) => r.status === 'ok')).toBe(true)
    expect(l.made).toEqual(['relay', 'direct'])
  })

  it('tells the live stream when a failed call dropped its connection, so it connects again', async () => {
    const l = lab()
    const seen: boolean[] = []
    const s = new EventStream({ transport: l.f, onStatus: (c) => seen.push(c) })
    s.start()
    l.streams[0]!.h.onMessage(hello)
    l.up.relay = false
    await l.f.call(status)
    expect(seen).toEqual([true, false])
    await vi.advanceTimersByTimeAsync(1000)
    expect(l.streams.map((x) => x.kind)).toEqual(['relay', 'direct'])
    l.streams[1]!.h.onMessage(hello)
    expect(seen).toEqual([true, false, true])
    s.stop()
  })

  it('gives up a connection that never says hello, and starts from the relay again', async () => {
    const l = lab()
    const s = new EventStream({ transport: l.f })
    s.start()
    await vi.advanceTimersByTimeAsync(13_000)
    expect(l.streams).toHaveLength(2)
    expect(l.streams[1]!.kind).toBe('relay')
    s.stop()
  })

  it('restart connects at once, also in the middle of an attempt, and the old connection no longer counts', async () => {
    const l = lab()
    const s = new EventStream({ transport: l.f })
    s.start()
    s.restart()
    expect(l.streams).toHaveLength(2)
    l.streams[1]!.h.onMessage(hello)
    l.streams[0]!.h.onClose('late')
    expect(s.isConnected).toBe(true)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(l.streams).toHaveLength(2)
    s.stop()
  })

  it('a direct route that leads nowhere fails within seconds', async () => {
    const t = new DirectTransport({
      baseUrl: 'http://100.64.0.1:7433',
      token: 't',
      reachMs: 5000,
      ws: (u) => new FakeWs(u),
      fetch: (_u, init) => new Promise((_r, no) => init.signal!.addEventListener('abort', () => no(new Error('aborted')))),
    })
    const lost: string[] = []
    t.openStream({ onOpen: () => {}, onMessage: () => {}, onClose: (r) => lost.push(r) })
    const call = expect(t.call(status)).rejects.toBeInstanceOf(TransportError)
    await vi.advanceTimersByTimeAsync(5000)
    await call
    expect(lost).toHaveLength(1)
  })

  it('notices a silent loss in seconds, but lets a slow upload finish', async () => {
    const quiet = lab()
    const s = new EventStream({ transport: quiet.f })
    s.start()
    quiet.streams[0]!.h.onMessage(hello)
    await vi.advanceTimersByTimeAsync(18_500)
    expect(quiet.streams).toHaveLength(2)
    s.stop()

    const busy = lab()
    const s2 = new EventStream({ transport: busy.f })
    s2.start()
    busy.streams[0]!.h.onMessage(hello)
    await vi.advanceTimersByTimeAsync(12_000)
    vi.spyOn(busy.f, 'inflight', 'get').mockReturnValue(1)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(busy.streams).toHaveLength(1)
    s2.stop()
  })
})
