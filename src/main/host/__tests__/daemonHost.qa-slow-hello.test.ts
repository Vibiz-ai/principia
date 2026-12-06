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
 * Fixed: start gives a daemon that is there but slow more tries with growing timeouts (startPatienceMs); one that still
 * does not answer, or refuses the app, while its pid lives is `pending`: its sessions (its sessions file) are kept as
 * they are and taken back when it answers (watchPending), reported lost only once it is gone. No second daemon is
 * started over it. wire.test.ts checks the app side (keep), reaper.qa-daemon-owned.test.ts the quit sweep.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DaemonServer, type DaemonPty } from '../../../daemon/server'
import { daemonSessionsPath, daemonSocketPath, type ProcInfo } from '../../../daemon/protocol'
import type { DaemonHoldings } from '../daemonHost'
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
  it('still hands its sessions back (they are not given up and resumed as copies)', async () => {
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

  function server(ud: string, peer: () => Promise<string | null>): DaemonServer {
    const srv = new DaemonServer({
      userData: ud,
      version: '1.0.0',
      build: 'b1',
      socketPath: daemonSocketPath(ud),
      sessionsFile: daemonSessionsPath(ud, process.pid),
      spawnPty: () => new FakePty(),
      spawnPipe: () => {
        throw new Error('no')
      },
      killGroup: () => false,
      exit: () => undefined,
      tickMs: 20,
      peer
    })
    servers.push(srv)
    return srv
  }

  async function withLiveSession(ud: string): Promise<void> {
    const h1 = new DaemonHost({ userData: ud, appVersion: '1.0.0', build: () => 'b1', launch: async () => undefined, useForNew: () => true, inApp, launchWaitMs: budget(1000) })
    await h1.start()
    const p = h1.spawnPty('/bin/zsh', [], { name: 'xterm', cols: 80, rows: 24, cwd: '/', env: {} }, { sessionId: 's_live', role: 'pty' })
    await (p as unknown as { whenSpawned: Promise<number> }).whenSpawned
    await h1.stop({ keep: true })
  }

  it('a daemon that refuses the app while it lives: its sessions wait (pending), no second daemon, taken back once it answers', async () => {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pqs-'))
    dirs.push(ud)
    let refuse = false
    const srv = server(ud, async () => (refuse ? 'its terminal is a session\'s (a false positive)' : null))
    await srv.listen()
    await withLiveSession(ud)
    // the daemon says which sessions it keeps
    const file = JSON.parse(fs.readFileSync(daemonSessionsPath(ud, process.pid), 'utf8')) as { pid: number; sessions: string[]; socket: string }
    expect(file).toMatchObject({ pid: process.pid, sessions: ['s_live'], socket: daemonSocketPath(ud) })

    refuse = true
    let launches = 0
    const h2 = new DaemonHost({ userData: ud, appVersion: '1.0.0', build: () => 'b1', launch: async () => void launches++, useForNew: () => true, inApp, launchWaitMs: budget(500), connectTimeoutMs: 200, daemonAlive: () => true, pendingDelaysMs: [30] })
    hosts.push(h2)
    expect(await h2.start()).toEqual([])
    expect([...h2.pendingSessions()]).toEqual(['s_live'])
    expect(h2.lastError).toMatch(/false positive/)
    // a spawn meanwhile runs in-app and starts no daemon over the one that is there
    const inAppPty = h2.spawnPty('/bin/zsh', [], { name: 'xterm', cols: 80, rows: 24, cwd: '/', env: {} }, { sessionId: 's_new', role: 'pty' })
    expect(inAppPty.pid).toBe(1)
    await new Promise((r) => setTimeout(r, 300))
    expect(launches).toBe(0)

    const taken = new Promise<{ h: DaemonHoldings; ids: string[] }>((resolve) => h2.watchPending(async (h, ids) => resolve({ h, ids })))
    await new Promise((r) => setTimeout(r, 100))
    refuse = false
    const got = await taken
    expect(got.ids).toEqual(['s_live'])
    expect(got.h.procs.filter((q: ProcInfo) => !q.exited).map((q) => q.sessionId)).toEqual(['s_live'])
    expect(h2.pendingSessions().size).toBe(0)
    // and it is the daemon new sessions go to now
    expect(h2.connected()).toBe(true)
  })

  it('a pending daemon that dies: its sessions are reported lost (interrupted, resumed), never before', async () => {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pqs-'))
    dirs.push(ud)
    const srv = server(ud, async () => 'refused')
    await srv.listen()
    // the sessions file of a daemon that refuses from the start (written by hand: the server above refuses everyone)
    fs.writeFileSync(daemonSessionsPath(ud, 4242), JSON.stringify({ pid: 4242, socket: daemonSocketPath(ud), userData: ud, sessions: ['s_a', 's_b'] }))
    let alive = true
    const h = new DaemonHost({ userData: ud, appVersion: '1.0.0', build: () => 'b1', launch: async () => undefined, useForNew: () => true, inApp, connectTimeoutMs: 200, daemonAlive: (pid) => pid === 4242 && alive, pendingDelaysMs: [30] })
    hosts.push(h)
    await h.start()
    expect([...h.pendingSessions()].sort()).toEqual(['s_a', 's_b'])
    const lost: string[][] = []
    h.onLost((ids) => lost.push(ids))
    h.watchPending(async () => undefined)
    await new Promise((r) => setTimeout(r, 200))
    expect(lost).toEqual([])
    alive = false
    for (let i = 0; i < 50 && !lost.length; i++) await new Promise((r) => setTimeout(r, 20))
    expect(lost).toEqual([['s_a', 's_b']])
    expect(h.pendingSessions().size).toBe(0)
  })

  it('a sessions file of a daemon that is gone is removed, one of another data folder is ignored', () => {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pqs-'))
    dirs.push(ud)
    fs.mkdirSync(path.join(ud, 'run'), { recursive: true })
    fs.writeFileSync(daemonSessionsPath(ud, 5001), JSON.stringify({ pid: 5001, socket: '/x.sock', userData: ud, sessions: ['s_1'] }))
    fs.writeFileSync(daemonSessionsPath(ud, 5002), JSON.stringify({ pid: 5002, socket: '/x.sock', userData: '/somewhere/else', sessions: ['s_2'] }))
    // a file whose name and content disagree on the pid
    fs.writeFileSync(daemonSessionsPath(ud, 5003), JSON.stringify({ pid: 9, socket: '/x.sock', userData: ud, sessions: ['s_3'] }))
    const h = new DaemonHost({ userData: ud, appVersion: '1.0.0', build: () => null, launch: async () => undefined, useForNew: () => false, inApp, daemonAlive: (pid) => pid !== 5001 })
    expect(h.scanPending()).toEqual([])
    expect(fs.existsSync(daemonSessionsPath(ud, 5001))).toBe(false)
    expect(fs.existsSync(daemonSessionsPath(ud, 5002))).toBe(true)
  })

  it('the daemon removes its sessions file when it exits', async () => {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'pqs-'))
    dirs.push(ud)
    const srv = server(ud, async () => null)
    await srv.listen()
    expect(fs.existsSync(daemonSessionsPath(ud, process.pid))).toBe(true)
    await srv.close({ kill: true })
    expect(fs.existsSync(daemonSessionsPath(ud, process.pid))).toBe(false)
  })
})
