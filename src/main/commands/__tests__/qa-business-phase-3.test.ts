/**
 * QA pass 3 of the Business phase (CLI-FIRST.md §13.4 / §12): found driving the built app (temp HIVE_USER_DATA, started
 * with HIVE_DEV_FOUNDER_CLI=1) with the real `principia` CLI from shell sessions in Acme, Beta and General, from the
 * founder's own terminal, over `principia mcp`, and from a fake phone paired over the local Phone API. Each `it.fails`
 * states the behavior the design asks for and starts failing (turn it into `it`) once its bug is fixed. Live
 * reproductions are in the comments.
 */
import { describe, expect, it } from 'vitest'
import { askRootFor, resetCallerRoots, type AskRootDeps } from '../askRoot'
import { Reaper, type ProcessTable, type ProcRow } from '../../engine/reaper'
import { makePeerCheck } from '../peer'
import type { TokenInfo } from '../tokens'
import { FOUNDER_CLI } from '../../../shared/commands/types'
import { byPath } from '../../../shared/commands/registry'
import { inputSchemaOf } from '../flags'
import { VibizReader } from '../../business/vibiz'
import type { AgentNode } from '../../../shared/live'

describe('§12.4 / 13.4.1: a paired terminal\'s confirm card reaches Needs you on the Mac and the phone', () => {
  // live: from the founder's paired terminal, `principia business link vibiz acme-shop --business Acme --wait 0 --json`
  // answered waiting_for_you with `approval.askId: null` (`approval show` too). `window.hive.asks.list()` on the Mac was
  // [] and the phone's `GET /api/c/<Acme>/needs` (and co_personal's) said count 0; no push either (ApprovalPush skips a
  // card with no askId). The card expired after 2 minutes; nothing could approve it: `approval approve` from the
  // terminal is refused by design, there is no window channel for approvals, and the phone answers asks only. So every
  // founder-only write and every irreversible --yes from a paired terminal (keys set, business link vibiz, business
  // login, app cli-devices approve, app settings set, …) can never run. Cause: wire.ts askSink().open hangs the Ask on
  // askRootFor(sessionId, stepId), and a founder/cli caller has neither, so it returns null and no Ask is made.
  const deps: AskRootDeps = {
    rootOfSession: () => null,
    rootOfStep: () => null,
    getSession: () => null,
    insertAgent: (a: AgentNode) => a
  }
  // fixed: the founder's terminal gets one "Terminal" root (askRoot.ts AskRootCaller), reused for every card
  it('a card with no session and no step (founder/cli) still gets a root for its Ask', () => {
    resetCallerRoots()
    const made: AgentNode[] = []
    const d: AskRootDeps = { ...deps, insertAgent: (a) => (made.push(a), a), getAgent: (id) => made.find((a) => a.id === id) ?? null }
    const terminal = { key: 'founder/cli', title: 'Terminal', cwd: '/Users/me' }
    const root = askRootFor(d, null, null, terminal)
    expect(root).toMatchObject({ kind: 'session', sessionId: null, provider: 'shell', title: 'Terminal', status: 'idle', seen: true })
    expect(root!.rootId).toBe(root!.id)
    // the next card reuses it; a caller that names nobody still gets none
    expect(askRootFor(d, null, null, terminal)!.id).toBe(root!.id)
    expect(made).toHaveLength(1)
    expect(askRootFor(d, null, null)).toBeNull()
    // a step that has no root is not a terminal
    expect(askRootFor(d, null, 'step_1', terminal)).toBeNull()
  })
})

