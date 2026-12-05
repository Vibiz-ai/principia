import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { peerCredPath, startSessionDaemon } from '../wire'
import { InAppHost, hostOf } from '../processHost'
import type { PtyLike } from '../../sessions'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pdw-'))
  dirs.push(d)
  return d
}
const log = { info: () => undefined, warn: () => undefined }

describe('session daemon wiring (CLI-FIRST.md §13.3)', () => {
  it('no daemon script (a build without it): sessions run in-app, nothing is kept, status says in-app', async () => {
    const ud = tmp()
    const inApp = new InAppHost(() => ({ pid: 7, onData: () => null, onExit: () => null, write: () => undefined, resize: () => undefined, kill: () => undefined }) as PtyLike)
    const sd = await startSessionDaemon({ userData: ud, mainDir: tmp(), version: '1.0.0', execPath: process.execPath, peerCred: null, settings: () => ({ sessionHost: 'daemon', keepAgentsRunning: true }), inApp, rowOf: () => null, log, capMs: 3000 })
    expect(sd.held).toEqual([])
    expect(sd.keep.size).toBe(0)
    expect(sd.keepOnQuit()).toBe(true)
    expect(hostOf(sd.host.spawnPty('/bin/sh', [], { name: 'x', cols: 80, rows: 24, cwd: '/', env: {} }, { sessionId: 's_1', role: 'pty' }))).toBe('in-app')
    expect(await sd.status()).toMatchObject({ host: 'in-app', daemon: null, newSessions: 'daemon', keepOnQuit: true })
    await sd.host.stop({ keep: false })
  })

  it('the peer addon is looked for in the bundle, then the repo build', () => {
    const res = tmp()
    expect(peerCredPath(tmp(), res, tmp())).toBeNull()
    fs.mkdirSync(path.join(res, 'native'))
    fs.writeFileSync(path.join(res, 'native', 'peercred.node'), '')
    expect(peerCredPath(tmp(), res, tmp())).toBe(path.join(res, 'native', 'peercred.node'))
  })
})
