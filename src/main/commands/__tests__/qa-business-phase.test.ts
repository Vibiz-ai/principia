/**
 * QA of the Business phase (CLI-FIRST.md §13.4): found driving the built app (temp HIVE_USER_DATA) with the real
 * `principia` CLI from shell sessions in Acme and Beta and from a plain terminal paired with `principia login`.
 * Each `it.fails` states the behavior the design asks for and starts failing (turn it into `it`) once its bug is fixed.
 * Live reproductions are in the comments.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallResult, Caller } from '../../../shared/commands/types'
import { parseArgv } from '../../../shared/commands/argv'
import { run, type CliIo } from '../../../cli/run'
import type { BusinessHost } from '../composite/business'
import { VibizLinks, VibizReader } from '../../business/vibiz'
import { BusinessLogins } from '../../business/logins'
import { AGENT_A, CO_A, makeFixture, nativeOk, row } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)

/** A CLI io whose socket answers `answer`, recording whether the founder token file was removed. */
function cliIo(env: Record<string, string>, answer: CallResult): { io: CliIo; removed: () => boolean; out: string[] } {
  let removed = false
  const out: string[] = []
  const io: CliIo = {
    env,
    out: (s) => void out.push(s),
    err: (s) => void out.push(s),
    call: async () => answer,
    stream: async () => undefined,
    founderToken: () => 'pct_founder_file_token',
    defaultSocket: () => '/tmp/principia-qa.sock',
    login: {
      saveToken: () => '/tmp/founder.token',
      removeToken: () => {
        removed = true
        return true
      },
      label: () => 'qa'
    }
  }
  return { io, removed: () => removed, out }
}

const FORBIDDEN: CallResult = {
  ok: false,
  error: { code: 'forbidden', message: 'logout is for the founder only' },
  meta: { command: 'logout', requestId: 'r_x', caller: 'agent:co_acme/s_agenta', schema: '1.3' }
}

describe('§12.4: principia logout inside a Principia session never touches the founder\'s token file', () => {
  // live: in an Acme shell session (HIVE_SPAWN_ID + PRINCIPIA_TOKEN set by Principia), `principia logout --json` printed
  // `forbidden: logout is for the founder only` and exited 0, and <userData>/cli/founder.token was gone: the founder's
  // paired terminal (outside Principia) then answered `token_expired: No Principia token ... pair this terminal` until
  // it was paired again. run.ts sends `logout` to the app and then afterLogout() removes the file whatever the answer.
  // In a real install the file is ~/Library/Application Support/Hive/cli/founder.token, so any agent that tries
  // `principia logout` signs the founder's own terminal out (the token stays valid in cmd_tokens, orphaned).
  it.fails('an agent\'s logout is refused and the founder token file stays', async () => {
    const t = cliIo({ PRINCIPIA_SOCKET: '/tmp/principia-qa.sock', PRINCIPIA_TOKEN: 'pct_agent_token', HIVE_SPAWN_ID: 's_agenta' }, FORBIDDEN)
    const exit = await run(['logout'], t.io)
    expect(t.removed()).toBe(false)
    expect(exit).toBe(5)
  })

  // same path without a token in the env (an agent that unset PRINCIPIA_TOKEN): `if (args[0] === 'logout' && !token)`
  // removes the file before anything else and prints "This terminal is not paired."
  it.fails('logout with HIVE_SPAWN_ID set and no token does not remove the founder token file', async () => {
    const t = cliIo({ PRINCIPIA_SOCKET: '/tmp/principia-qa.sock', HIVE_SPAWN_ID: 's_agenta' }, FORBIDDEN)
    await run(['logout'], t.io)
    expect(t.removed()).toBe(false)
  })
})

describe('§5: --approval-timeout takes the durations the design names (1m..24h)', () => {
  // live: as the Beta agent, `principia artifact trash art_05aq7h6cp2 --approval-timeout 1m --request-id qa-expire-00001`
  // -> waiting_for_you with expiresAt 30 minutes out (06:36 -> 07:06), not 1 minute. argv.ts does Number('1m') = NaN and
  // clampTimeout(NaN) silently falls back to the 30-minute default; `--approval-timeout 60` works (expired after 60 s).
  it.fails('--approval-timeout 1m asks for 60 seconds (or is refused as a usage error, never silently 30 min)', () => {
    let envelope: { approvalTimeoutS?: number } | null = null
    let usageError = false
    try {
      envelope = parseArgv(['artifact', 'trash', 'art_1', '--approval-timeout', '1m']).envelope
    } catch {
      usageError = true
    }
    expect(usageError || envelope?.approvalTimeoutS === 60).toBe(true)
  })
})

