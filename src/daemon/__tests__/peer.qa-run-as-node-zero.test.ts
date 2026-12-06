/**
 * QA (feat/session-daemon): `ELECTRON_RUN_AS_NODE=0` still runs Principia's binary as a node script. Electron enables
 * run-as-node whenever the variable is set and not empty, but both "is it a script?" checks (src/daemon/peer.ts
 * RUN_AS_NODE, src/main/engine/reaper.ts RUNS_AS_NODE_RE) skip the value 0: `/ELECTRON_RUN_AS_NODE=(?!0|\s|$)/`.
 *
 * Reproduced live, dev build and the unsigned `pack:dir` app, each an isolated instance: from inside a shell session the
 * daemon holds, `env -i ELECTRON_RUN_AS_NODE=0 escape.sh <Principia binary> probe.js <userData>/run/daemon-v1.sock`
 * (escape.sh = a double fork + setsid, no terminal, empty env) was ACCEPTED by the session daemon. It listed every held
 * process with its spawn env (3 raw PRINCIPIA_TOKENs), attached to a pty's ring and wrote
 * `echo INJECTED-BY-ESCAPED-AGENT` into it, which the shell ran. `ELECTRON_RUN_AS_NODE=1` got "it is a script, not the
 * Principia app". In the dev build the same escape with `=0` running the principia CLI as its child and the founder
 * token got `business list` answered as the founder; with `=1` it got peer_refused.
 *
 * Fixed: both checks take any non-empty ELECTRON_RUN_AS_NODE as a script (reaper.ts RUNS_AS_NODE_RE, shared), and the
 * daemon's peer check refuses a detached process whose topmost ancestor launchd adopted and does not start itself.
 */
import { describe, expect, it } from 'vitest'
import { refuseReason } from '../peer'
import { Reaper, type ProcessTable, type ProcRow } from '../../main/engine/reaper'

const UD = '/tmp/ud qa'
const EXE = '/Applications/Principia.app/Contents/MacOS/Principia'
const row = (pid: number, ppid: number, env: string | null, command = 'x'): ProcRow => ({ pid, ppid, pgid: pid, etimeMs: 1000, command, env })
function table(rows: ProcRow[], exes: Record<number, string> = {}): ProcessTable {
  return {
    snapshot: async () => rows,
    snapshotSync: () => rows,
    signal: () => true,
    cwds: async () => new Map(),
    ttys: async (pids) => new Map(pids.map((p) => [p, '??'])),
    exePath: async (pid) => exes[pid] ?? null
  }
}

// 500 = the daemon; 600 = a pty shell it holds; 700 = the app (launchd's child);
// 900 = what an agent in session 600 left behind: double fork + setsid, empty env, Principia's binary in node mode
const rows = [
  row(1, 0, null),
  row(500, 1, ' ELECTRON_RUN_AS_NODE=1 PATH=/bin '),
  row(600, 500, ` HIVE_SPAWN_ID=s_1 HIVE_USER_DATA=${UD} `),
  row(700, 1, ' PATH=/bin '),
  row(900, 1, ` ${EXE} /tmp/probe.js ELECTRON_RUN_AS_NODE=0 `, `${EXE} /tmp/probe.js`),
  row(901, 1, ` ${EXE} /tmp/probe.js ELECTRON_RUN_AS_NODE=1 `, `${EXE} /tmp/probe.js`)
]
const exes = { 700: EXE, 900: EXE, 901: EXE }
const opts = { table: table(rows, exes), userData: UD, selfPid: 500, execPath: EXE, heldPids: () => [600] }

