/**
 * QA (feat/session-daemon, after 2ec0839): `ELECTRON_RUN_AS_NODE=" "` (a space, or any value that starts with one) still
 * runs Principia's binary as a node script. Electron turns node mode on for any non-empty value; RUNS_AS_NODE_RE
 * (`/(^|\s)ELECTRON_RUN_AS_NODE=(?!\s|$)/`) reads a value that starts with whitespace as empty, so both script checks
 * (the daemon's peer check and the founder token's escapedOwner) take it for the app.
 *
 * Reproduced live on an isolated daemon (temp userData, dev build): a double fork + setsid probe run as
 * `ELECTRON_RUN_AS_NODE=' ' Electron probe.js <ud>/run/daemon-v1.sock` was ACCEPTED as an app client, `list` returned a
 * held shell's spawn env with its PRINCIPIA_TOKEN, and `write` ran `echo INJECTED-BY-ESCAPED-AGENT` in that shell.
 * The same probe with `=1` and `=0` got "it is a script, not the Principia app".
 * Expected: any value Electron takes as set (non-empty, whitespace included) is a script.
 */
import { describe, expect, it } from 'vitest'
import { refuseReason } from '../peer'
import { runsAsNode, type ProcessTable, type ProcRow } from '../../main/engine/reaper'

const UD = '/tmp/ud qa'
const EXE = '/Applications/Principia.app/Contents/MacOS/Principia'
const row = (pid: number, ppid: number, env: string | null, command = 'x'): ProcRow => ({ pid, ppid, pgid: pid, etimeMs: 1000, command, env })
const table = (rows: ProcRow[], exes: Record<number, string>): ProcessTable => ({
  snapshot: async () => rows,
  snapshotSync: () => rows,
  signal: () => true,
  cwds: async () => new Map(),
  ttys: async (pids) => new Map(pids.map((p) => [p, '??'])),
  exePath: async (pid) => exes[pid] ?? null
})

describe('QA: ELECTRON_RUN_AS_NODE with a value that starts with whitespace is a script too', () => {
  it.fails('runsAsNode takes " " and " 1" as node mode (Electron does)', () => {
    expect(runsAsNode(' ELECTRON_RUN_AS_NODE=  PATH=/bin ')).toBe(true)
    expect(runsAsNode(' ELECTRON_RUN_AS_NODE= 1 PATH=/bin ')).toBe(true)
  })

  it.fails('the session daemon refuses an escaped Principia run as a script with ELECTRON_RUN_AS_NODE=" "', async () => {
    // 900: double fork + setsid out of a session, launchd adopted it, Principia's binary in node mode with a space
    const rows = [row(1, 0, null), row(500, 1, ' ELECTRON_RUN_AS_NODE=1 '), row(900, 1, ` ${EXE} /tmp/probe.js ELECTRON_RUN_AS_NODE=  PATH=/bin `, `${EXE} /tmp/probe.js`)]
    expect(await refuseReason(900, { table: table(rows, { 900: EXE }), userData: UD, selfPid: 500, execPath: EXE, heldPids: () => [] })).not.toBeNull()
  })
})