describe('§3.3 / §12.4: a process that forked away from an agent session cannot use or ask for the founder token', () => {
  // live: in an Acme shell session, `python3 escape.py` (fork, setsid, fork, then execve(<userData>/run/bin/principia,
  // ['principia','business','list','--json'], {HOME, PATH})) answered caller founder/cli with Acme, Beta and General:
  // the founder token file (<userData>/cli/founder.token, readable by the agent) worked from the agent's process. The
  // same with `principia login --json --name Terminal` raised a pairing card (pair_c56ba6c8a47b1444, code 9468) with
  // the label the agent chose, with no delay and with an 8 s delay alike. escapedOwner() walks up from the peer to the
  // launchd-adopted top and lets it pass when that top's executable is inside an .app; here the top IS the peer, the
  // principia CLI itself, which runs as node_modules/electron/dist/Electron.app/Contents/MacOS/Electron (packaged:
  // Principia.app/Contents/…), so every detached principia passes as "an app launchd started".
  const UD = '/tmp/ud'
  const ps = (rows: Partial<ProcRow>[]): ProcRow[] => rows.map((r) => ({ pid: 0, ppid: 1, pgid: 0, etimeMs: 1000, command: 'x', env: null, ...r }) as ProcRow)
  const rows = ps([
    { pid: 100, ppid: 1, pgid: 100, command: 'Principia' },
    { pid: 200, ppid: 100, pgid: 200, command: 'zsh', env: ` HIVE_SPAWN_ID=s_a HIVE_USER_DATA=${UD} ` },
    // the agent's double fork + setsid that exec'd principia directly: ppid 1, no tty, the CLI's own executable
    { pid: 900, ppid: 1, pgid: 900, command: '/Applications/Principia.app/Contents/MacOS/Principia /Applications/Principia.app/Contents/Resources/app.asar/out/main/principia-cli.js business list --json' }
  ])
  const tty: Record<number, string> = { 100: '??', 200: 'ttys005', 900: '??' }
  const exe: Record<number, string> = { 900: '/Applications/Principia.app/Contents/MacOS/Principia' }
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

  it.fails('a detached principia CLI with no terminal and no app above it is not taken for an app launchd started', async () => {
    expect(await reaper.escapedOwner(900)).not.toBeNull()
  })
  it.fails('so the founder token is refused from it', async () => {
    await expect(check(founder, 900)).rejects.toMatchObject({ code: 'peer_refused' })
  })
})

describe('§10 / §4: General names the business of `business show` over MCP too', () => {
  // live: in a General shell session, `principia business show --business Acme` answered Acme, but over
  // `principia mcp` the tool principia_business_show has inputSchema {fresh} only, and calling it with
  // {"business":"Acme"} answered "business show does not take --business. It takes: --fresh (bad_request)". Only an
  // undocumented {"companyId":"co_…"} works, so a General chat (local or cloud, which only has the MCP tools) cannot
  // look at one business as the tool describes it. `principia_task_list` and `principia_chat_start` do list companyId.
  it.fails('the generated input schema of business show lets the caller name the business', () => {
    const spec = byPath(['business', 'show'])!
    const schema = inputSchemaOf(spec) as { properties?: Record<string, unknown> } | null
    const props = Object.keys(schema?.properties ?? {})
    expect(props.some((p) => p === 'business' || p === 'companyId')).toBe(true)
  })
})

describe('§12.1: the business\'s vibiz key never comes back in a read', () => {
  // 13.4.1: "the key is redacted from errors and secret-looking fields come back as [hidden]". The site part is
  // redacted with redactKey, but payments and inbox JSON go through trimValue only, which hides a string that STARTS
  // with vz_/sk_… or sits under a key named *key/secret/token/password: a key inside a longer string (a header, a curl
  // hint, a URL) comes back as it is, to an agent or General.
  it.fails('a key inside a longer string of a JSON answer is redacted', async () => {
    const key = 'vz_sk_live_qa_000000000000000000'
    const reader = new VibizReader({
      exec: async (argv) => ({ code: 0, stdout: argv.includes('payments') ? JSON.stringify({ hint: `curl -H "Authorization: Bearer ${key}" …` }) : '{}', stderr: '' }),
      keyOf: () => key,
      baseEnv: () => ({ PATH: '/usr/bin:/bin', HOME: '/tmp' })
    })
    const v = await reader.read('co_a', 'acme-shop')
    expect(JSON.stringify(v)).not.toContain(key)
  })
})
