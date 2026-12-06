/**
 * QA (feat/session-daemon): a daemon that is alive but slow to answer when the app starts loses every session it holds.
 * DaemonHost.start gives the main socket 2 s (`connectTimeoutMs`) for its hello. When that runs out it treats the
 * daemon as absent: it returns no holdings, so wire.ts's `keep` is empty, boot recovery marks every session the daemon
 * still runs as interrupted and the wake queue starts a copy of each one in-app, while the originals run on in the
 * daemon (its pid is alive, its socket is there; it only answered late). Reproduced live on isolated instances:
 *   - r7: daemon SIGSTOPped for 16 s across an app start: "could not use the daemon … kind: timeout" after ~2 s, "marked
 *     interrupted sessions exited {count: 2}", "wake: resumed" both; the chat's CLI then ran twice on the same Claude
 *     conversation (the daemon's pid 32724 `--session-id 81a1…` still mid-turn and the app's pid 32948 `--resume 81a1…`),
 *     and the original shell kept running with no row (orphaned).
 *   - r4: the app refused by its own daemon (a peer-check false positive, below): the same recovery; the daemon's shell
 *     (28910) was killed and the chat CLI duplicated.
 * The dropped-connection path already does the right thing (the daemon's pid lives → wait and reconnect); the start path
 * does not look at the pid at all. Expected: while the daemon's pid lives its sessions are not given up (wait for it, or
 * keep them held and reattach when it answers), never resumed as copies.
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
  pid = 62000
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

describe('QA: a live daemon that answers the app late at start', () => {
  it.fails('still hands its sessions back (they are not given up and resumed as copies)', async () => {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pqs-'))
    dirs.push(ud)
    let slowMs = 0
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
      // the peer check (ps, ttys, exe path) before the hello: slow on a loaded Mac, or a daemon busy for a moment
      peer: async () => {
        await new Promise((r) => setTimeout(r, slowMs))
        return null
      }
    })
    servers.push(srv)
    await srv.listen()
    const h1 = new DaemonHost({ userData: ud, appVersion: '1.0.0', build: () => 'b1', launch: async () => undefined, useForNew: () => true, inApp, launchWaitMs: budget(1000) })
    hosts.push(h1)
    await h1.start()
    const p = h1.spawnPty('/bin/zsh', [], { name: 'xterm', cols: 80, rows: 24, cwd: '/', env: {} }, { sessionId: 's_live', role: 'pty' })
    await (p as unknown as { whenSpawned: Promise<number> }).whenSpawned
    await h1.stop({ keep: true })
    hosts.splice(hosts.indexOf(h1), 1)

    // the app comes back while the daemon (alive: it is this very process) takes longer than the hello timeout
    slowMs = 400
    const h2 = new DaemonHost({ userData: ud, appVersion: '1.0.0', build: () => 'b1', launch: async () => undefined, useForNew: () => true, inApp, launchWaitMs: budget(500), connectTimeoutMs: 100 })
    hosts.push(h2)
    const held = await h2.start()
    expect(held.flatMap((x) => x.procs.filter((q) => !q.exited).map((q) => q.sessionId))).toContain('s_live')
  })
})
