/**
 * Fixes from QA pass 2 of the Business phase (CLI-FIRST.md §5, §12.1, §12.4):
 * - a paired terminal's token (a file any process of the founder can read) never decides alone: `approval approve`
 *   is refused from it, and founder-only writes and irreversible commands are confirmed on the Mac or the phone;
 * - `--approval-timeout` takes durations (1m..24h) or is a usage error, never a silent 30 minutes;
 * - vibiz reads run in a folder no agent can write a vibiz.json into;
 * - `app cli install` leaves a link to another program alone.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallResult, Caller } from '../../../shared/commands/types'
import { FOUNDER_CLI, FOUNDER_UI } from '../../../shared/commands/types'
import { ArgvError, parseArgv, parseDurationS } from '../../../shared/commands/argv'
import { byPath } from '../../../shared/commands/registry'
import { needsPresence, TERMINAL_CONFIRM_S } from '../../../shared/commands/presence'
import { timeoutFor } from '../../../cli/run'
import { clampTimeout } from '../approvals'
import { VibizReader, VIBIZ_CWD } from '../../business/vibiz'
import { isOwnLauncherLink } from '../composite/business'
import { AGENT_A, CO_A, makeFixture, nativeOk, row } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)
const approvalOf = (r: CallResult) => (r as { approval: { id: string; kind: string; expiresAt: string } }).approval

d('§12.4: a paired terminal never approves or runs founder-only commands on its token alone', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-biz2-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it('an agent that reads the founder token file cannot approve its own ask-first call', async () => {
    let trashed = 0
    const f = makeFixture({ handlers: { 'artifacts:trash': () => (trashed++, null) } })
    row(f.db, 'artifacts', { id: 'art_self', session_id: 's_agenta', path: path.join(tmp, 'v.md'), rel_path: 'v.md', name: 'v.md', kind: 'markdown', mime: 'text/markdown', bytes: 1, mtime: '2026-12-01T10:00:00.000Z', created_at: '2026-12-01T10:00:00.000Z', company_id: CO_A })
    const asked = await f.layer.call({ v: 1, command: ['artifact', 'trash'], args: { id: 'art_self' }, requestId: 'self-approve-01' }, as(AGENT_A))
    expect(code(asked)).toBe('waiting_for_you')
    const ap = approvalOf(asked).id
    // the founder's paired terminal token, as read from <userData>/cli/founder.token by a process the agent started
    const device = f.tokens.mintDevice('founder terminal')
    const r = await f.layer.call({ v: 1, command: ['approval', 'approve'], args: { id: ap }, requestId: 'self-approve-02' }, { kind: 'socket', token: device.token })
    expect(code(r)).toBe('forbidden')
    expect(f.approvals.get(ap)!.status).toBe('pending')
    expect(trashed).toBe(0)
    // the Mac (or the phone) still approves it
    expect((await f.approvals.decide(ap, 'approve', 'ui')).status).toBe('approved')
    expect(trashed).toBe(1)
  })

  it('a founder-only write from a paired terminal waits for a Mac or phone confirm; the key value is never stored', async () => {
    const saved: unknown[] = []
    const f = makeFixture({ handlers: { 'secrets:set': (req) => (saved.push(req), { name: 'STRIPE_KEY' }) } })
    const device = f.tokens.mintDevice('founder terminal')
    const r = await f.layer.call({ v: 1, command: ['keys', 'set'], args: { name: 'STRIPE_KEY', value: 'sk_live_secret_value', companyId: CO_A }, requestId: 'keys-set-0001', wait: 0 }, { kind: 'socket', token: device.token })
    expect(code(r)).toBe('waiting_for_you')
    const ap = approvalOf(r)
    expect(ap.kind).toBe('terminal')
    expect(saved).toEqual([])
    const stored = f.db.prepare('SELECT args_json, args_redacted FROM cmd_approvals WHERE id = ?').get(ap.id) as { args_json: string; args_redacted: string }
    expect(stored.args_json).not.toContain('sk_live_secret_value')
    expect(stored.args_redacted).not.toContain('sk_live_secret_value')
    const decided = await f.approvals.decide(ap.id, 'approve', 'phone')
    expect(decided.status).toBe('approved')
    expect(saved).toHaveLength(1)
    expect((saved[0] as { value: string }).value).toBe('sk_live_secret_value')
  })

  it('a waiting terminal call returns its outcome once the founder confirms', async () => {
    const f = makeFixture({ handlers: { 'secrets:set': () => ({ name: 'K' }) } })
    const device = f.tokens.mintDevice('founder terminal')
    const pending = f.layer.call({ v: 1, command: ['keys', 'set'], args: { name: 'K', value: 'v', companyId: CO_A }, requestId: 'keys-set-0002' }, { kind: 'socket', token: device.token })
    let ap: { id: string } | undefined
    for (let i = 0; i < 50 && !ap; i++) {
      await new Promise((r) => setTimeout(r, 5))
      ap = f.approvals.list({ status: 'pending' })[0]
    }
    await f.approvals.decide(ap!.id, 'approve', 'ui')
    expect(code(await pending)).toBe('ok')
  })

  it('an irreversible --yes from a paired terminal is a card; deny runs nothing', async () => {
    let trashed = 0
    const f = makeFixture({ handlers: { 'artifacts:trash': () => (trashed++, null) } })
    row(f.db, 'artifacts', { id: 'art_yes', session_id: 's_agenta', path: path.join(tmp, 'y.md'), rel_path: 'y.md', name: 'y.md', kind: 'markdown', mime: 'text/markdown', bytes: 1, mtime: '2026-12-01T10:00:00.000Z', created_at: '2026-12-01T10:00:00.000Z', company_id: CO_A })
    const device = f.tokens.mintDevice('founder terminal')
    const tok = { kind: 'socket' as const, token: device.token }
    // without --yes: confirm_required, as before
    expect(code(await f.layer.call({ v: 1, command: ['artifact', 'trash'], args: { id: 'art_yes' }, requestId: 'yes-trash-001' }, tok))).toBe('confirm_required')
    const r = await f.layer.call({ v: 1, command: ['artifact', 'trash'], args: { id: 'art_yes' }, requestId: 'yes-trash-002', yes: true, wait: 0 }, tok)
    expect(code(r)).toBe('waiting_for_you')
    expect(approvalOf(r).kind).toBe('delete')
    await f.approvals.decide(approvalOf(r).id, 'deny', 'ui')
    expect(trashed).toBe(0)
  })

  it('a terminal card whose request was lost (a restart) does not run', async () => {
    const saved: unknown[] = []
    const f = makeFixture({ handlers: { 'secrets:set': (req) => (saved.push(req), { name: 'K' }) } })
    const device = f.tokens.mintDevice('founder terminal')
    const r = await f.layer.call({ v: 1, command: ['keys', 'set'], args: { name: 'K', value: 'v', companyId: CO_A }, requestId: 'keys-set-0003', wait: 0 }, { kind: 'socket', token: device.token })
    ;(f.layer as unknown as { terminalArgs: Map<string, unknown> }).terminalArgs.clear()
    const decided = await f.approvals.decide(approvalOf(r).id, 'approve', 'ui')
    expect(decided.outcome && code(decided.outcome)).toBe('conflict')
    expect(saved).toEqual([])
  })

  it('reads and sign-outs from a paired terminal need no confirm; every other write does (§3.3); the Mac and in-app founder calls are unchanged', async () => {
    const saved: unknown[] = []
    const f = makeFixture({ handlers: { 'secrets:set': (req) => (saved.push(req), { name: 'K' }) } })
    const device = f.tokens.mintDevice('founder terminal')
    expect(code(await f.layer.call({ v: 1, command: ['business', 'list'] }, { kind: 'socket', token: device.token }))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['keys', 'set'], args: { name: 'K', value: 'v', companyId: CO_A }, requestId: 'keys-set-0004' }, as(FOUNDER_UI)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['keys', 'set'], args: { name: 'K', value: 'v', companyId: CO_A }, requestId: 'keys-set-0005' }, as(FOUNDER_CLI)))).toBe('ok')
    expect(saved).toHaveLength(2)
    expect(needsPresence(byPath('logout')!)).toBe(false)
    expect(needsPresence(byPath('app cli-devices untrust')!)).toBe(false)
    expect(needsPresence(byPath('business list')!)).toBe(false)
    // §3.3 (the founder-token decision): an agent's screen/tmux/osascript process looks like the founder, so every
    // write from the paired token waits for the tap, a deny or a revoke too
    expect(needsPresence(byPath('approval deny')!)).toBe(true)
    expect(needsPresence(byPath('app cli-devices revoke')!)).toBe(true)
    expect(needsPresence(byPath('app cli-devices approve')!)).toBe(true)
    expect(needsPresence(byPath('backup restore')!)).toBe(true)
    expect(needsPresence(byPath('keys set')!)).toBe(true)
    expect(needsPresence(byPath('task create')!)).toBe(true)
    expect(needsPresence(byPath('terminal send')!)).toBe(true)
    // the CLI waits long enough for the tap
    expect(timeoutFor(byPath('keys set')!, { v: 1, command: ['keys', 'set'] })).toBeGreaterThanOrEqual(TERMINAL_CONFIRM_S * 1000)
  })
})

describe('§5: --approval-timeout durations', () => {
  it('parses seconds and s/m/h/d units', () => {
    expect(parseDurationS('90')).toBe(90)
    expect(parseDurationS('90s')).toBe(90)
    expect(parseDurationS('1m')).toBe(60)
    expect(parseDurationS('2h')).toBe(7200)
    expect(parseDurationS('1h30m')).toBe(5400)
    expect(parseDurationS('24h')).toBe(86400)
    expect(parseDurationS('soon')).toBeNull()
    expect(parseDurationS('0')).toBeNull()
    expect(parseDurationS(true)).toBeNull()
  })
  it('the CLI sends 1m as 60 s and refuses a word as a usage error', () => {
    expect(parseArgv(['artifact', 'trash', 'art_1', '--approval-timeout', '1m']).envelope.approvalTimeoutS).toBe(60)
    expect(parseArgv(['artifact', 'trash', 'art_1', '--approval-timeout', '2h']).envelope.approvalTimeoutS).toBe(7200)
    expect(() => parseArgv(['artifact', 'trash', 'art_1', '--approval-timeout', 'soon'])).toThrow(ArgvError)
  })
  it('an envelope from another client with "1m" gets one minute, not the 30-minute default', () => {
    expect(clampTimeout('1m')).toBe(60_000)
    expect(clampTimeout(60)).toBe(60_000)
    expect(clampTimeout(undefined)).toBe(clampTimeout(1800))
  })
})

describe('§12.1: vibiz reads', () => {
  it('run in / (root-owned): no vibiz.json an agent wrote is above them', async () => {
    const cwds: string[] = []
    const reader = new VibizReader({ exec: async (_a, o) => (cwds.push(o.cwd), { code: 0, stdout: '{}', stderr: '' }), keyOf: () => 'vz_sk_x', baseEnv: () => ({ PATH: '/usr/bin:/bin', HOME: os.tmpdir() }) })
    await reader.read('co_a', 'acme')
    expect(VIBIZ_CWD).toBe('/')
    expect(new Set(cwds)).toEqual(new Set(['/']))
    expect(() => fs.accessSync('/', fs.constants.W_OK)).toThrow()
  })
})

describe('§12.4: app cli install owns only Principia launcher links', () => {
  it('knows its own links', () => {
    expect(isOwnLauncherLink('/Applications/Principia.app/Contents/Resources/bin/principia')).toBe(true)
    expect(isOwnLauncherLink('/Users/x/Library/Application Support/Hive/run/bin/principia')).toBe(true)
    expect(isOwnLauncherLink('/usr/bin/true')).toBe(false)
    expect(isOwnLauncherLink('/opt/other/principia')).toBe(false)
  })
})
