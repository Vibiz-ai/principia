/**
 * QA (feat/session-daemon): a session whose process ended while Principia was away is ended with finishAway, which
 * reaps `rootPid: last.pid` (reattach.ts). That pid is the one the process had when it exited, possibly hours ago
 * (the daemon keeps an exit up to 24 h). macOS reuses pids quickly (on the founder's Mac the pid space wrapped in
 * under 2.5 h of uptime), so by the time the app comes back that pid can belong to anything: the founder's editor, a
 * browser, or another session's process. The reaper takes a root pid unconditionally (no tag, no command check): it
 * SIGTERMs it, its process group and every descendant, then SIGKILLs what survives.
 * Expected: an old exit reaps only the session's tagged leftovers, never whatever holds that pid now.
 */
import { describe, expect, it } from 'vitest'
import { Reaper, type ProcRow, type ProcessTable } from '../../engine/reaper'
import { reattachSessions, type HeldSession, type ReattachDeps } from '../reattach'
import type { ProcInfo } from '../../../daemon/protocol'
import type { DaemonClient } from '../daemonClient'
import type { Session } from '../../../shared/types'

const UD = '/tmp/qa-ud'
const row = (pid: number, ppid: number, pgid: number, command: string, env: string | null = null): ProcRow => ({ pid, ppid, pgid, etimeMs: 60_000, command, env }) as ProcRow

function table(rows: ProcRow[]): ProcessTable & { signals: [number, string][] } {
  const signals: [number, string][] = []
  return {
    signals,
    snapshot: async () => rows,
    snapshotSync: () => rows,
    signal: (pid, sig) => (signals.push([pid, sig]), true),
    cwds: async () => new Map()
  }
}

describe('QA: a process that ended while the app was away', () => {
  it.fails('never reaps whatever process reuses its old pid now', async () => {
    // the session's shell exited 8 h ago as pid 905; pid 905 is now the founder's editor (untagged), with a child
    const t = table([row(1, 0, 1, '/sbin/launchd'), row(500, 1, 500, '/Applications/Principia.app/Contents/MacOS/Principia'), row(905, 1, 905, '/Applications/TextEdit.app/Contents/MacOS/TextEdit'), row(906, 905, 905, '/usr/libexec/helper')])
    const reaper = new Reaper({ userData: UD, table: t, selfPid: 500, sampleMs: 0, graceMs: 10 })
    const exitedAt = new Date(Date.now() - 8 * 3600_000).toISOString()
    const proc: ProcInfo = { procId: 'p_1', sessionId: 's_1', kind: 'pty', pid: 905, startedAt: exitedAt, meta: { role: 'pty' }, exited: { code: 0, signal: null, at: exitedAt }, out: { start: 0, end: 4 }, err: { start: 0, end: 0 }, in: { start: 0, end: 0 }, mark: 0 }
    const held: HeldSession[] = [{ sessionId: 's_1', client: {} as DaemonClient, hold: null, procs: [proc] }]
    let reaping: Promise<number> | null = null
    const d: ReattachDeps = {
      attach: async () => ({ remote: {} as never, snap: { info: { exited: proc.exited }, out: { start: 0, data: 'bye\n' }, err: { start: 0, data: '' }, in: { start: 0, data: '' } } }),
      discard: async () => undefined,
      unhold: () => undefined,
      getSession: (id) => ({ id, status: 'running' }) as Session,
      sessions: {
        reattach: (s) => s,
        // what SessionManager.finishAway does with rootPid
        finishAway: (s, _exit, o) => ((reaping = reaper.reap(s.id, { rootPids: o.rootPid ? [o.rootPid] : [] })), s)
      },
      chats: null,
      reopenChannel: () => null,
      grantOf: () => null,
      interrupted: () => undefined
    }
    const r = await reattachSessions(held, d)
    expect(r.finished).toEqual(['s_1'])
    await reaping
    // TextEdit (905), its group and its child must not be signalled
    expect(t.signals).toEqual([])
  })
})
