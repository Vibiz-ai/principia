import { PrincipiaError, newId } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { createHttpClient, createStream } from '../src/lib/client.ts'
import { parsePairingUri } from '../src/lib/pairing.ts'
import { agent, routine } from './fixtures.ts'

const meta = { cmd: 'x', requestId: 'req_1', protocol: '2.0', replayed: false, durationMs: 1 }

function fakeFetch(answer: unknown) {
  const seen: { url: string; init: RequestInit }[] = []
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, init })
    return new Response(JSON.stringify(answer), { status: 200 })
  }) as unknown as typeof fetch
  return { f, seen }
}

describe('http client', () => {
  it('posts the envelope with protocol and auth headers and validates the result', async () => {
    const { f, seen } = fakeFetch({ status: 'ok', result: { items: [routine()] }, meta })
    const c = createHttpClient({ token: 'tok', fetch: f, live: false })
    const r = await c.cmd('routine.list', {})
    expect(r.status).toBe('ok')
    const { url, init } = seen[0]!
    expect(url).toBe('/v1/cmd')
    const h = init.headers as Record<string, string>
    expect(h['x-principia-protocol']).toBe('2.0')
    expect(h['authorization']).toBe('Bearer tok')
    expect(JSON.parse(String(init.body))).toEqual({ cmd: 'routine.list', args: {} })
  })

  it('refuses a mutating call without an idempotency key and sends the key when given', async () => {
    const { f, seen } = fakeFetch({ status: 'ok', result: routine(), meta })
    const c = createHttpClient({ token: 't', fetch: f, live: false })
    await expect(c.cmd('routine.enable', { routineId: routine().id })).rejects.toMatchObject({ code: 'bad_request' })
    await c.cmd('routine.enable', { routineId: routine().id }, { idempotencyKey: 'web:abc12345' })
    expect(JSON.parse(String(seen[0]!.init.body)).idempotencyKey).toBe('web:abc12345')
  })

  it('turns error envelopes into PrincipiaError and network failures into unavailable', async () => {
    const { f } = fakeFetch({ status: 'error', error: { code: 'revoked', message: 'device revoked' }, meta })
    const c = createHttpClient({ token: 't', fetch: f, live: false })
    const e = await c.cmd('status', {}).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(PrincipiaError)
    expect((e as PrincipiaError).code).toBe('revoked')

    const down = createHttpClient({ token: 't', fetch: (async () => { throw new TypeError('Failed to fetch') }) as unknown as typeof fetch, live: false })
    await expect(down.cmd('status', {})).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('rejects an answer that does not match the protocol', async () => {
    const { f } = fakeFetch({ status: 'ok', result: { nope: true }, meta })
    const c = createHttpClient({ token: 't', fetch: f, live: false })
    await expect(c.cmd('routine.list', {})).rejects.toMatchObject({ code: 'internal' })
  })
})

class FakeWS {
  static all: FakeWS[] = []
  readyState = 0
  sent: any[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  url: string
  constructor(url: string) {
    this.url = url
    FakeWS.all.push(this)
  }
  send(d: string) {
    this.sent.push(JSON.parse(d))
  }
  close() {
    this.readyState = 3
    this.onclose?.()
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  recv(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) })
  }
}

describe('stream', () => {
  it('says hello, subscribes, dedupes events by seq, and resumes from the last seq and ring offset after a reconnect', async () => {
    FakeWS.all = []
    const s = createStream({ baseUrl: 'http://box:7433', token: 'tok', WebSocket: FakeWS as unknown as typeof WebSocket })
    const ws = FakeWS.all[0]!
    expect(ws.url).toBe('ws://box:7433/v1/stream')
    ws.open()
    expect(ws.sent[0]).toEqual({ t: 'hello', protocol: '2.0', token: 'tok' })
    ws.recv({ t: 'hello', protocol: '2.0', serverId: 'srv', seq: 10, connId: 'c1' })
    expect(s.connId()).toBe('c1')
    expect(ws.sent[1]).toEqual({ t: 'sub', topics: ['*', 'agent.live'] })

    const seen: number[] = []
    s.onEvent((e) => seen.push(e.seq))
    const ev = (seq: number) => ({ t: 'event', event: { seq, at: '2026-12-18T09:00:00.000Z', body: { type: 'agent.updated', agent: agent() } } })
    ws.recv(ev(11))
    ws.recv(ev(11))
    ws.recv(ev(12))
    expect(seen).toEqual([11, 12])

    const id = agent().id
    const data: string[] = []
    const h = s.attachTerminal(id, { onData: (_s, d) => data.push(d), onExit: () => {} })
    expect(ws.sent.at(-1)).toEqual({ t: 'term.attach', agentId: id })
    ws.recv({ t: 'term.data', agentId: id, start: 0, data: 'hello ' })
    ws.recv({ t: 'term.data', agentId: id, start: 3, data: 'lo world' }) // overlaps
    expect(data.join('')).toBe('hello world')
    h.input('ls\r')
    expect(ws.sent.at(-1)).toEqual({ t: 'term.input', agentId: id, data: 'ls\r' })

    // reconnect
    ws.readyState = 3
    ws.onclose!()
    expect(s.state()).toBe('closed')
    await new Promise((r) => setTimeout(r, 600))
    const ws2 = FakeWS.all[1]!
    ws2.open()
    ws2.recv({ t: 'hello', protocol: '2.0', serverId: 'srv', seq: 20, connId: 'c2' })
    expect(ws2.sent).toContainEqual({ t: 'sub', topics: ['*', 'agent.live'], since: 12 })
    expect(ws2.sent).toContainEqual({ t: 'term.attach', agentId: id, from: 11 })
    s.close()
  })
})

describe('pairing link', () => {
  const qr = {
    v: 1,
    serverId: 'srv',
    serverName: 'principia',
    serverSignPublicKey: 'A'.repeat(43),
    serverBoxPublicKey: 'A'.repeat(43),
    relayUrl: null,
    tailnetUrl: 'http://principia:7433',
    pairingId: newId('pairing'),
    secret: 'S'.repeat(43),
    expiresAt: '2099-01-01T00:00:00.000Z',
  }
  const enc = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

  it('reads a principia://pair link', () => {
    expect(parsePairingUri(`principia://pair?d=${enc(qr)}`)).toEqual(qr)
  })
  it('refuses garbage and expired links', () => {
    expect(() => parsePairingUri('hello')).toThrow(/not a pairing link/)
    expect(() => parsePairingUri(`principia://pair?d=${enc({ ...qr, expiresAt: '2020-01-01T00:00:00.000Z' })}`)).toThrow(/expired/)
  })
})
