import { describe, expect, it } from 'vitest'
import { DirectTransport, streamUrl } from '../src/lib/direct.ts'
import { FailoverTransport, TransportError, type FetchLike, type Transport } from '../src/lib/transport.ts'
import { FakeWs, ok, tick } from './helpers.ts'

describe('direct transport', () => {
  it('posts the envelope with token and protocol headers', async () => {
    const calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> = []
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, init })
      return { status: 200, text: async () => JSON.stringify(ok('status', { x: 1 })) }
    }
    const t = new DirectTransport({ baseUrl: 'http://vm.ts.net:7433/', token: 'tok', fetch, ws: (u) => new FakeWs(u) })
    const res = await t.call({ cmd: 'status', args: {}, wait: 0 })
    expect(res.status).toBe('ok')
    expect(calls[0]!.url).toBe('http://vm.ts.net:7433/v1/cmd')
    expect(calls[0]!.init.headers).toMatchObject({ authorization: 'Bearer tok', 'x-principia-protocol': '2.0' })
    expect(JSON.parse(calls[0]!.init.body!)).toEqual({ cmd: 'status', args: {}, wait: 0 })
  })
  it('turns network failures and non-principiad answers into TransportError', async () => {
    const down = new DirectTransport({ baseUrl: 'http://x', token: 't', fetch: async () => { throw new Error('ECONNREFUSED') }, ws: (u) => new FakeWs(u) })
    await expect(down.call({ cmd: 'status', args: {}, wait: 0 })).rejects.toBeInstanceOf(TransportError)
    const proxy = new DirectTransport({ baseUrl: 'http://x', token: 't', fetch: async () => ({ status: 502, text: async () => '<html>bad gateway' }), ws: (u) => new FakeWs(u) })
    await expect(proxy.call({ cmd: 'status', args: {}, wait: 0 })).rejects.toBeInstanceOf(TransportError)
  })
  it('opens the stream with a hello carrying the token', async () => {
    let ws!: FakeWs
    const t = new DirectTransport({ baseUrl: 'https://vm.ts.net', token: 'tok', fetch: async () => ({ status: 200, text: async () => '' }), ws: (u) => (ws = new FakeWs(u)) })
    const got: string[] = []
    t.openStream({ onOpen: () => got.push('open'), onMessage: (m) => got.push(m.t), onClose: (r) => got.push(`close:${r}`) })
    expect(ws.url).toBe('wss://vm.ts.net/v1/stream')
    ws.open()
    await tick()
    expect(JSON.parse(ws.sent[0]!)).toEqual({ t: 'hello', protocol: '2.0', token: 'tok' })
    ws.deliver({ t: 'pong', id: 1 })
    ws.deliver({ t: 'nonsense' })
    ws.drop('gone')
    expect(got).toEqual(['open', 'pong', 'close:gone'])
    expect(streamUrl('http://a:7433')).toBe('ws://a:7433/v1/stream')
  })
})

describe('failover', () => {
  const make = (kind: 'relay' | 'direct', fails: boolean, log: string[]): Transport => ({
    kind,
    async call() {
      log.push(kind)
      if (fails) throw new TransportError(`${kind} down`)
      return ok('status', {})
    },
    openStream() {
      throw new Error('unused')
    },
    close() {},
  })
  it('falls back to the next transport and stays there', async () => {
    const log: string[] = []
    const f = new FailoverTransport([() => make('relay', true, log), () => make('direct', false, log)])
    await f.call({ cmd: 'status', args: {}, wait: 0 })
    await f.call({ cmd: 'status', args: {}, wait: 0 })
    expect(log).toEqual(['relay', 'direct', 'direct'])
    expect(f.kind).toBe('direct')
  })
  it('throws when every transport is down', async () => {
    const log: string[] = []
    const f = new FailoverTransport([() => make('relay', true, log), () => make('direct', true, log)])
    await expect(f.call({ cmd: 'status', args: {}, wait: 0 })).rejects.toBeInstanceOf(TransportError)
  })
})
