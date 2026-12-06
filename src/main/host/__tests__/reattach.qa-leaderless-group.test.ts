/**
 * QA (feat/session-daemon, after 4f8ee2d): finishAway now hands the old pid as `exitedRootPids`, and the reaper takes
 * every member of the process group with that id while no process holds the pid (exitedGroupLeftovers). That premise
 * ("a pid is not reused while a group with that id exists") holds, but it does not mean the group is still the
 * session's: the pid can be reused hours later by a process that becomes a group leader and exits, leaving its group
 * behind. That is the classic double fork, and every Chromium/Electron app does it at launch for its
 * chrome_crashpad_handler (on the founder's Mac right now: Chrome, Principia, Orca, Granola, Grok Bot each have a
 * crashpad handler in a leaderless group, pgid = handler pid - 1). Such a process started long after the session's
 * process exited, so it can never be the session's leftover.
 * Expected: a member of the old group that started after the exit is left alone (ProcRow.etimeMs tells its age).
 */
import { describe, expect, it } from 'vitest'
import { Reaper, type ProcRow, type ProcessTable } from '../../engine/reaper'

const UD = '/tmp/qa-ud'
const row = (pid: number, ppid: number, pgid: number, command: string, etimeMs: number): ProcRow => ({ pid, ppid, pgid, etimeMs, command, env: null }) as ProcRow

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

describe('QA: an exited session pid whose number was reused by a group leader that has since exited', () => {
  it.fails("never reaps a process that joined that group number after the session's process exited", async () => {
    // the session's shell exited 8 h ago as pid 905. 1 h ago Chrome launched: its intermediate got pid 905, made
    // group 905, forked chrome_crashpad_handler (906) and exited. Nobody holds 905; group 905 = the crashpad handler.
    const t = table([
      row(1, 0, 1, '/sbin/launchd', 9 * 3600_000),
      row(500, 1, 500, '/Applications/Principia.app/Contents/MacOS/Principia', 10_000),
      row(906, 1, 905, '/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/chrome_crashpad_handler', 3600_000)
    ])
    const reaper = new Reaper({ userData: UD, table: t, selfPid: 500, sampleMs: 0, graceMs: 10 })
    expect(await reaper.reap('s_1', { exitedRootPids: [905] })).toBe(0)
    expect(t.signals).toEqual([])
  })
})
