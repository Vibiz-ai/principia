import { chatMemoryMb } from '@principia/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import type { FetchLike } from '../src/relay-client.ts'
import { project, type Harness, harness, pairPhone } from './helpers.ts'

let h: Harness | null = null
afterEach(async () => {
  await h?.close()
  h = null
})
const VM = { type: 'e2-standard-8', changingTo: null, error: null }
const relay = (status: number, body: unknown, seen: string[] = []): FetchLike => async (url, init) => {
  seen.push(`${init.method} ${new URL(url).pathname} ${init.body ?? ''}`.trim())
  return { ok: status < 400, status, text: async () => JSON.stringify(body) }
}

describe('the VM size', () => {
  it('says the size, and null when the relay does not manage this VM', async () => {
    h = await harness({ config: { relayUrl: 'https://relay.test' }, relayFetch: relay(200, VM) })
    expect(await h.ok('server.size')).toEqual({ vm: VM })
    await h.close()
    h = await harness({ config: { relayUrl: 'https://relay.test' }, relayFetch: relay(404, {}) })
    expect(await h.ok('server.size')).toEqual({ vm: null })
    await h.close()
    h = await harness()
    expect(await h.ok('server.size')).toEqual({ vm: null })
  })

  it('is not changed by anything running on the VM itself', async () => {
    const seen: string[] = []
    h = await harness({ config: { relayUrl: 'https://relay.test' }, relayFetch: relay(200, VM, seen) })
    // the CLI on the VM: the owner, with no device
    const cli = { kind: 'owner', deviceId: null } as const
    expect(await h.call('server.resize', { type: 'e2-highmem-8' }, { caller: cli })).toMatchObject({ status: 'error', error: { code: 'forbidden' } })
    expect(seen).toEqual([])
    const { deviceId } = await pairPhone(h)
    expect(await h.ok('server.resize', { type: 'e2-highmem-8' }, { caller: { kind: 'owner', deviceId } })).toEqual(VM)
    expect(seen).toContain('POST /v1/vm/resize {"type":"e2-highmem-8"}')
  })
})

describe('memory per chat', () => {
  it('is three quarters of the machine', () => {
    const gb = (n: number) => chatMemoryMb(n * 1024 ** 3) / 1024
    expect([4, 7.8, 31.3, 62.8, 125.8].map(gb)).toEqual([4, 5, 23, 47, 64])
  })

  it('applies to chats made before, and leaves a limit someone set alone', async () => {
    h = await harness({ config: { chatMemoryMb: 23 * 1024 } })
        const launch = async (limits = {}) => ({ a: (await h!.ok('agent.launch', { projectId: (await project(h!)).id, prompt: 'x', worktree: 'main', limits })) as any })
    const { a } = await launch()
    expect(a.limits.memoryMaxMb).toBe(23 * 1024)
    const { a: b } = await launch({ memoryMaxMb: 2048 })
    expect(b.limits.memoryMaxMb).toBe(2048)
  })
})
