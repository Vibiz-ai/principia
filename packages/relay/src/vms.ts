/**
 * Changing a VM's size from the app. The VM cannot do it itself (it has to be off meanwhile), so it asks the relay with
 * a request signed by its own key, and the relay turns it off, changes the size and turns it on again.
 *
 * Which VM a server runs on comes from the relay's own configuration, never from the request: a server can only ever
 * change the VM listed under its id. The job is kept in the store, so a relay that restarts half way finishes it.
 * Whatever goes wrong, the VM is turned on again.
 */
import { PrincipiaError, VM_SIZES, type VmStatus } from '@principia/protocol'
import { z } from 'zod'
import type { RelayStore } from './store.ts'

const VmPlace = z.object({
  project: z.string().regex(/^[a-z][a-z0-9-]{4,40}$/),
  zone: z.string().regex(/^[a-z]+-[a-z]+[0-9]+-[a-z]$/),
  name: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
})
export type VmPlace = z.infer<typeof VmPlace>

/** RELAY_VMS: {"<serverId>": {"project", "zone", "name"}} */
export function vmsFromEnv(text: string | undefined): Map<string, VmPlace> {
  return new Map(Object.entries(text ? z.record(z.string(), VmPlace).parse(JSON.parse(text)) : {}))
}

export interface VmState {
  /** RUNNING, STOPPING, TERMINATED (off), STAGING, PROVISIONING… */
  status: string
  type: string
}
export interface VmCloud {
  get(vm: VmPlace): Promise<VmState>
  stop(vm: VmPlace): Promise<void>
  start(vm: VmPlace): Promise<void>
  setType(vm: VmPlace, type: string): Promise<void>
}

