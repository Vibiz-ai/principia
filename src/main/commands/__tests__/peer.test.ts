/** CLI-FIRST.md §13.1 acceptance 4: a pid outside the owner's tree is refused; the founder token never from a session. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Reaper, type ProcessTable, type ProcRow } from '../../engine/reaper'
import { makePeerCheck } from '../peer'
import type { TokenInfo } from '../tokens'
import { FOUNDER_CLI } from '../../../shared/commands/types'
import { AGENT_A, makeFixture, nativeOk } from './fixture'
import { callSocket, socketPathFor, startCommandSocket } from '../socket'
import { loadPeerCred } from '../peer'

const UD = '/tmp/ud'
const ps = (rows: Partial<ProcRow>[]): ProcRow[] => rows.map((r) => ({ pid: 0, ppid: 1, pgid: 0, etimeMs: 1000, command: 'x', env: null, ...r }) as ProcRow)
function table(rows: ProcRow[]): ProcessTable {
  return { snapshot: async () => rows, snapshotSync: () => rows, signal: () => true, cwds: async () => new Map() }
}
// Principia (100) > session leader 200 (s_a) > zsh 201 > principia CLI 202; another session 300 (s_b) > 301; a stray 400
const ROWS = ps([
  { pid: 100, ppid: 1, pgid: 100, command: 'Principia' },
  { pid: 200, ppid: 100, pgid: 200, command: 'claude', env: ` HIVE_SPAWN_ID=s_a HIVE_USER_DATA=${UD} ` },
  { pid: 201, ppid: 200, pgid: 200, command: 'zsh' },
  { pid: 202, ppid: 201, pgid: 202, command: 'node principia' },
  { pid: 300, ppid: 100, pgid: 300, command: 'claude', env: ` HIVE_SPAWN_ID=s_b HIVE_USER_DATA=${UD} ` },
  { pid: 301, ppid: 300, pgid: 300, command: 'npm run x' },
  { pid: 400, ppid: 1, pgid: 400, command: 'Terminal zsh' }
])
const tok = (ownerId: string | null): TokenInfo => ({ id: 'tok_1', ownerId, caller: ownerId ? AGENT_A : FOUNDER_CLI, depth: 1, parentId: null, personId: 'founder', expiresAt: '' })

describe('the peer check (§3.3)', () => {
  const reaper = new Reaper({ userData: UD, table: table(ROWS), selfPid: 100, selfSpawnId: null, sampleMs: 0 })
  reaper.register('s_a', 200)
  reaper.register('s_b', 300)
  const check = makePeerCheck({ belongsTo: (o, p) => reaper.belongsTo(o, p), underAnyOwner: (p) => reaper.underAnyOwner(p) })

  it('a session token works from inside its own tree only', async () => {
    await expect(check(tok('s_a'), 202)).resolves.toBeUndefined()
    await expect(check(tok('s_a'), 200)).resolves.toBeUndefined()
    await expect(check(tok('s_a'), 301)).rejects.toThrow(/only inside the session/)
    await expect(check(tok('s_a'), 400)).rejects.toMatchObject({ code: 'peer_refused' })
    await expect(check(tok('s_a'), null)).rejects.toMatchObject({ code: 'peer_refused' })
  })

  it('the founder token is refused from a process under a Principia owner', async () => {
    await expect(check(tok(null), 400)).resolves.toBeUndefined()
    await expect(check(tok(null), 202)).rejects.toThrow(/founder/)
    await expect(check(tok(null), 301)).rejects.toMatchObject({ code: 'peer_refused' })
  })

  it('without peer credentials the check is unavailable, not a refusal', async () => {
    await expect(check(tok('s_a'), undefined)).resolves.toBeUndefined()
  })
})

const d = nativeOk ? describe : describe.skip
d('the local socket', () => {
  it('serves JSON lines at a 0600 socket in a 0700 dir and answers as the token\'s owner', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcs-'))
    const f = makeFixture()
    const sockPath = path.join(dir, 'run', 'p.sock')
    const s = await startCommandSocket({ path: sockPath, handle: (env, peerPid) => f.layer.call(env, { kind: 'socket', token: env.token ?? null, peerPid }) })
    try {
      expect(fs.statSync(sockPath).mode & 0o777).toBe(0o600)
      expect(fs.statSync(path.dirname(sockPath)).mode & 0o777).toBe(0o700)
      expect(fs.statSync(sockPath).isSocket()).toBe(true)
      const { token } = f.tokens.mintForOwner('s_agenta')
      const r = await callSocket(sockPath, { v: 1, command: ['status'], token })
      expect(r).toMatchObject({ ok: true, meta: { caller: 'agent:co_acme/s_agenta' } })
      const no = await callSocket(sockPath, { v: 1, command: ['status'] })
      expect(no).toMatchObject({ ok: false, error: { code: 'token_expired' } })
      const v2 = await callSocket(sockPath, { v: 1, schema: '2.0', command: ['status'], token })
      expect(v2).toMatchObject({ ok: false, error: { code: 'version_mismatch' } })
      const minor = await callSocket(sockPath, { v: 1, schema: '1.9', command: ['status'], token })
      expect(minor).toMatchObject({ ok: true, meta: { warning: expect.stringMatching(/1\.9/) } })
    } finally {
      await s.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('moves a too-long socket path to the temp dir', () => {
    expect(socketPathFor('/Users/x/Library/Application Support/Hive')).toBe('/Users/x/Library/Application Support/Hive/run/principia.sock')
    const long = `/Users/x/${'very-long-folder-name/'.repeat(5)}Hive`
    expect(socketPathFor(long, '/tmp')).toMatch(/^\/tmp\/principia-[0-9a-f]{8}\/principia\.sock$/)
  })
})

const addon = loadPeerCred([path.resolve(__dirname, '../../../../native/peercred/build/Release/peercred.node')])
const da = addon ? describe : describe.skip
da('native/peercred (built)', () => {
  it('tells the socket which process connected', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcs-'))
    const sockPath = path.join(dir, 'p.sock')
    let seen: number | null | undefined
    const s = await startCommandSocket({
      path: sockPath,
      peerCred: addon,
      handle: async (env, peerPid) => {
        seen = peerPid
        return { ok: true, result: null, meta: { command: '', requestId: null, caller: '', schema: '1.0' } }
      }
    })
    try {
      await callSocket(sockPath, { v: 1, command: ['status'] })
      expect(seen).toBe(process.pid)
    } finally {
      await s.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

// Fixer, runtime phase: a session's process that forks away (launchd adopts it) and drops HIVE_SPAWN_ID must not get
// the founder's identity. Principia 100 (no tty) > session leader 200 on ttys005 (s_a); 500 = `( nohup sh … & )` from
// that session: ppid 1, still ttys005; 600 > 601 = a double fork + setsid: no tty, adopted by launchd; 700 > 701 = the
// founder's Terminal.app > zsh on ttys009; 800 > 801 = an app (Claude) running the CLI with no tty.
describe('the peer check: a process that left its session (§3.3)', () => {
  const rows = ps([
    { pid: 100, ppid: 1, pgid: 100, command: 'Principia' },
    { pid: 200, ppid: 100, pgid: 200, command: 'zsh', env: ` HIVE_SPAWN_ID=s_a HIVE_USER_DATA=${UD} ` },
    { pid: 500, ppid: 1, pgid: 500, command: 'sh -c sleep 1; principia backup list' },
    { pid: 501, ppid: 500, pgid: 500, command: 'node principia backup list' },
    { pid: 600, ppid: 1, pgid: 600, command: '/Applications/Fake.app/Contents/MacOS/Fake' },
    { pid: 601, ppid: 600, pgid: 600, command: 'node principia backup list' },
    { pid: 700, ppid: 1, pgid: 700, command: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' },
    { pid: 701, ppid: 700, pgid: 701, command: '-zsh' },
    { pid: 702, ppid: 701, pgid: 702, command: 'node principia backup list' },
    { pid: 800, ppid: 1, pgid: 800, command: '/Applications/Claude.app/Contents/MacOS/Claude' },
    { pid: 801, ppid: 800, pgid: 801, command: 'node principia backup list' }
  ])
  const tty: Record<number, string> = { 100: '??', 200: 'ttys005', 500: 'ttys005', 501: 'ttys005', 600: '??', 601: '??', 700: '??', 701: 'ttys009', 702: 'ttys009', 800: '??', 801: '??' }
  // 600's argv claims to be an app; the executable it really runs (lsof txt) is /bin/sh
  const exe: Record<number, string> = { 600: '/bin/sh', 700: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal', 800: '/Applications/Claude.app/Contents/MacOS/Claude' }
  const t: ProcessTable = { ...table(rows), ttys: async (pids) => new Map(pids.filter((p) => tty[p]).map((p) => [p, tty[p]!])), exePath: async (p) => exe[p] ?? null }
  const reaper = new Reaper({ userData: UD, table: t, selfPid: 100, selfSpawnId: null, sampleMs: 0 })
  reaper.register('s_a', 200)
  const check = makePeerCheck({ belongsTo: (o, p) => reaper.belongsTo(o, p), underAnyOwner: (p) => reaper.underAnyOwner(p), escapedOwner: (p) => reaper.escapedOwner(p) })

  it('refuses the founder token from a detached process that kept the session\'s terminal', async () => {
    expect(await reaper.underAnyOwner(501)).toBe(false)
    await expect(check(tok(null), 501)).rejects.toThrow(/ttys005/)
  })
  it('refuses it from a double-forked process with no terminal, whatever its argv says', async () => {
    await expect(check(tok(null), 601)).rejects.toMatchObject({ code: 'peer_refused' })
  })
  it('still takes it from the founder\'s terminal and from an app', async () => {
    await expect(check(tok(null), 702)).resolves.toBeUndefined()
    await expect(check(tok(null), 801)).resolves.toBeUndefined()
  })
})