describe('QA: ELECTRON_RUN_AS_NODE=0 is a script too', () => {
  it('the daemon still takes the app and refuses =1 (guards)', async () => {
    expect(await refuseReason(700, opts)).toBeNull()
    expect(await refuseReason(901, opts)).toMatch(/script/)
  })

  it('the session daemon refuses Principia run as a script with ELECTRON_RUN_AS_NODE=0', async () => {
    expect(await refuseReason(900, opts)).not.toBeNull()
  })

  it('the founder token is refused from the principia CLI under a detached ELECTRON_RUN_AS_NODE=0 Principia', async () => {
    // 900 (detached, no tty, adopted by launchd, Principia's binary running /tmp/x.js with =0) > 902 = the principia CLI
    const t = table([...rows, row(902, 900, ' ELECTRON_RUN_AS_NODE=1 ', `${EXE} principia-cli.js business list`)], exes)
    const reaper = new Reaper({ userData: UD, table: t, selfPid: 700, selfSpawnId: null, sampleMs: 0 })
    reaper.register('s_1', 600)
    expect(await reaper.escapedOwner(902)).not.toBeNull()
  })

  it('with =1 the same founder-token case is refused (guard)', async () => {
    const t = table([...rows, row(903, 901, ' ELECTRON_RUN_AS_NODE=1 ', `${EXE} principia-cli.js business list`)], exes)
    const reaper = new Reaper({ userData: UD, table: t, selfPid: 700, selfSpawnId: null, sampleMs: 0 })
    reaper.register('s_1', 600)
    expect(await reaper.escapedOwner(903)).toMatch(/detached/)
  })

  it('any value is a script (=false, =no, ="", and an empty one: in `ps -E` it cannot be told from " ")', async () => {
    for (const v of ['false', 'no', '""', '00', '', ' ']) {
      const t = table([...rows, row(950, 1, ` ELECTRON_RUN_AS_NODE=${v} PATH=/bin `, EXE)], { 950: EXE })
      expect(await refuseReason(950, { ...opts, table: t })).toMatch(/script/)
    }
    const t = table([...rows, row(951, 1, ' PATH=/bin ', EXE)], { 951: EXE })
    expect(await refuseReason(951, { ...opts, table: t })).toBeNull()
  })
})

describe('QA: the daemon refuses Principia started from a process that forked away from a session', () => {
  const ttyTable = (extra: ProcRow[], ttys: Record<number, string>, exes: Record<number, string>): ProcessTable => ({
    ...table([...rows, ...extra], { ...exes, 700: EXE }),
    ttys: async (pids) => new Map(pids.map((p) => [p, ttys[p] ?? '??']))
  })

  it('an escaped shell (launchd adopted, no terminal) that runs Principia as the app is refused', async () => {
    // 960 = sh left behind by a double fork + setsid out of a session (env -i: no tag) > 961 = Principia, not node mode
    const t = ttyTable([row(960, 1, ' PATH=/bin ', '/bin/sh escape.sh'), row(961, 960, ' PATH=/bin ', EXE)], {}, { 960: '/bin/sh', 961: EXE })
    expect(await refuseReason(961, { ...opts, table: t })).toMatch(/detached/)
  })

  it('an escaped interpreter bundled as an app (Python.app) above it is refused too', async () => {
    const py = '/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python'
    const t = ttyTable([row(962, 1, ' PATH=/bin ', py), row(963, 962, ' PATH=/bin ', EXE)], {}, { 962: py, 963: EXE })
    expect(await refuseReason(963, { ...opts, table: t })).toMatch(/detached/)
  })

  it('the app launchd started, the app under an app (Claude, Finder), and a dev app run from a terminal still connect', async () => {
    const claude = '/Applications/Claude.app/Contents/MacOS/Claude'
    const dev = '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
    const t = ttyTable(
      [row(970, 1, ' PATH=/bin ', claude), row(971, 970, ' PATH=/bin ', 'zsh'), row(972, 971, ' PATH=/bin ', EXE), row(980, 1, ' PATH=/bin ', 'login'), row(981, 980, ' PATH=/bin ', 'node electron-vite'), row(982, 981, ' PATH=/bin ', dev)],
      { 980: 'ttys003', 981: 'ttys003' },
      { 970: claude, 972: EXE, 980: '/usr/bin/login', 982: dev }
    )
    expect(await refuseReason(700, { ...opts, table: t })).toBeNull()
    expect(await refuseReason(972, { ...opts, table: t })).toBeNull()
    expect(await refuseReason(982, { ...opts, table: t, execPath: dev })).toBeNull()
  })
})
