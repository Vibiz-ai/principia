/**
 * Moving a routine from the Mac (where hive.db and v1 run) to a principiad elsewhere (the VM): the v2 side of the
 * move goes over principiad's API (routine.list / routine.create / routine.enable / routine.disable) with a device
 * token, the v1 side runs v1's own CLI here. Used by `principia-import move`.
 */
import { API_PATHS, CmdResponse, HEADERS, PROTOCOL_VERSION, type Routine } from '@principia/protocol'
import { randomUUID } from 'node:crypto'
import type { MovePorts } from './move.ts'

export type ApiFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; text(): Promise<string> }>

export class RemoteError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'RemoteError'
    this.code = code
  }
}

export function remotePorts(o: { url: string; token: string; fetch?: ApiFetch }): Omit<MovePorts, 'disableInV1' | 'now'> {
  const doFetch = o.fetch ?? (globalThis.fetch as unknown as ApiFetch)
  const call = async <T>(cmd: string, args: unknown, mutates: boolean): Promise<T> => {
    const res = await doFetch(new URL(API_PATHS.cmd, o.url).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', [HEADERS.protocol]: PROTOCOL_VERSION, [HEADERS.authorization]: `Bearer ${o.token}` },
      body: JSON.stringify({ cmd, args, ...(mutates ? { idempotencyKey: `import-${randomUUID()}` } : {}) }),
    })
    const parsed = CmdResponse.safeParse(JSON.parse(await res.text()))
    if (!parsed.success) throw new RemoteError('bad_response', `principiad answered ${cmd} with something unexpected (HTTP ${res.status})`)
    const body = parsed.data
    if (body.status === 'error') throw new RemoteError(body.error.code, `${cmd}: ${body.error.message}`)
    if (body.status === 'pending_approval') throw new RemoteError('pending_approval', `${cmd} waits for an approval`)
    return body.result as T
  }
  return {
    async findImported(v1ScheduleId) {
      const { items } = await call<{ items: Routine[] }>('routine.list', {}, false)
      return items.find((r) => r.importedFrom?.v1ScheduleId === v1ScheduleId) ?? null
    },
    createRoutine: (input) => call<Routine>('routine.create', input, true),
    setRoutineEnabled: (routineId, enabled) => call<Routine>(enabled ? 'routine.enable' : 'routine.disable', { routineId }, true),
  }
}
