/**
 * QA (feat/session-daemon): a session whose process ended while Principia was away is ended with finishAway, which
 * reaps `rootPid: last.pid` (reattach.ts). That pid is the one the process had when it exited, possibly hours ago
 * (the daemon keeps an exit up to 24 h). macOS reuses pids quickly (on the founder's Mac the pid space wrapped in
 * under 2.5 h of uptime), so by the time the app comes back that pid can belong to anything: the founder's editor, a
 * browser, or another session's process. The reaper takes a root pid unconditionally (no tag, no command check): it
 * SIGTERMs it, its process group and every descendant, then SIGKILLs what survives.
 * Expected: an old exit reaps only the session's tagged leftovers, never whatever holds that pid now.
 * Fixed: reattach hands finishAway the old pid as `exitedPid` (and its exit time), which the reaper takes as
 * `exitedRoots` (never the pid itself; only what is left of its group while no process holds that pid and a member kept
 * the group since before the exit, each signalled by pid; see reattach.qa-leaderless-group.test.ts).
 */
import { describe, expect, it } from 'vitest'
import { Reaper, type ProcRow, type ProcessTable } from '../../engine/reaper'
import { reattachSessions, type HeldSession, type ReattachDeps } from '../reattach'
import type { ProcInfo } from '../../../daemon/protocol'
import type { DaemonClient } from '../daemonClient'
import type { Session } from '../../../shared/types'

const UD = '/tmp/qa-ud'
const row = (pid: number, ppid: number, pgid: number, command: string, env: string | null = null, etimeMs = 60_000): ProcRow => ({ pid, ppid, pgid, etimeMs, command, env }) as ProcRow

function table(rows: ProcRow[]): ProcessTable & { signals: [number, string][] } {
  const signals: [number, string][] = []
  let live = rows
  return {
    signals,
    snapshot: async () => live,
    snapshotSync: () => live,
    signal: (pid, sig) => {
      signals.push([pid, sig])
      if (sig === 'SIGTERM') live = live.filter((r) => r.pid !== pid)
      return true
    },
    cwds: async () => new Map()
  }
}

function deps(reaper: Reaper, proc: ProcInfo, onReap: (p: Promise<number>) => void): ReattachDeps {
  return {
    attach: async () => ({ remote: {} as never, snap: { info: { exited: proc.exited }, out: { start: 0, data: 'bye\n' }, err: { start: 0, data: '' }, in: { start: 0, data: '' } } }),
    discard: async () => undefined,
    unhold: () => undefined,
    getSession: (id) => ({ id, status: 'running' }) as Session,
    sessions: {
      reattach: (s) => s,
      // what SessionManager.finishAway does with exitedPid (sessionsDaemon.test.ts checks the real one hands it over so)
      finishAway: (s, _exit, o) => (onReap(reaper.reap(s.id, o.exitedPid ? { exitedRoots: [{ pid: o.exitedPid, at: o.exitedAt ? Date.parse(o.exitedAt) : null }] } : {})), s)
    },
    chats: null,
    reopenChannel: () => null,
    grantOf: () => null,
    interrupted: () => undefined
  }
}

const exitedAt = new Date(Date.now() - 8 * 3600_000).toISOString()
const proc: ProcInfo = { procId: 'p_1', sessionId: 's_1', kind: 'pty', pid: 905, startedAt: exitedAt, meta: { role: 'pty' }, exited: { code: 0, signal: null, at: exitedAt }, out: { start: 0, end: 4 }, err: { start: 0, end: 0 }, in: { start: 0, end: 0 }, mark: 0 }

describe('QA: a process that ended while the app was away', () => {
  it('never reaps whatever process reuses its old pid now', async () => {
    // the session's shell exited 8 h ago as pid 905; pid 905 is now the founder's editor (untagged), with a child
    const t = table([row(1, 0, 1, '/sbin/launchd'), row(500, 1, 500, '/Applications/Principia.app/Contents/MacOS/Principia'), row(905, 1, 905, '/Applications/TextEdit.app/Contents/MacOS/TextEdit'), row(906, 905, 905, '/usr/libexec/helper')])
    const reaper = new Reaper({ userData: UD, table: t, selfPid: 500, sampleMs: 0, graceMs: 10 })
    const held: HeldSession[] = [{ sessionId: 's_1', client: {} as DaemonClient, hold: null, procs: [proc] }]
    let reaping: Promise<number> | null = null
    const r = await reattachSessions(held, deps(reaper, proc, (p) => (reaping = p)))
    expect(r.finished).toEqual(['s_1'])
    expect(await reaping).toBe(0)
    // TextEdit (905), its group and its child must not be signalled
    expect(t.signals).toEqual([])
  })

  it("still reaps what is left of the old process's group and its tagged leftovers, by pid only", async () => {
    // 905 is gone and nobody holds that pid: 910 (an untagged member of group 905 since before 905 exited 8 h ago, the
    // tag dropped) and its child 911, and 920 (tagged, in a group of its own) are the session's leftovers; 930 is
    // someone else's
    const t = table([
      row(1, 0, 1, '/sbin/launchd'),
      row(500, 1, 500, '/Applications/Principia.app/Contents/MacOS/Principia'),
      row(910, 1, 905, 'sleep 1000', null, 9 * 3600_000),
      row(911, 910, 911, 'sleep 999'),
      row(920, 1, 920, 'node server.js', ` HIVE_SPAWN_ID=s_1 HIVE_USER_DATA=${UD} `),
      row(930, 1, 930, '/Applications/TextEdit.app/Contents/MacOS/TextEdit')
    ])
    const reaper = new Reaper({ userData: UD, table: t, selfPid: 500, sampleMs: 0, graceMs: 10 })
    const held: HeldSession[] = [{ sessionId: 's_1', client: {} as DaemonClient, hold: null, procs: [proc] }]
    let reaping: Promise<number> | null = null
    await reattachSessions(held, deps(reaper, proc, (p) => (reaping = p)))
    expect(await reaping).toBe(3)
    const hit = new Set(t.signals.map(([p]) => p))
    expect([...hit].sort()).toEqual([-920, 910, 911, 920].sort())
    // never the old pid or its group by number (it could be handed out the moment the last member exits)
    expect(hit.has(905)).toBe(false)
    expect(hit.has(-905)).toBe(false)
    expect(hit.has(930)).toBe(false)
  })

  it('a pid that is the group of the app itself or launchd is never taken', async () => {
    const t = table([row(1, 0, 1, '/sbin/launchd'), row(500, 1, 500, '/Applications/Principia.app/Contents/MacOS/Principia'), row(501, 500, 500, 'helper')])
    const reaper = new Reaper({ userData: UD, table: t, selfPid: 500, sampleMs: 0, graceMs: 10 })
    expect(await reaper.reap('s_9', { exitedRootPids: [500, 1, 0] })).toBe(0)
    expect(t.signals).toEqual([])
  })
})
