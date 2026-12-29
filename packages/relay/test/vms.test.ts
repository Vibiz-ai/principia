import { VM_SIZES } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { createRelayApp } from '../src/app.ts'
import { serverIdOfKey } from '../src/crypto.ts'
import { type VmCloud, type VmPlace, Vms, vmsFromEnv } from '../src/vms.ts'
import { BACKENDS, clock, identity, makeStore, signedCall } from './helpers.ts'

const PLACE: VmPlace = { project: 'some-project', zone: 'europe-west8-b', name: 'one' }

/** a VM that takes one look to go off and one to come on */
function fakeCloud(o: { full?: string[]; type?: string; status?: string } = {}) {
  const vm = { status: o.status ?? 'RUNNING', type: o.type ?? 'e2-standard-8' }
  const calls: string[] = []
  let next: string | null = null
  const cloud: VmCloud = {
    async get(p) {
      expect(p).toEqual(PLACE)
      const now = { ...vm }
      if (next) [vm.status, next] = [next, null]
      return now
    },
    async stop() {
      calls.push('stop')
      ;[vm.status, next] = ['STOPPING', 'TERMINATED']
    },
    async start() {
      calls.push(`start ${vm.type}`)
      ;[vm.status, next] = ['STAGING', o.full?.includes(vm.type) ? 'TERMINATED' : 'RUNNING']
    },
    async setType(_p, type) {
      if (vm.status !== 'TERMINATED') throw new Error('it is on')
      calls.push(`size ${type}`)
      vm.type = type
    },
  }
  return { cloud, vm, calls }
}

describe.each(BACKENDS)('VM size ($name)', ({ make }) => {
  async function setup(c = fakeCloud()) {
    const store = await makeStore(make)
    const me = identity()
    const id = serverIdOfKey(me.sign.publicKey)
    const vms = new Vms({ store, places: new Map([[id, PLACE]]), cloud: c.cloud, pollMs: 0, polls: 20 })
    const app = createRelayApp({ store, push: async () => ({ ok: true }) as never, vms, now: clock(Date.now()).now })
    return { ...c, store, me, id, vms, app }
  }

  it('turns the VM off, changes the size and turns it on again', async () => {
    const s = await setup()
    expect((await signedCall(s.app, s.me.sign, 'GET', '/v1/vm', undefined)).json).toEqual({ type: 'e2-standard-8', changingTo: null, error: null })
    const r = await signedCall(s.app, s.me.sign, 'POST', '/v1/vm/resize', { type: 'e2-highmem-8' })
    expect(r).toMatchObject({ status: 200, json: { changingTo: 'e2-highmem-8' } })
    // a second tap while it is changing
    expect((await signedCall(s.app, s.me.sign, 'POST', '/v1/vm/resize', { type: 'e2-standard-16' })).status).toBe(409)
    await s.vms.idle()
    expect(s.calls).toEqual(['stop', 'size e2-highmem-8', 'start e2-highmem-8'])
    expect(s.vm).toEqual({ status: 'RUNNING', type: 'e2-highmem-8' })
    expect((await signedCall(s.app, s.me.sign, 'GET', '/v1/vm', undefined)).json).toEqual({ type: 'e2-highmem-8', changingTo: null, error: null })
  })

  it('goes back to the old size, and on, when there is no room for the new one', async () => {
    const s = await setup(fakeCloud({ full: ['e2-standard-32'] }))
    await s.vms.resize(s.id, 'e2-standard-32')
    await s.vms.idle()
    expect(s.vm).toEqual({ status: 'RUNNING', type: 'e2-standard-8' })
    expect((await s.vms.status(s.id)).error).toMatch(/kept the one it had/)
    // and it can be tried again
    await s.vms.resize(s.id, 'e2-standard-16')
    await s.vms.idle()
    expect(await s.vms.status(s.id)).toEqual({ type: 'e2-standard-16', changingTo: null, error: null })
  })

  it.each([
    ['off, still the old size', { status: 'TERMINATED', type: 'e2-standard-8' }],
    ['off, already the new size', { status: 'TERMINATED', type: 'e2-highmem-8' }],
    ['on again', { status: 'RUNNING', type: 'e2-highmem-8' }],
  ])('finishes a change a stopped relay left half way: %s', async (_n, at) => {
    const s = await setup(fakeCloud(at))
    await s.store.startVmJob({ serverId: s.id, fromType: 'e2-standard-8', toType: 'e2-highmem-8' }, 1)
    await s.vms.resume()
    await s.vms.idle()
    expect(s.vm).toEqual({ status: 'RUNNING', type: 'e2-highmem-8' })
    expect((await s.store.vmJob(s.id))?.state).toBe('done')
  })

  it('refuses other servers, unsigned calls and sizes that are not offered', async () => {
    const s = await setup()
    const other = identity()
    expect((await signedCall(s.app, other.sign, 'GET', '/v1/vm', undefined)).status).toBe(404)
    expect((await signedCall(s.app, other.sign, 'POST', '/v1/vm/resize', { type: 'e2-highmem-8' })).status).toBe(404)
    expect((await s.app.request('/v1/vm')).status).toBe(401)
    expect((await signedCall(s.app, s.me.sign, 'POST', '/v1/vm/resize', { type: 'm3-ultramem-128' })).status).toBe(422)
    expect((await signedCall(s.app, s.me.sign, 'POST', '/v1/vm/resize', { type: 'e2-standard-8' })).status).toBe(409)
    expect(s.calls).toEqual([])
    const none = createRelayApp({ store: s.store, push: async () => ({ ok: true }) as never })
    expect((await signedCall(none, s.me.sign, 'GET', '/v1/vm', undefined)).status).toBe(404)
  })
})

it('reads the VMs from the environment and rejects anything odd in a name', () => {
  expect(vmsFromEnv(undefined).size).toBe(0)
  expect(vmsFromEnv(JSON.stringify({ abc: PLACE })).get('abc')).toEqual(PLACE)
  expect(() => vmsFromEnv(JSON.stringify({ abc: { ...PLACE, name: 'one/../two' } }))).toThrow()
  expect(new Set(VM_SIZES.map((s) => s.type)).size).toBe(VM_SIZES.length)
})
