import { newId, type StreamClientMsg, type StreamServerMsg } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { EventStream } from '../src/lib/stream.ts'
import type { StreamHandlers, Transport } from '../src/lib/transport.ts'
import { agent, T } from './helpers.ts'

/** A transport whose stream the test drives by hand. */
function driven() {
  const conns: Array<{ h: StreamHandlers; sent: StreamClientMsg[]; closed: boolean }> = []
  const t: Transport = {
    kind: 'direct',
    async call() {
      throw new Error('unused')
    },
    openStream(h) {
      const c = { h, sent: [] as StreamClientMsg[], closed: false }
      conns.push(c)
      return { send: (m) => c.sent.push(m), close: () => (c.closed = true) }
    },
    close() {},
  }
  return { t, conns, last: () => conns[conns.length - 1]! }
}

describe('event stream', () => {
  it('subscribes, delivers matching events once, and replays from the last seq after a reconnect', () => {
    const d = driven()
    const timers: Array<() => void> = []
    const s = new EventStream({ transport: d.t, setTimer: (fn) => timers.push(fn), clearTimer: () => {} })
    const got: string[] = []
    s.on(['agent'], (b) => got.push(b.type))
    s.start()
    const server = (m: StreamServerMsg) => d.last().h.onMessage(m)
    server({ t: 'hello', protocol: '2.0', serverId: 'srv', seq: 10, connId: 'c1' })
    expect(d.last().sent[0]).toEqual({ t: 'sub', topics: ['*', 'agent.live'] })
    const a = agent()
    server({ t: 'event', event: { seq: 11, at: T, body: { type: 'agent.updated', agent: a } } })
    server({ t: 'event', event: { seq: 11, at: T, body: { type: 'agent.updated', agent: a } } })
    server({ t: 'event', event: { seq: 12, at: T, body: { type: 'routine.deleted', routineId: 'x' } } })
    expect(got).toEqual(['agent.updated'])
    expect(s.isConnected).toBe(true)

    d.last().h.onClose('network')
    expect(s.isConnected).toBe(false)
    expect(timers).toHaveLength(1)
    timers[0]!()
    expect(d.conns).toHaveLength(2)
    server({ t: 'hello', protocol: '2.0', serverId: 'srv', seq: 20, connId: 'c2' })
    expect(d.last().sent[0]).toEqual({ t: 'sub', topics: ['*', 'agent.live'], since: 12 })
    s.stop()
    expect(d.last().closed).toBe(true)
  })

  it('calls onResync when the server lost our place', () => {
    const d = driven()
    let resyncs = 0
    const s = new EventStream({ transport: d.t, onResync: () => resyncs++ })
    s.start()
    d.last().h.onMessage({ t: 'resync', seq: 99 })
    expect(resyncs).toBe(1)
    expect(s.lastSeq).toBe(99)
    s.stop()
  })

  it('attaches terminals, re-attaches from the last offset, and drops overlap', () => {
    const d = driven()
    const timers: Array<() => void> = []
    const s = new EventStream({ transport: d.t, setTimer: (fn) => timers.push(fn), clearTimer: () => {} })
    s.start()
    const agentId = newId('agent')
    const data: string[] = []
    const stop = s.watchTerminal(agentId, (c) => data.push('exit' in c ? 'EXIT' : 'size' in c ? `SIZE ${c.size.cols}x${c.size.rows}` : c.data))
    d.last().h.onMessage({ t: 'hello', protocol: '2.0', serverId: 'srv', seq: 1, connId: 'c' })
    expect(d.last().sent).toContainEqual({ t: 'term.attach', agentId })
    d.last().h.onMessage({ t: 'term.size', agentId, cols: 120, rows: 40 })
    expect(data.shift()).toBe('SIZE 120x40')
    d.last().h.onMessage({ t: 'term.data', agentId, start: 0, data: 'hello ' })
    d.last().h.onClose('x')
    timers[0]!()
    d.last().h.onMessage({ t: 'hello', protocol: '2.0', serverId: 'srv', seq: 1, connId: 'c2' })
    expect(d.last().sent).toContainEqual({ t: 'term.attach', agentId, from: 6 })
    d.last().h.onMessage({ t: 'term.data', agentId, start: 3, data: 'lo world' })
    d.last().h.onMessage({ t: 'term.exit', agentId, code: 0, signal: null })
    expect(data).toEqual(['hello ', 'world', 'EXIT'])
    stop()
    expect(d.last().sent).toContainEqual({ t: 'term.detach', agentId })
    s.stop()
  })
})

describe('terminal input', () => {
  it('keeps the connection id from hello and sends keys only while connected', () => {
    const d = driven()
    const s = new EventStream({ transport: d.t, setTimer: () => 0, clearTimer: () => {} })
    expect(s.termInput('agt_x', '1')).toBe(false)
    s.start()
    d.last().h.onMessage({ t: 'hello', protocol: '2.0', serverId: 'srv', seq: 1, connId: 'c9' })
    expect(s.connId).toBe('c9')
    expect(s.termInput('agt_x', '\r')).toBe(true)
    expect(d.last().sent).toContainEqual({ t: 'term.input', agentId: 'agt_x', data: '\r' })
    d.last().h.onClose('test')
    expect(s.connId).toBeNull()
  })
})
