/**
 * QA (feat/session-daemon): "the reaper must skip processes the daemon owns" (CLI-FIRST.md §13.3). The quit sweep
 * (reapAllSync) only skips the owners the app took back (`keep`). A process the session daemon still runs but the app
 * did not take back is SIGKILLed with its group at quit, because it is tagged with this data folder.
 * Reproduced live (r8, isolated instance): the app could not use its daemon at start (refused; the same happens after a
 * 2 s hello timeout, see daemonHost.qa-slow-hello.test.ts), so `keep` was empty; at the next quit "reaped tagged
 * processes on quit {count: 1}" killed the daemon's chat CLI (pid 35020, ppid = the daemon 34941, mid-reply). The shell
 * the daemon held survived only because /bin/zsh's env cannot be read by `ps -E` (a platform binary).
 * Expected: a descendant of this data folder's session daemon is never reaped by the app's quit sweep.
 * Fixed: daemonOwned (reaper.ts) finds this data folder's daemon by its command line and keeps its whole tree out of
 * the quit sweep and the leftovers list.
 */
import { describe, expect, it } from 'vitest'
import { daemonOwned, isSessionDaemonOf, Reaper, type ProcRow, type ProcessTable } from '../reaper'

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
  it('never kills a tagged process whose parent is this data folder’s session daemon', async () => {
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

  const DAEMON = `/Applications/Principia.app/Contents/MacOS/Principia /Applications/Principia.app/Contents/Resources/app.asar.unpacked/out/main/session-daemon.js --user-data ${UD} --version 0.4.12`
  const rows = (): ProcRow[] => [
    row(1, 0, 1, '/sbin/launchd'),
    row(500, 1, 500, '/Applications/Principia.app/Contents/MacOS/Principia'),
    row(700, 500, 700, DAEMON, ' ELECTRON_RUN_AS_NODE=1'),
    // the daemon's chat CLI and its MCP child; a dev server of that chat that left for launchd but kept the group
    row(710, 700, 710, 'node /usr/local/bin/claude -p', ` HIVE_SPAWN_ID=s_chat HIVE_USER_DATA=${UD} `),
    row(711, 710, 710, 'node mcp.js', ` HIVE_SPAWN_ID=s_chat HIVE_USER_DATA=${UD} `),
    row(712, 1, 710, 'node dev-server.js', ` HIVE_SPAWN_ID=s_chat HIVE_USER_DATA=${UD} `),
    // an in-app session's leftover (no daemon above it): still reaped
    row(800, 1, 800, 'node vite', ` HIVE_SPAWN_ID=s_old HIVE_USER_DATA=${UD} `),
    // another data folder's daemon and what it runs: not this app's (untagged for this folder, never touched either way)
    row(900, 1, 900, `${DAEMON.replace(UD, '/tmp/other-ud')}`, ' ELECTRON_RUN_AS_NODE=1'),
    row(910, 900, 910, 'zsh', ` HIVE_SPAWN_ID=s_x HIVE_USER_DATA=${UD} `)
  ]

  it('skips the whole daemon tree, still reaps what no daemon of this folder runs', () => {
    const t = table(rows())
    const reaper = new Reaper({ userData: UD, table: t, selfPid: 500, sampleMs: 0, graceMs: 10 })
    reaper.reapAllSync(new Set())
    const hit = new Set(t.signals.map(([p]) => p))
    for (const p of [700, 710, -710, 711, 712]) expect(hit.has(p)).toBe(false)
    expect(hit.has(800)).toBe(true)
    // tagged with this folder but run by another folder's daemon (a forged tag there): the sweep takes it as before
    expect(hit.has(910)).toBe(true)
  })

  it('what the daemon runs is never listed as a leftover', async () => {
    const reaper = new Reaper({ userData: UD, table: table(rows()), selfPid: 500, sampleMs: 0, graceMs: 10 })
    const left = await reaper.leftovers(new Set())
    expect(left.map((l) => l.pid).sort()).toEqual([800, 910])
  })

  it('recognises the daemon only by session-daemon.js with this exact data folder', () => {
    const r = (command: string): ProcRow => row(1234, 1, 1234, command)
    expect(isSessionDaemonOf(r(DAEMON), UD)).toBe(true)
    expect(isSessionDaemonOf(r(`node /x/out/main/session-daemon.js --user-data ${UD}`), UD)).toBe(true)
    expect(isSessionDaemonOf(r(`node /x/out/main/session-daemon.js --user-data ${UD}-2 --version 1`), UD)).toBe(false)
    expect(isSessionDaemonOf(r(`node /x/out/main/not-session-daemon.jsx --user-data ${UD}`), UD)).toBe(false)
    expect(isSessionDaemonOf(r(`vim session-daemon.js`), UD)).toBe(false)
    // never the app itself, even if its command line looked like one
    expect(daemonOwned([row(500, 1, 500, `node /x/session-daemon.js --user-data ${UD}`)], UD, 500).size).toBe(0)
  })
})
