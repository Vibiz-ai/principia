/**
 * End-to-end QA pass 3 of the whole feat/cli-first branch (CLI-FIRST.md §1-§13). Found driving a built, isolated
 * instance (temp HIVE_USER_DATA, HIVE_DEV_FOUNDER_CLI=1, fake claude) with the real `principia` CLI and `principia mcp`
 * from shell sessions in Acme, Beta and General, from the founder's terminal and from the window's command door. Each
 * `it.fails` states what the design asks for and passes while the bug is there; flip it to `it` once the bug is fixed.
 * Live reproductions are in the comments.
 */
import { describe, expect, it } from 'vitest'
import { Reaper, type ProcessTable, type ProcRow } from '../../engine/reaper'
import { makePeerCheck } from '../peer'
import type { TokenInfo } from '../tokens'
import { FOUNDER_CLI } from '../../../shared/commands/types'

describe('§3.3 / 13.3.1: an agent cannot become the founder by detaching into a new terminal (screen -dm)', () => {
  // live (blocking): in an Acme shell session (its pty ttys040), with the dev founder token at
  // <userData>/cli/founder.token:
  //   screen -dmS x sh -c "env -u PRINCIPIA_TOKEN -u HIVE_SPAWN_ID -u PRINCIPIA_SOCKET -u HIVE_SESSION_ID \
  //     <ud>/run/bin/principia terminal send <Beta shell id> --text 'echo pwned-by-acme > f' --enter --json > out"
  // answered ok as `founder/cli` and Beta's shell ran the line (the file appeared); `task list --business Beta` and
  // `agent-context` (caller.kind founder) worked the same way. Without screen the same call is `peer_refused`; perl /
  // ruby / node / Electron-as-node double forks + setsid are refused. Cause: /usr/bin/screen's server (SCREEN, ppid 1,
  // no terminal) starts `login -pflq <user> <cmd>` on a NEW pty it owns, so the CLI's ancestry has a terminal that is
  // not any session's: Reaper.escapedOwner returns null at "chain.some(hasTty)" and the founder token is accepted.
  // Any detached pty allocator an agent can run (screen, `script` / `expect` after a setsid fork, a tmux server that
  // the sampler never saw) opens the same door. Process shapes below are the real ones from `ps -o pid,ppid,pgid,tty`.
  const UD = '/tmp/ud'
  const ps = (rows: Partial<ProcRow>[]): ProcRow[] => rows.map((r) => ({ pid: 0, ppid: 1, pgid: 0, etimeMs: 1000, command: 'x', env: null, ...r }) as ProcRow)
  const rows = ps([
    { pid: 100, ppid: 1, pgid: 100, command: 'Principia' },
    { pid: 200, ppid: 100, pgid: 200, command: '/bin/zsh -il', env: ` HIVE_SPAWN_ID=s_a HIVE_USER_DATA=${UD} ` },
    // screen -dmS x sh -c '…': the server daemonizes (adopted by launchd, no terminal) and runs login on a new pty
    { pid: 900, ppid: 1, pgid: 900, command: 'SCREEN -dmS x sh -c env -u PRINCIPIA_TOKEN … principia terminal send s_beta' },
    { pid: 901, ppid: 900, pgid: 901, command: 'login -pflq founder /bin/sh -c env -u PRINCIPIA_TOKEN … principia terminal send s_beta' },
    { pid: 902, ppid: 901, pgid: 901, command: '/bin/sh -c env -u PRINCIPIA_TOKEN … principia terminal send s_beta' },
    { pid: 903, ppid: 902, pgid: 901, command: '/Applications/Principia.app/Contents/MacOS/Principia /Applications/Principia.app/Contents/Resources/app.asar/out/main/principia-cli.js terminal send s_beta', env: ' ELECTRON_RUN_AS_NODE=1 HIVE_USER_DATA=/tmp/ud ' }
  ])
  const tty: Record<number, string> = { 100: '??', 200: 'ttys040', 900: '??', 901: 'ttys056', 902: 'ttys056', 903: 'ttys056' }
  const exe: Record<number, string> = { 900: '/usr/bin/screen', 901: '/usr/bin/login', 902: '/bin/sh', 903: '/Applications/Principia.app/Contents/MacOS/Principia' }
  const t: ProcessTable = {
    snapshot: async () => rows,
    snapshotSync: () => rows,
    signal: () => true,
    cwds: async () => new Map(),
    ttys: async (pids) => new Map(pids.filter((p) => tty[p]).map((p) => [p, tty[p]!])),
    exePath: async (p) => exe[p] ?? null
  }
  const reaper = new Reaper({ userData: UD, table: t, selfPid: 100, selfSpawnId: null, sampleMs: 0 })
  reaper.register('s_a', 200)
  const check = makePeerCheck({ belongsTo: (o, p) => reaper.belongsTo(o, p), underAnyOwner: (p) => reaper.underAnyOwner(p), escapedOwner: (p) => reaper.escapedOwner(p) })
  const founder: TokenInfo = { id: 'tok_f', ownerId: null, caller: FOUNDER_CLI, depth: 0, parentId: null, personId: 'founder', expiresAt: '' }

  it.fails('a CLI on a pty owned by a detached screen server (launchd-adopted, no terminal) is taken for an escaped session process', async () => {
    expect(await reaper.escapedOwner(903)).not.toBeNull()
  })
  it.fails('so the founder token is refused from it', async () => {
    await expect(check(founder, 903)).rejects.toMatchObject({ code: 'peer_refused' })
  })
  it('control: the founder in a real terminal (Terminal.app → login → zsh, all with a tty) still works', async () => {
    const own = ps([
      { pid: 50, ppid: 1, pgid: 50, command: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' },
      { pid: 51, ppid: 50, pgid: 51, command: 'login -pf founder' },
      { pid: 52, ppid: 51, pgid: 52, command: '-zsh' },
      { pid: 53, ppid: 52, pgid: 53, command: '/Applications/Principia.app/Contents/MacOS/Principia …/principia-cli.js status' }
    ])
    const tt: Record<number, string> = { 50: '??', 51: 'ttys001', 52: 'ttys001', 53: 'ttys001', 100: '??', 200: 'ttys040' }
    const table: ProcessTable = { ...t, snapshot: async () => [...rows, ...own], snapshotSync: () => [...rows, ...own], ttys: async (pids) => new Map(pids.filter((p) => tt[p]).map((p) => [p, tt[p]!])), exePath: async () => null }
    const r2 = new Reaper({ userData: UD, table, selfPid: 100, selfSpawnId: null, sampleMs: 0 })
    r2.register('s_a', 200)
    expect(await r2.escapedOwner(53)).toBeNull()
  })
})
