import { describe, expect, it } from 'vitest'
import { makeDaemonPeerCheck, refuseReason } from '../peer'
import type { ProcessTable, ProcRow } from '../../main/engine/reaper'

const UD = '/tmp/ud x'
const EXE = '/Applications/Principia.app/Contents/MacOS/Principia'

function table(rows: ProcRow[], ttys: Record<number, string> = {}, exes: Record<number, string> = {}): ProcessTable {
  return {
    snapshot: async () => rows,
    snapshotSync: () => rows,
    signal: () => true,
    cwds: async () => new Map(),
    ttys: async (pids) => new Map(pids.map((p) => [p, ttys[p] ?? '??'])),
    exePath: async (pid) => exes[pid] ?? null
  }
}
const row = (pid: number, ppid: number, env: string | null = ' PATH=/bin '): ProcRow => ({ pid, ppid, pgid: pid, etimeMs: 0, command: 'x', env })

// 500 = the daemon; 600 = a pty shell it holds; 700 = the app (launchd's child)
const base = [row(1, 0), row(500, 1), row(600, 500, ` HIVE_SPAWN_ID=s_1 HIVE_USER_DATA=${UD} `), row(700, 1)]
const opts = (t: ProcessTable) => ({ table: t, userData: UD, selfPid: 500, execPath: EXE, heldPids: () => [600] })

describe('daemon peer check', () => {
  it('the app may connect', async () => {
    expect(await refuseReason(700, opts(table(base, {}, { 700: EXE })))).toBeNull()
  })
  it('a process inside a held session may not (descendant of the daemon)', async () => {
    const rows = [...base, row(601, 600, ' PATH=/bin ')]
    expect(await refuseReason(601, opts(table(rows, {}, { 601: EXE })))).toMatch(/inside a session the daemon holds/)
  })
  it('a tagged process of this data folder may not, even forked away', async () => {
    const rows = [...base, row(800, 1, ` HIVE_SPAWN_ID=s_9 HIVE_USER_DATA=${UD} `)]
    expect(await refuseReason(800, opts(table(rows, {}, { 800: EXE })))).toMatch(/inside a Principia session/)
  })
  it('a process on a held terminal may not', async () => {
    const rows = [...base, row(801, 1, ' PATH=/bin ')]
    expect(await refuseReason(801, opts(table(rows, { 600: 'ttys009', 801: 'ttys009' }, { 801: EXE })))).toMatch(/terminal \(ttys009\)/)
  })
  it('Principia run as a script, or another program, may not', async () => {
    const rows = [...base, row(802, 1, ' ELECTRON_RUN_AS_NODE=1 '), row(803, 1)]
    expect(await refuseReason(802, opts(table(rows, {}, { 802: EXE })))).toMatch(/script/)
    expect(await refuseReason(803, opts(table(rows, {}, { 803: '/usr/local/bin/node' })))).toMatch(/not the Principia app/)
  })
  it('another user is refused before anything else; no addon = the socket mode is the guard', async () => {
    const t = table(base, {}, { 700: EXE })
    const sock = { _handle: { fd: 7 } } as never
    const other = makeDaemonPeerCheck({ ...opts(t), peerCred: { peer: () => ({ pid: 700, uid: 999 }) }, uid: 501 })
    expect(await other(sock)).toBe('another user')
    const same = makeDaemonPeerCheck({ ...opts(t), peerCred: { peer: () => ({ pid: 700, uid: 501 }) }, uid: 501 })
    expect(await same(sock)).toBeNull()
    const none = makeDaemonPeerCheck({ ...opts(t), peerCred: null, uid: 501 })
    expect(await none(sock)).toBeNull()
  })
})

import { nodePtyPath } from '../ptyPath'

describe('node-pty for the packaged daemon', () => {
  it('is loaded through app.asar so its spawn-helper path comes out right; elsewhere the normal module', () => {
    const unpacked = '/Applications/Principia.app/Contents/Resources/app.asar.unpacked/out/main'
    expect(nodePtyPath(unpacked)).toBe('/Applications/Principia.app/Contents/Resources/app.asar/node_modules/node-pty')
    // what node-pty does to that path: app.asar -> app.asar.unpacked, once
    expect(`${nodePtyPath(unpacked)}/build/Release/spawn-helper`.replace('app.asar', 'app.asar.unpacked')).toBe('/Applications/Principia.app/Contents/Resources/app.asar.unpacked/node_modules/node-pty/build/Release/spawn-helper')
    expect(nodePtyPath('/repo/out/main')).toBe('node-pty')
  })
})