/** Compute Engine over HTTP, as the service account this relay runs as (its token comes from the metadata server). */
export function computeEngine(fetchImpl: typeof fetch = fetch): VmCloud {
  let token: { value: string; until: number } | null = null
  const bearer = async (): Promise<string> => {
    if (token && token.until > Date.now()) return token.value
    const r = await fetchImpl('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(5000),
    })
    if (!r.ok) throw new Error(`no token (HTTP ${r.status})`)
    const t = (await r.json()) as { access_token: string; expires_in: number }
    token = { value: t.access_token, until: Date.now() + (t.expires_in - 120) * 1000 }
    return token.value
  }
  const call = async (method: 'GET' | 'POST', vm: VmPlace, action = '', body?: unknown): Promise<unknown> => {
    const r = await fetchImpl(`https://compute.googleapis.com/compute/v1/projects/${vm.project}/zones/${vm.zone}/instances/${vm.name}${action}`, {
      method,
      headers: { authorization: `Bearer ${await bearer()}`, 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: AbortSignal.timeout(20_000),
    })
    const out = (await r.json().catch(() => ({}))) as { error?: { message?: string } }
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${String(out.error?.message ?? 'no message').slice(0, 300)}`)
    return out
  }
  return {
    async get(vm) {
      const i = (await call('GET', vm)) as { status: string; machineType: string }
      return { status: i.status, type: i.machineType.split('/').pop()! }
    },
    async stop(vm) {
      await call('POST', vm, '/stop')
    },
    async start(vm) {
      await call('POST', vm, '/start')
    },
    async setType(vm, type) {
      await call('POST', vm, '/setMachineType', { machineType: `zones/${vm.zone}/machineTypes/${type}` })
    },
  }
}

export interface VmsOptions {
  store: RelayStore
  places: Map<string, VmPlace>
  cloud: VmCloud
  now?: () => number
  log?: (msg: string) => void
  /** between looks at the VM; tests make it 0 */
  pollMs?: number
  /** looks per step before giving up on it */
  polls?: number
}

export class Vms {
  private readonly o: VmsOptions
  private readonly now: () => number
  private readonly running = new Map<string, Promise<void>>()
  constructor(o: VmsOptions) {
    this.o = o
    this.now = o.now ?? Date.now
  }

  private place(serverId: string): VmPlace {
    const p = this.o.places.get(serverId)
    if (!p) throw new PrincipiaError('not_found', 'this relay does not manage the VM of this server')
    return p
  }

  async status(serverId: string): Promise<VmStatus> {
    const [vm, job] = [await this.o.cloud.get(this.place(serverId)).catch((e: Error) => this.unreachable(e)), await this.o.store.vmJob(serverId)]
    return { type: vm.type, changingTo: job?.state === 'running' ? job.toType : null, error: job?.state === 'failed' ? job.error : null }
  }

  /** Starts the change and answers at once: the VM that asks goes off in a moment. */
  async resize(serverId: string, type: string): Promise<VmStatus> {
    const place = this.place(serverId)
    if (!VM_SIZES.some((s) => s.type === type)) throw new PrincipiaError('invalid_args', 'not a size this relay offers')
    const vm = await this.o.cloud.get(place).catch((e: Error) => this.unreachable(e))
    if (vm.type === type) throw new PrincipiaError('conflict', 'the VM already has this size')
    if (!(await this.o.store.startVmJob({ serverId, fromType: vm.type, toType: type }, this.now()))) throw new PrincipiaError('conflict', 'the VM is already changing size')
    this.run(serverId)
    return { type: vm.type, changingTo: type, error: null }
  }

  /** Jobs a relay that stopped left half way. */
  async resume(): Promise<void> {
    for (const j of await this.o.store.runningVmJobs()) if (this.o.places.has(j.serverId)) this.run(j.serverId)
  }

  /** resolves when nothing is changing (tests, shutdown) */
  async idle(): Promise<void> {
    await Promise.all(this.running.values())
  }

  private unreachable(e: Error): never {
    this.o.log?.(`vm: ${e.message}`)
    throw new PrincipiaError('unavailable', 'the relay could not reach the VM’s settings')
  }

  private run(serverId: string): void {
    if (this.running.has(serverId)) return
    const p = this.change(serverId)
      .catch((e: Error) => this.o.log?.(`vm ${serverId}: ${e.message}`))
      .finally(() => this.running.delete(serverId))
    this.running.set(serverId, p)
  }

  private async change(serverId: string): Promise<void> {
    const job = await this.o.store.vmJob(serverId)
    if (!job || job.state !== 'running') return
    const vm = this.place(serverId)
    const { cloud, log } = this.o
    let error: string | null = null
    try {
      const at = await this.until(vm, (s) => s.status !== 'STOPPING' && s.status !== 'STAGING' && s.status !== 'PROVISIONING')
      if (at.type !== job.toType) {
        if (at.status !== 'TERMINATED') {
          await cloud.stop(vm)
          await this.until(vm, (s) => s.status === 'TERMINATED')
        }
        await cloud.setType(vm, job.toType)
        await this.until(vm, (s) => s.type === job.toType)
      }
      await this.turnOn(vm)
      log?.(`vm ${vm.name}: ${job.fromType} -> ${job.toType}`)
    } catch (e) {
      log?.(`vm ${vm.name}: could not become ${job.toType}: ${(e as Error).message}`)
      error = 'The VM could not change size, so it kept the one it had. Try again later or pick another size.'
      await this.back(vm, job.fromType)
    }
    await this.o.store.endVmJob(serverId, error, this.now())
  }

  /** the old size again, and on: tried until it works, because a VM left off is worse than anything else here */
  private async back(vm: VmPlace, type: string): Promise<void> {
    for (let i = 0; i < 20; i++) {
      try {
        const s = await this.until(vm, (x) => x.status === 'RUNNING' || x.status === 'TERMINATED')
        if (s.status === 'RUNNING') return
        if (s.type !== type) {
          await this.o.cloud.setType(vm, type)
          await this.until(vm, (x) => x.type === type)
        }
        await this.turnOn(vm)
        return
      } catch (e) {
        this.o.log?.(`vm ${vm.name}: turning it on again failed (${i + 1}): ${(e as Error).message}`)
        await this.wait(5)
      }
    }
    this.o.log?.(`vm ${vm.name}: IS STILL OFF, turn it on by hand`)
  }

  private async turnOn(vm: VmPlace): Promise<void> {
    if ((await this.o.cloud.get(vm)).status === 'RUNNING') return
    await this.o.cloud.start(vm)
    // no machine of this size free right now: it goes back to off by itself
    let begun = false
    let off = 0
    await this.until(vm, (s) => {
      if (s.status !== 'TERMINATED') begun = true
      else if (begun || ++off > 10) throw new Stop('it did not start')
      return s.status === 'RUNNING'
    })
  }

  private async until(vm: VmPlace, ok: (s: VmState) => boolean): Promise<VmState> {
    let last = ''
    for (let i = 0; i < (this.o.polls ?? 100); i++) {
      if (i > 0) await this.wait(1)
      try {
        const s = await this.o.cloud.get(vm)
        if (ok(s)) return s
        last = `${s.status} ${s.type}`
      } catch (e) {
        if (e instanceof Stop) throw e
        last = (e as Error).message // one failed look is not the end
      }
    }
    throw new Error(`waited too long (${last})`)
  }

  private wait(times: number): Promise<void> {
    return new Promise((r) => setTimeout(r, (this.o.pollMs ?? 3000) * times))
  }
}

class Stop extends Error {}
