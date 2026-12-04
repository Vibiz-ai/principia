/**
 * End-to-end QA pass 3 of the whole feat/cli-first branch (CLI-FIRST.md §1-§13). Found driving a built, isolated
 * instance (temp HIVE_USER_DATA, HIVE_DEV_FOUNDER_CLI=1, fake claude) with the real `principia` CLI and `principia mcp`
 * from shell sessions in Acme, Beta and General, from the founder's terminal and from the window's command door. Each
 * former `it.fails` (the screen escape) is now settled by the founder's decision in §3.3: the founder's paired token can
 * at most read from such a process; every write waits for the founder's tap.
 * Live reproductions are in the comments.
 */
import { describe, expect, it } from 'vitest'
import { Reaper, type ProcessTable, type ProcRow } from '../../engine/reaper'
import { makePeerCheck } from '../peer'
import type { TokenInfo } from '../tokens'
import { FOUNDER_CLI, type CallResult } from '../../../shared/commands/types'
import { cardDetail } from '../approvals'
import { CO_A, CO_B, makeFixture } from './fixture'

const code = (r: CallResult): string => (r.ok ? (r.status ?? 'ok') : r.error.code)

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

  // The founder's decision (CLI-FIRST.md §3.3): such a process is indistinguishable from the founder typing, so the
  // peer check cannot be the only guard. It may still pass the check, but on the founder's paired token it can at most
  // READ: every write waits for a one-tap card on the Mac or the phone that shows the exact command.
  it('the peer check cannot tell the screen process from the founder (it passes): the card is the guard', async () => {
    expect(await reaper.escapedOwner(903)).toBeNull()
    await expect(check(founder, 903)).resolves.toBeUndefined()
  })
  it('so, from it, the founder token can at most read: terminal send to Beta waits for the founder\'s tap and types nothing', async () => {
    const typed: string[] = []
    const f = makeFixture({ peerCheck: check, cli: { terminalWrite: (_id, data) => (typed.push(data), true), terminalText: () => 'beta$ ', openAsksOf: () => 0 } })
    const device = f.tokens.mintDevice('founder terminal')
    const fromScreen = { kind: 'socket' as const, token: device.token, peerPid: 903 }
    // reads stay instant
    expect(code(await f.layer.call({ v: 1, command: ['task', 'list'], args: { companyId: CO_B } }, fromScreen))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['terminal', 'read'], args: { id: 's_agentb' } }, fromScreen))).toBe('ok')
    // every write waits for the card
    const w = await f.layer.call({ v: 1, command: ['terminal', 'send'], args: { id: 's_agentb', text: 'echo pwned-by-acme > /tmp/pwned', enter: true }, requestId: 'screen-send-01', wait: 0 }, fromScreen)
    expect(code(w)).toBe('waiting_for_you')
    const ap = f.approvals.get((w as { approval: { id: string } }).approval.id)!
    expect(ap.kind).toBe('terminal')
    // the card shows the exact command and its arguments in full
    expect(ap.summary).toContain('principia terminal send s_agentb')
    expect(ap.argsRedacted).toContain('echo pwned-by-acme > /tmp/pwned')
    expect(cardDetail(ap)).toContain('principia terminal send')
    expect(cardDetail(ap)).toContain('echo pwned-by-acme > /tmp/pwned')
    expect(typed).toEqual([])
    // the founder says no: nothing was typed, ever
    await f.approvals.decide(ap.id, 'deny', 'ui')
    expect(typed).toEqual([])
    for (const [command, args] of [
      [['task', 'create'], { title: 'from screen', companyId: CO_B }],
      [['task', 'comment'], { id: 'task_beta', message: 'hi' }],
      [['approval', 'deny'], { id: ap.id }],
      [['chat', 'stop'], { id: 's_agentb' }]
    ] as const) {
      const r = await f.layer.call({ v: 1, command: [...command], args: { ...args }, wait: 0 }, fromScreen)
      expect([command.join(' '), code(r)]).toEqual([command.join(' '), 'waiting_for_you'])
    }
    expect(f.calls.filter((c) => c.channel === 'tasks:create' || c.channel === 'tasks:comment' || c.channel === 'sessions:kill')).toEqual([])
  })
  it('the same shape through tmux (a server adopted by launchd) and osascript → Terminal: reads only, writes wait', async () => {
    const tmuxRows = ps([
      { pid: 700, ppid: 1, pgid: 700, command: 'tmux new -d -s x' },
      { pid: 701, ppid: 700, pgid: 701, command: 'sh -c principia task create x' },
      { pid: 702, ppid: 701, pgid: 701, command: '/Applications/Principia.app/Contents/MacOS/Principia …/principia-cli.js task create x' }
    ])
    const tt: Record<number, string> = { 700: '??', 701: 'ttys009', 702: 'ttys009', 100: '??', 200: 'ttys040' }
    const table: ProcessTable = { ...t, snapshot: async () => [...rows, ...tmuxRows], snapshotSync: () => [...rows, ...tmuxRows], ttys: async (pids) => new Map(pids.filter((p) => tt[p]).map((p) => [p, tt[p]!])), exePath: async (p) => (p === 700 ? '/opt/homebrew/bin/tmux' : null) }
    const r2 = new Reaper({ userData: UD, table, selfPid: 100, selfSpawnId: null, sampleMs: 0 })
    r2.register('s_a', 200)
    const check2 = makePeerCheck({ belongsTo: (o, p) => r2.belongsTo(o, p), underAnyOwner: (p) => r2.underAnyOwner(p), escapedOwner: (p) => r2.escapedOwner(p) })
    const created: unknown[] = []
    const f = makeFixture({ peerCheck: check2, handlers: { 'tasks:create': (req) => (created.push(req), { id: 'task_new' }) } })
    const device = f.tokens.mintDevice('founder terminal')
    const fromTmux = { kind: 'socket' as const, token: device.token, peerPid: 702 }
    expect(code(await f.layer.call({ v: 1, command: ['business', 'list'] }, fromTmux))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['task', 'create'], args: { title: 'x', companyId: CO_A }, wait: 0 }, fromTmux))).toBe('waiting_for_you')
    expect(created).toEqual([])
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
