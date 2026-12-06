/**
 * QA (feat/session-daemon): an app must only ever take back sessions from the daemon of ITS OWN data folder.
 * Reproduced live: a second instance (HIVE_USER_DATA=/tmp/x/ud) whose `run/` is a symlink to another instance's
 * `<userData>/run` connected to that daemon, retired it and discarded (killed) both of its sessions
 * ("reattach: … discarded: 2"). The daemon's hello carries its `userData`, but DaemonHost never compares it with its own.
 * Here: the socket path of data folder A is handed to a host of data folder B (what the symlink does).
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
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pqa-'))
  dirs.push(d)
  return d
}
const inApp = new InAppHost(() => ({ pid: 1, onData: () => null, onExit: () => null, write: () => undefined, resize: () => undefined, kill: () => undefined }) as PtyLike)

describe('QA: a daemon of another data folder', () => {
  it('is not taken back, retired or discarded by an app of a different data folder (symlinked run dir)', async () => {
    const a = tmp()
    const b = tmp()
    const sockA = daemonSocketPath(a)
    const srv = new DaemonServer({ userData: a, version: '1.0.0', build: 'b1', socketPath: sockA, spawnPty: () => new FakePty(), spawnPipe: () => { throw new Error('no') }, killGroup: () => false, exit: () => undefined, tickMs: 20 })
    servers.push(srv)
    await srv.listen()
    // instance A's session
    const ha = new DaemonHost({ userData: a, appVersion: '1.0.0', build: () => 'b1', launch: async () => undefined, useForNew: () => true, inApp, launchWaitMs: budget(1000) })
    hosts.push(ha)
    await ha.start()
    const p = ha.spawnPty('/bin/zsh', [], { name: 'xterm', cols: 80, rows: 24, cwd: '/', env: {} }, { sessionId: 's_of_a', role: 'pty' })
    await (p as unknown as { whenSpawned: Promise<number> }).whenSpawned
    await ha.stop({ keep: true })

    // instance B, data folder b, but its socket path reaches A's daemon (b/run -> a/run)
    const hb = new DaemonHost({ userData: b, socketPath: sockA, appVersion: '1.0.0', build: () => 'b1', launch: async () => undefined, useForNew: () => false, inApp, launchWaitMs: budget(1000) })
    hosts.push(hb)
    const held = await hb.start()
    // B must not see (and so never discard or retire) A's sessions
    expect(held.flatMap((h) => h.procs.map((x) => x.sessionId))).toEqual([])
    expect(hb.connected()).toBe(false)
    expect(hb.lastError).toMatch(/another data folder/)
    // A's daemon and its session are untouched
    expect(srv.status()).toMatchObject({ retiring: false, procs: [{ sessionId: 's_of_a', live: true }] })
  })

  it('another build of a different data folder is never retired, and nothing is launched over it', async () => {
    const a = tmp()
    const b = tmp()
    const sockA = daemonSocketPath(a)
    const srv = new DaemonServer({ userData: a, version: '1.0.0', build: 'old', socketPath: sockA, spawnPty: () => new FakePty(), spawnPipe: () => { throw new Error('no') }, killGroup: () => false, exit: () => undefined, tickMs: 20 })
    servers.push(srv)
    await srv.listen()
    const ha = new DaemonHost({ userData: a, appVersion: '1.0.0', build: () => 'old', launch: async () => undefined, useForNew: () => true, inApp, launchWaitMs: budget(1000) })
    hosts.push(ha)
    await ha.start()
    const p = ha.spawnPty('/bin/zsh', [], { name: 'xterm', cols: 80, rows: 24, cwd: '/', env: {} }, { sessionId: 's_of_a', role: 'pty' })
    await (p as unknown as { whenSpawned: Promise<number> }).whenSpawned
    await ha.stop({ keep: true })

    let launched = 0
    // B is a newer build and new sessions go to the daemon: it would retire an own-folder daemon and launch a fresh one
    const hb = new DaemonHost({ userData: b, socketPath: sockA, appVersion: '1.0.1', build: () => 'new', launch: async () => void launched++, useForNew: () => true, inApp, launchWaitMs: budget(1000) })
    hosts.push(hb)
    expect(await hb.start()).toEqual([])
    expect(launched).toBe(0)
    expect(srv.status()).toMatchObject({ retiring: false, procs: [{ sessionId: 's_of_a', live: true }] })
    // its spawns run in-app
    expect((hb.spawnPty('/bin/zsh', [], { name: 'xterm', cols: 80, rows: 24, cwd: '/', env: {} }, { sessionId: 's_b', role: 'pty' }) as { hosted?: string }).hosted).not.toBe('daemon')
    expect(await hb.ensure()).toBeNull()
    expect(launched).toBe(0)
  })

  it('the same data folder reached through another spelling (a symlink to it) is still its own', async () => {
    const a = tmp()
    const link = path.join(tmp(), 'ud-link')
    fs.symlinkSync(a, link)
    const srv = new DaemonServer({ userData: a, version: '1.0.0', build: 'b1', socketPath: daemonSocketPath(a), spawnPty: () => new FakePty(), spawnPipe: () => { throw new Error('no') }, killGroup: () => false, exit: () => undefined, tickMs: 20 })
    servers.push(srv)
    await srv.listen()
    const h = new DaemonHost({ userData: link, socketPath: daemonSocketPath(a), appVersion: '1.0.0', build: () => 'b1', launch: async () => undefined, useForNew: () => true, inApp, launchWaitMs: budget(1000) })
    hosts.push(h)
    await h.start()
    expect(h.connected()).toBe(true)
  })
})
