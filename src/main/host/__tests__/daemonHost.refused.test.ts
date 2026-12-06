/**
 * A daemon that refuses this app (CI: the app is launched by a launchd-adopted script, which the peer check reads as
 * a session that forked away): the app runs sessions itself and does not keep knocking. Seen in the packaged smoke
 * test: ~30 refused connects in 6 s, then the unused daemon lingered.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DaemonServer, type DaemonPty } from '../../../daemon/server'
import { daemonSocketPath } from '../../../daemon/protocol'
import { DaemonHost } from '../daemonHost'
import { InAppHost } from '../processHost'
import type { PtyLike } from '../../sessions'
import { budget } from '../../../test/timing'

class FakePty implements DaemonPty {
  pid = 61000
  onData(): unknown {
    return null
  }
  onExit(): unknown {
    return null
  }
  write(): void {}
  resize(): void {}
  kill(): void {}
}

const dirs: string[] = []
const servers: DaemonServer[] = []
const hosts: DaemonHost[] = []
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop({ keep: true }).catch(() => undefined)
  for (const s of servers.splice(0)) await s.close({ kill: true }).catch(() => undefined)
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const inApp = new InAppHost(() => ({ pid: 1, onData: () => null, onExit: () => null, write: () => undefined, resize: () => undefined, kill: () => undefined }) as PtyLike)

describe('a daemon that refuses this app', () => {
  it('is asked once; later sessions go to the app without connecting again', async () => {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pref-'))
    dirs.push(ud)
    let peerCalls = 0
    const srv = new DaemonServer({
      userData: ud,
      version: '1.0.0',
      build: 'b1',
      socketPath: daemonSocketPath(ud),
      spawnPty: () => new FakePty(),
      spawnPipe: () => {
        throw new Error('no')
      },
      killGroup: () => false,
      exit: () => undefined,
      tickMs: 20,
      peer: async () => {
        peerCalls++
        return 'it runs detached, from a process launchd adopted'
      }
    })
    servers.push(srv)
    await srv.listen()
    let launches = 0
    const h = new DaemonHost({ userData: ud, appVersion: '1.0.0', build: () => 'b1', launch: async () => void launches++, useForNew: () => true, inApp, launchWaitMs: budget(1000) })
    hosts.push(h)
    await h.start()
    expect(h.connected()).toBe(false)
    const after = peerCalls
    expect(after).toBeGreaterThanOrEqual(1)
    for (let i = 0; i < 5; i++) expect(await h.ensure()).toBeNull()
    expect(peerCalls).toBe(after)
    expect(launches).toBe(0)
  })

  it('a daemon this app just started and that refuses it is stopped again (it holds nothing)', async () => {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pref-'))
    dirs.push(ud)
    const srv = new DaemonServer({
      userData: ud,
      version: '1.0.0',
      build: 'b1',
      socketPath: daemonSocketPath(ud),
      spawnPty: () => new FakePty(),
      spawnPipe: () => {
        throw new Error('no')
      },
      killGroup: () => false,
      exit: () => undefined,
      tickMs: 20,
      peer: async () => 'it runs detached, from a process launchd adopted'
    })
    servers.push(srv)
    const killed: [number, string][] = []
    const h = new DaemonHost({
      userData: ud,
      appVersion: '1.0.0',
      build: () => 'b1',
      launch: async () => {
        await srv.listen()
        return 4242
      },
      kill: (pid, sig) => void killed.push([pid, sig]),
      useForNew: () => true,
      inApp,
      launchWaitMs: budget(2000)
    })
    hosts.push(h)
    await h.start()
    expect(h.connected()).toBe(false)
    expect(killed).toEqual([[4242, 'SIGTERM']])
  })
})
