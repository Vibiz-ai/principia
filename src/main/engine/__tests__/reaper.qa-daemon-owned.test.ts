/**
 * QA (feat/session-daemon): "the reaper must skip processes the daemon owns" (CLI-FIRST.md §13.3). The quit sweep
 * (reapAllSync) only skips the owners the app took back (`keep`). A process the session daemon still runs but the app
 * did not take back is SIGKILLed with its group at quit, because it is tagged with this data folder.
 * Reproduced live (r8, isolated instance): the app could not use its daemon at start (refused; the same happens after a
 * 2 s hello timeout, see daemonHost.qa-slow-hello.test.ts), so `keep` was empty; at the next quit "reaped tagged
 * processes on quit {count: 1}" killed the daemon's chat CLI (pid 35020, ppid = the daemon 34941, mid-reply). The shell
 * the daemon held survived only because /bin/zsh's env cannot be read by `ps -E` (a platform binary).
 * Expected: a descendant of this data folder's session daemon is never reaped by the app's quit sweep.
 */
import { describe, expect, it } from 'vitest'
import { Reaper, type ProcRow, type ProcessTable } from '../reaper'

const UD = '/tmp/qa-ud'
const row = (pid: number, ppid: number, pgid: number, command: string, env: string | null = null): ProcRow => ({ pid, ppid, pgid, etimeMs: 60_000, command, env }) as ProcRow

function table(rows: ProcRow[]): ProcessTable & { signals: [number, string][] } {
  const signals: [number, string][] = []
  return {
    signals,
    snapshot: async () => rows,
    snapshotSync: () => rows,
    signal: (pid, sig) => {
      signals.push([pid, sig])
      return true
    },
    cwds: async () => new Map()
  }
}

describe('QA: the quit sweep and processes the session daemon runs', () => {
  it.fails('never kills a tagged process whose parent is this data folder’s session daemon', async () => {
    const t = table([
      row(1, 0, 1, '/sbin/launchd'),
      row(500, 1, 500, '/Applications/Principia.app/Contents/MacOS/Principia'),
      row(700, 1, 700, `/Applications/Principia.app/Contents/MacOS/Principia /Applications/Principia.app/Contents/Resources/app.asar.unpacked/out/main/session-daemon.js --user-data ${UD} --version 0.4.12`, ' ELECTRON_RUN_AS_NODE=1'),
      row(710, 700, 710, 'node /usr/local/bin/claude -p --input-format stream-json', ` HIVE_SPAWN_ID=s_chat HIVE_USER_DATA=${UD} `)
    ])
    const reaper = new Reaper({ userData: UD, table: t, selfPid: 500, sampleMs: 0, graceMs: 10 })
    reaper.reapAllSync(new Set())
    expect(t.signals).toEqual([])
  })
})
