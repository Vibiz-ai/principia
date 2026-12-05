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
 * Each `it.fails` passes while the bug is there and turns red once it is fixed (then drop `.fails`).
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

  it.fails('the session daemon refuses Principia run as a script with ELECTRON_RUN_AS_NODE=0', async () => {
    expect(await refuseReason(900, opts)).not.toBeNull()
  })

  it.fails('the founder token is refused from the principia CLI under a detached ELECTRON_RUN_AS_NODE=0 Principia', async () => {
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
})