d('§6: a retry of an approved irreversible request replays its outcome', () => {
  // live: as the Acme agent, `principia artifact trash art_356we8mmqb --request-id qa-trash-00001` -> exit 3 (approval
  // ap_b983…); the founder ran `principia approval approve ap_b983…` (outcome ok, the file went to the Trash, the
  // request reads `done` in `request show`). The agent then retried as §6 says a caller should after a lost answer:
  // `principia artifact trash art_356we8mmqb --retry-request qa-trash-00001` -> `not_found` (exit 1), not the recorded
  // envelope with meta.replayed. Scope resolution (the artifact is gone) runs before the request lookup, so every
  // approved delete/merge/remove answers its retry with an error and the agent believes it failed.
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-biz-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it.fails('same request id + same args after the object is gone -> replayed done, not not_found', async () => {
    const f = makeFixture({
      handlers: {
        'artifacts:trash': (req) => {
          f.db.prepare('DELETE FROM artifacts WHERE id = ?').run((req as { id: string }).id)
          return null
        }
      }
    })
    row(f.db, 'artifacts', { id: 'art_qa1', session_id: 's_agenta', path: path.join(tmp, 'a.md'), rel_path: 'a.md', name: 'a.md', kind: 'markdown', mime: 'text/markdown', bytes: 1, mtime: '2026-12-01T10:00:00.000Z', created_at: '2026-12-01T10:00:00.000Z', company_id: CO_A })
    const env = { v: 1 as const, command: ['artifact', 'trash'], args: { id: 'art_qa1' }, requestId: 'qa-trash-00001' }
    const first = await f.layer.call(env, as(AGENT_A))
    expect(code(first)).toBe('waiting_for_you')
    const apId = (first as { approval: { id: string } }).approval.id
    const decided = await f.approvals.decide(apId, 'approve', 'cli')
    expect(decided.status).toBe('approved')
    expect(f.db.prepare('SELECT id FROM artifacts WHERE id = ?').get('art_qa1')).toBeUndefined()
    const retry = await f.layer.call(env, as(AGENT_A))
    expect(code(retry)).toBe('ok')
    expect(retry.meta).toMatchObject({ replayed: true })
  })
})

d('§12.4: app cli install never replaces a file that is not its own link', () => {
  // live: `principia app cli install --dir <d>` with <d>/principia a symlink to /usr/bin/true (someone else's) ->
  // changed: true, the link now points at Principia's launcher. A regular file is refused (conflict), a foreign link is
  // silently replaced. 13.4.1: "never replaces a file that is not its own link".
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-cli-install-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it.fails('a symlink to another program is left alone (conflict)', async () => {
    const launcher = path.join(tmp, 'Principia.app', 'Contents', 'Resources', 'bin', 'principia')
    fs.mkdirSync(path.dirname(launcher), { recursive: true })
    fs.writeFileSync(launcher, '#!/bin/sh\n', { mode: 0o755 })
    const dir = path.join(tmp, 'bin')
    fs.mkdirSync(dir)
    fs.symlinkSync('/usr/bin/true', path.join(dir, 'principia'))
    const host: BusinessHost = {
      passport: () => null,
      projects: () => [],
      agents: () => [],
      links: null as unknown as VibizLinks,
      vibiz: new VibizReader({ exec: async () => ({ code: 1, stdout: '', stderr: '' }), keyOf: () => null }),
      logins: new BusinessLogins({ companyDir: (id) => path.join(tmp, id) })
    }
    const f = makeFixture({ business: host, cliDevices: ({ tokens }) => ({ tokens, pairing: null, cliTarget: () => launcher, home: tmp, pathEnv: () => '' }) })
    const r = await f.layer.call({ v: 1, command: ['app', 'cli', 'install'], args: { dir } }, { kind: 'caller', caller: { kind: 'founder', via: 'cli', personId: 'founder' } as Caller })
    expect(fs.readlinkSync(path.join(dir, 'principia'))).toBe('/usr/bin/true')
    expect(code(r)).toBe('conflict')
  })
})
