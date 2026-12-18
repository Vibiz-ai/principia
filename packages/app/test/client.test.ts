import { newId, PrincipiaError, type CmdRequest, type CmdResponse } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { PrincipiaClient } from '../src/lib/client.ts'
import { TransportError, type Transport } from '../src/lib/transport.ts'
import { agent, approval, meta, ok } from './helpers.ts'

function fake(answers: Array<CmdResponse | Error>): Transport & { reqs: CmdRequest[] } {
  const reqs: CmdRequest[] = []
  return {
    kind: 'direct',
    reqs,
    async call(req) {
      reqs.push(req)
      const a = answers.shift()
      if (!a) throw new Error('no more answers')
      if (a instanceof Error) throw a
      return a
    },
    openStream() {
      throw new Error('unused')
    },
    close() {},
  }
}
const noSleep = async () => {}

describe('client', () => {
  it('gives a mutating call one idempotency key and reuses it on every retry', async () => {
    const a = agent()
    const t = fake([
      new TransportError('offline'),
      { status: 'error', error: { code: 'in_progress', message: 'busy' }, meta: meta('agent.send') },
      ok('agent.send', { agent: a, delivery: 'delivered' }),
    ])
    const c = new PrincipiaClient({ transport: t, sleep: noSleep })
    const res = await c.cmd('agent.send', { agentId: a.id, text: 'hi' })
    expect(res.delivery).toBe('delivered')
    expect(t.reqs).toHaveLength(3)
    const keys = new Set(t.reqs.map((r) => r.idempotencyKey))
    expect(keys.size).toBe(1)
    expect([...keys][0]).toMatch(/^app\.req_/)
  })
  it('two intents get two keys', async () => {
    const a = agent()
    const t = fake([ok('agent.send', { agent: a, delivery: 'queued' }), ok('agent.send', { agent: a, delivery: 'queued' })])
    const c = new PrincipiaClient({ transport: t, sleep: noSleep })
    await c.cmd('agent.send', { agentId: a.id, text: 'a' })
    await c.cmd('agent.send', { agentId: a.id, text: 'a' })
    expect(t.reqs[0]!.idempotencyKey).not.toBe(t.reqs[1]!.idempotencyKey)
  })
  it('reads carry no key and fill defaults', async () => {
    const t = fake([ok('inbox.list', { items: [], next: null })])
    const c = new PrincipiaClient({ transport: t, sleep: noSleep })
    await c.cmd('inbox.list', {})
    expect(t.reqs[0]).toMatchObject({ cmd: 'inbox.list', args: { unresolvedOnly: true, limit: 50 }, wait: 0 })
    expect(t.reqs[0]!.idempotencyKey).toBeUndefined()
  })
  it('throws non-retryable errors at once, and checks args before sending', async () => {
    const t = fake([{ status: 'error', error: { code: 'forbidden', message: 'no' }, meta: meta('device.list') }])
    const c = new PrincipiaClient({ transport: t, sleep: noSleep })
    await expect(c.cmd('device.list', {})).rejects.toMatchObject({ code: 'forbidden' })
    expect(t.reqs).toHaveLength(1)
    await expect(c.cmd('agent.get', { agentId: 'nope' })).rejects.toBeInstanceOf(PrincipiaError)
    expect(t.reqs).toHaveLength(1)
  })
  it('gives up after the attempts with unavailable', async () => {
    const t = fake([new TransportError('x'), new TransportError('x')])
    const c = new PrincipiaClient({ transport: t, sleep: noSleep, attempts: 2 })
    await expect(c.cmd('status', {})).rejects.toMatchObject({ code: 'unavailable' })
  })
  it('returns pending_approval from run and refuses it in cmd', async () => {
    const ap = approval()
    const t = fake([{ status: 'pending_approval', approval: ap, meta: meta('queue.pause') }, { status: 'pending_approval', approval: ap, meta: meta('queue.pause') }])
    const c = new PrincipiaClient({ transport: t, sleep: noSleep })
    expect(await c.run('queue.pause', {})).toEqual({ status: 'pending_approval', approval: ap })
    await expect(c.cmd('queue.pause', {})).rejects.toMatchObject({ code: 'conflict' })
  })
  it('validates results against the registry', async () => {
    const t = fake([ok('agent.get', { id: newId('agent') })])
    const c = new PrincipiaClient({ transport: t, sleep: noSleep })
    await expect(c.cmd('agent.get', { agentId: newId('agent') })).rejects.toThrow()
  })
})
