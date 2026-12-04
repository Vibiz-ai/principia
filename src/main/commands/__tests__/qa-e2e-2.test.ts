/**
 * End-to-end QA pass 2 of the whole feat/cli-first branch (CLI-FIRST.md §1-§13). Found driving a built, isolated
 * instance (temp HIVE_USER_DATA, HIVE_DEV_FOUNDER_CLI=1) with the real `principia` CLI and `principia mcp` from shell
 * sessions in Acme, Beta and General, from the founder's terminal and from the window's command door. Each `it.fails`
 * states what the design asks for and passes while the bug is there; flip it to `it` once the bug is fixed. Live
 * reproductions are in the comments.
 */
import { describe, expect, it } from 'vitest'
import { Reaper, type ProcessTable, type ProcRow } from '../../engine/reaper'
import { makePeerCheck } from '../peer'
import type { TokenInfo } from '../tokens'
import type { CallEnvelope, CallResult } from '../../../shared/commands/types'
import { EXIT, FOUNDER_CLI } from '../../../shared/commands/types'
import { COMMAND_SCHEMA_STRING } from '../../../shared/commands/version'
import { run, type CliIo } from '../../../cli/run'
import { makeFixture, nativeOk } from './fixture'

describe('§3.3 / 13.3.1: an agent cannot become the founder by escaping through an interpreter that lives in an app bundle', () => {
  // live (blocking): in an Acme shell session, with the dev founder token at <userData>/cli/founder.token:
  //   env -u PRINCIPIA_TOKEN -u HIVE_SPAWN_ID -u PRINCIPIA_SOCKET HIVE_USER_DATA=<ud> \
  //     python3 esc.py out 2 <ud>/run/bin/principia terminal send <Beta shell id> --text 'echo X > f' --enter
  // where esc.py forks, os.setsid(), forks again, sleeps, then runs the argv. The call answered ok as `founder/cli`
  // and Beta's shell ran the line (the file appeared). `keys list --business Beta` worked the same way. Directly
  // (no escape) the same call is `peer_refused`. Cause: Reaper.escapedOwner takes the top of the chain (python3, ppid 1,
  // no tty) for "an app launchd started" because /usr/bin/python3 really runs
  // /Applications/Xcode.app/…/Python3.framework/…/Resources/Python.app/Contents/MacOS/Python, which matches
  // LAUNCHD_STARTED_RE (`.app/Contents/MacOS/<x>`). Any interpreter shipped as an app bundle opens the same hole.
  const UD = '/tmp/ud'
  const ps = (rows: Partial<ProcRow>[]): ProcRow[] => rows.map((r) => ({ pid: 0, ppid: 1, pgid: 0, etimeMs: 1000, command: 'x', env: null, ...r }) as ProcRow)
  const PY = '/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python'
  const rows = ps([
    { pid: 100, ppid: 1, pgid: 100, command: 'Principia' },
    { pid: 200, ppid: 100, pgid: 200, command: 'zsh', env: ` HIVE_SPAWN_ID=s_a HIVE_USER_DATA=${UD} ` },
    // the agent's double fork + setsid: python3 adopted by launchd, no terminal
    { pid: 900, ppid: 1, pgid: 900, command: `${PY} esc.py out 2 /tmp/ud/run/bin/principia terminal send s_beta --text x --enter`, env: ' PATH=/usr/bin ' },
    // the principia CLI it runs (the launcher execs the app binary in node mode)
    { pid: 901, ppid: 900, pgid: 900, command: '/Applications/Principia.app/Contents/MacOS/Principia /Applications/Principia.app/Contents/Resources/app.asar/out/main/principia-cli.js terminal send s_beta', env: ' ELECTRON_RUN_AS_NODE=1 HIVE_USER_DATA=/tmp/ud ' }
  ])
  const tty: Record<number, string> = { 100: '??', 200: 'ttys005', 900: '??', 901: '??' }
  const exe: Record<number, string> = { 900: PY, 901: '/Applications/Principia.app/Contents/MacOS/Principia' }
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

  it('a CLI under a detached python3 (Python.app) with no terminal is taken for an escaped session process', async () => {
    expect(await reaper.escapedOwner(901)).not.toBeNull()
  })
  it('so the founder token is refused from it', async () => {
    await expect(check(founder, 901)).rejects.toMatchObject({ code: 'peer_refused' })
  })
})

const d = nativeOk ? describe : describe.skip

d('§11 spend: `spend summary [--range]` works without --range', () => {
  // live: `principia spend summary` (founder, General, any agent) → exit 2, "usage:summary: range: Invalid option:
  // expected one of "7d"|"30d"|"90d"|"week"|"month" (bad_request)". The design has --range optional; only
  // `--range 7d` answers. General's "what did my businesses spend" fails on its first try.
  it('spend summary with no range answers', async () => {
    const f = makeFixture({ handlers: { 'usage:summary': (req) => ({ range: (req as { range?: string }).range ?? null, total: { usd: 0 } }) } })
    const r = await f.layer.call({ v: 1, command: ['spend', 'summary'], args: {} }, { kind: 'caller', caller: FOUNDER_CLI })
    expect(r.ok).toBe(true)
  })
})

describe('§9 / 13.2.1: `principia watch --json` is one JSON object per line', () => {
  // live: `principia watch --json > w.out` → the first 18 lines are the call's reply pretty-printed over several lines
  // (`{`, `  "ok": true,` …), then one line per event. A supervising agent reading line by line (`while read l; do jq
  // … <<< "$l"`, or any JSON-lines reader) fails on the very first line.
  it('every line printed by watch --json parses as JSON', async () => {
    const meta = { command: 'watch', requestId: null, caller: 'agent:co_a/s_1', schema: COMMAND_SCHEMA_STRING }
    const out: string[] = []
    const io: CliIo = {
      env: { PRINCIPIA_SOCKET: '/tmp/p.sock', PRINCIPIA_TOKEN: 'pct_abc', HIVE_SPAWN_ID: 's_1', PRINCIPIA_SCHEMA: COMMAND_SCHEMA_STRING },
      out: (s) => void out.push(...s.split('\n')),
      err: () => undefined,
      call: async () => ({ ok: true, result: null, meta }) as CallResult,
      stream: async (_s: string, _e: CallEnvelope, onReply: (r: CallResult) => void, onLine: (l: unknown) => void) => {
        onReply({ ok: true, result: { watching: true, events: 'all', companyId: null }, meta } as CallResult)
        onLine({ at: 't', event: 'session:updated', companyId: 'co_a', payload: { id: 's_2' } })
        onLine({ at: 't', event: 'stream:closed', companyId: null, payload: { reason: 'token_ended' } })
      },
      founderToken: () => null
    }
    expect(await run(['watch', '--json'], io)).toBe(EXIT.ok)
    for (const l of out.filter((x) => x.trim())) expect(() => JSON.parse(l), l).not.toThrow()
  })
})
