/**
 * The v1 -> v2 move as it runs for real: hive.db and v1 on the Mac, principiad elsewhere. The importer (Mac side)
 * reads hive.db read-only, creates + enables the routine on principiad over HTTP with a device token, then disables
 * the schedule through v1's CLI (played here by a runner that flips it the way v1 does). A v1 failure leaves the v2
 * routine disabled, so a routine never fires in two places.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { disableV1Schedule, moveRoutine, readV1ScheduleState, remotePorts } from '@principia/importer'
import { makeFixture, type Fixture } from '@principia/importer/test-fixture'
import { createPrincipiad, loadConfig, type Principiad } from '@principia/server'
import { FakeDaemon } from '@principia/server/testing'

let srv: Principiad | null = null
let fx: Fixture | null = null
let dir = ''
afterEach(async () => {
  await srv?.close()
  fx?.cleanup()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

const raw = (k: ReturnType<typeof generateKeyPairSync>['publicKey']) => {
  const der = k.export({ format: 'der', type: 'spki' }) as Buffer
  return der.subarray(der.length - 32).toString('base64url')
}

async function setup() {
  fx = makeFixture()
  dir = mkdtempSync(join(tmpdir(), 'pimp-'))
  const config = loadConfig({}, { dataDir: dir, runDir: dir, port: 0, socketPath: join(dir, 'p.sock'), webDir: null })
  srv = await createPrincipiad({ config, daemon: new FakeDaemon(), logLevel: 'warn' })
  const { port } = await srv.listen()
  const owner = { kind: 'owner' as const, deviceId: null }
  const h = async (cmd: string, args: unknown, caller: any = owner) => ((await srv!.dispatcher.handle({ cmd, args, idempotencyKey: `k-${Math.random()}`, wait: 0 }, caller)).body as any).result
  const project = await h('project.add', { name: 'Shop', path: dir })
  const start = await h('device.pair.start', { name: 'mac' })
  const done = await h(
    'device.pair.complete',
    { pairingId: start.pairingId, secret: start.qr.secret, name: 'mac', platform: 'cli', signPublicKey: raw(generateKeyPairSync('ed25519').publicKey), boxPublicKey: raw(generateKeyPairSync('x25519').publicKey) },
    { kind: 'public' },
  )
  return { url: `http://127.0.0.1:${port}`, token: done.token as string, projectId: project.id as string }
}

const now = () => new Date('2026-03-01T12:00:00.000Z')

describe('principia-import move: Mac-side move against a remote principiad', () => {
  it('creates + enables on principiad over HTTP, then disables in v1; a repeat is harmless', async () => {
    const { url, token, projectId } = await setup()
    const argv: string[][] = []
    const ports = {
      ...remotePorts({ url, token }),
      now,
      disableInV1: (id: string) =>
        disableV1Schedule(
          id,
          async (a) => {
            argv.push([...a])
            fx!.v1Write('UPDATE schedules SET enabled = 0 WHERE id = ?', a[a.indexOf('--id') + 1]!)
            return { code: 0, stdout: '{}', stderr: '' }
          },
          { bin: '/v1/principia' },
        ),
    }
    const res = await moveRoutine({ hiveDbPath: fx!.path, v1ScheduleId: 'sc_prompt', projectId }, ports)
    expect(res.routine).toMatchObject({ enabled: true, importedFrom: { v1ScheduleId: 'sc_prompt' }, lastRunAt: '2026-02-27T08:00:00.000Z' })
    expect(srv!.services.routines.get(res.routine.id).enabled).toBe(true)
    expect(readV1ScheduleState(fx!.path, 'sc_prompt')!.enabled).toBe(false)
    expect(argv).toHaveLength(1)
    const again = await moveRoutine({ hiveDbPath: fx!.path, v1ScheduleId: 'sc_prompt', projectId }, ports)
    expect(again.routine.id).toBe(res.routine.id)
  })

  it('when v1 cannot be disabled, the routine on principiad is disabled again', async () => {
    const { url, token, projectId } = await setup()
    const ports = { ...remotePorts({ url, token }), now, disableInV1: async () => Promise.reject(new Error('v1 is not running')) }
    await expect(moveRoutine({ hiveDbPath: fx!.path, v1ScheduleId: 'sc_prompt', projectId }, ports)).rejects.toMatchObject({ code: 'v1_disable_failed' })
    const routines = srv!.services.routines.list({})
    expect(routines.every((r: any) => !r.enabled)).toBe(true)
    expect(readV1ScheduleState(fx!.path, 'sc_prompt')!.enabled).toBe(true)
  })
})
