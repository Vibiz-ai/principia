/**
 * Fixes from the Business phase QA and review (CLI-FIRST.md §5, §6, §11, §12.2, §12.4): an agent's logout never
 * signs the founder out, `keys set` reads its value from stdin only, pairing is closed when Principia cannot tell who
 * asks and every pairing decision is audited, and a business with its own Claude login keeps its chat history.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallEnvelope, CallResult } from '../../../shared/commands/types'
import { run, type CliIo } from '../../../cli/run'
import { Pairing, pairOverSocket, recordPairing } from '../pairing'
import { ChatHub } from '../../chat/chatHub'
import { claudeDataDir } from '../../claudeTrust'
import { BusinessLogins } from '../../business/logins'
import { terminalHost } from '../../remote/terminalHost'
import type { Session } from '../../../shared/types'
import { makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)
const meta = { command: 'logout', requestId: null, caller: 'founder/cli', schema: '1.3' }

function cliIo(env: Record<string, string>, answer: CallResult | ((e: CallEnvelope) => CallResult), stdin: string | null = null) {
  let removed = false
  const out: string[] = []
  const err: string[] = []
  const all: CallEnvelope[] = []
  // the calls that run a command (not the CLI's own agent-context lookups of flag types)
  const sent = (): CallEnvelope[] => all.filter((e) => !(Array.isArray(e.command) && e.command[0] === 'agent-context'))
  const io: CliIo = {
    env,
    out: (s) => void out.push(s),
    err: (s) => void err.push(s),
    call: async (_s, e) => {
      all.push(e)
      if (Array.isArray(e.command) && e.command[0] === 'agent-context') return { ok: true, result: { commands: [] }, meta: { ...meta, command: 'agent-context' } }
      return typeof answer === 'function' ? answer(e) : answer
    },
    stream: async () => undefined,
    founderToken: () => 'pct_founder_file_token',
    defaultSocket: () => '/tmp/principia-qa.sock',
    readStdin: async () => stdin,
    login: {
      saveToken: () => '/tmp/founder.token',
      removeToken: () => {
        removed = true
        return true
      },
      label: () => 'qa'
    }
  }
  return { io, removed: () => removed, out, err, sent }
}

describe('§12.4 logout: only the founder\'s own terminal drops its own token file', () => {
  const OK: CallResult = { ok: true, result: { revoked: true }, meta }
  const FORBIDDEN: CallResult = { ok: false, error: { code: 'forbidden', message: 'logout is for the founder only' }, meta }
  it('the founder\'s paired terminal signs out: the file goes', async () => {
    const t = cliIo({}, OK)
    expect(await run(['logout'], t.io)).toBe(0)
    expect(t.removed()).toBe(true)
    expect(t.sent()[0]?.token).toBe('pct_founder_file_token')
  })
  it('a refusal never removes the file and exits 5, even outside a session', async () => {
    const t = cliIo({}, FORBIDDEN)
    expect(await run(['logout'], t.io)).toBe(5)
    expect(t.removed()).toBe(false)
  })
  it('a token from PRINCIPIA_TOKEN (not the file) never removes the founder\'s file', async () => {
    const t = cliIo({ PRINCIPIA_TOKEN: 'pct_other' }, OK)
    expect(await run(['logout'], t.io)).toBe(0)
    expect(t.removed()).toBe(false)
  })
  it('inside a session with no token: refused before the socket', async () => {
    const t = cliIo({ HIVE_SPAWN_ID: 's_agenta', PRINCIPIA_SOCKET: '/tmp/x.sock' }, OK)
    expect(await run(['logout'], t.io)).toBe(5)
    expect(t.sent()).toEqual([])
    expect(t.removed()).toBe(false)
  })
})

describe('§11/§14 keys set: the value comes from stdin, never argv', () => {
  const ok = (e: CallEnvelope): CallResult => ({ ok: true, result: { name: (e.args as { name: string }).name }, meta: { ...meta, command: 'keys set' } })
  it('a piped value is sent; its trailing newline goes', async () => {
    const t = cliIo({ PRINCIPIA_SOCKET: '/tmp/x.sock', PRINCIPIA_TOKEN: 'pct_f' }, ok, 'vz_sk_secret\n')
    expect(await run(['keys', 'set', '--name', 'VIBIZ_API_KEY', '--business', 'co_acme'], t.io)).toBe(0)
    expect(t.sent()[0]?.args).toMatchObject({ name: 'VIBIZ_API_KEY', value: 'vz_sk_secret' })
  })
  it('--value on argv is a usage error and nothing is sent', async () => {
    const t = cliIo({ PRINCIPIA_SOCKET: '/tmp/x.sock', PRINCIPIA_TOKEN: 'pct_f' }, ok, 'vz_sk_secret')
    expect(await run(['keys', 'set', '--name', 'VIBIZ_API_KEY', '--value', 'vz_sk_secret'], t.io)).toBe(2)
    expect(t.sent()).toEqual([])
    expect(t.err.join('\n')).toMatch(/Pipe it in/)
  })
  it('nothing piped (a terminal): a usage error that says how', async () => {
    const t = cliIo({ PRINCIPIA_SOCKET: '/tmp/x.sock', PRINCIPIA_TOKEN: 'pct_f' }, ok, null)
    expect(await run(['keys', 'set', '--name', 'VIBIZ_API_KEY'], t.io)).toBe(2)
    expect(t.sent()).toEqual([])
  })
})

d('§12.4 pairing: closed without the peer check, and audited', () => {
  it('no peer check (undefined peer) or no refuse check: refused before any card, with an audit row', async () => {
    const f = makeFixture()
    let cards = 0
    const audited = (): { command: string; outcome: string; errorCode: string | null; args: string | null }[] => f.audit.list({}).filter((a) => a.command === 'login')
    const open = new Pairing({ tokens: f.tokens, confirm: async () => (cards++, null), audit: (e) => recordPairing(f.audit, e) })
    expect(code(await pairOverSocket(open, 'start', { args: { label: 'founder@Mac (ttys003)' } }, 4242))).toBe('peer_refused')
    const checked = new Pairing({ tokens: f.tokens, refuse: async () => null, confirm: async () => (cards++, null), audit: (e) => recordPairing(f.audit, e) })
    expect(code(await pairOverSocket(checked, 'start', { args: { label: 'founder@Mac (ttys003)' } }, undefined))).toBe('peer_refused')
    expect(cards).toBe(0)
    expect(open.pending()).toEqual([])
    expect(audited().map((a) => [a.outcome, a.errorCode])).toEqual([
      ['error', 'peer_refused'],
      ['error', 'peer_refused']
    ])
  })

  it('approve, deny and expire each leave a login row: who decided, the token, the terminal\'s own label', async () => {
    const f = makeFixture({ people: true })
    const pairing = new Pairing({ tokens: f.tokens, refuse: async () => null, now: () => f.clock.now, ttlMs: 1000, audit: (e) => recordPairing(f.audit, e) })
    const start = async () => (await pairOverSocket(pairing, 'start', { args: { label: 'ana@mac (ttys001)' } }, 7)) as { ok: true; result: { pairingId: string; code: string } }
    const a = (await start()).result
    const approved = pairing.approve(a.pairingId, a.code, 'mac')
    const b = (await start()).result
    pairing.deny(b.pairingId, 'cli')
    await start()
    f.clock.now += 2000
    pairing.sweep()
    const rows = f.audit
      .list({})
      .filter((r) => r.command === 'login')
      .sort((x, y) => x.at.localeCompare(y.at) || 0)
    expect(rows.map((r) => [r.outcome, r.callerKind, r.callerId])).toEqual(
      expect.arrayContaining([
        ['ok', 'founder', expect.stringMatching(/ui/)],
        ['denied', 'founder', expect.stringMatching(/cli/)],
        ['expired', 'founder', expect.stringMatching(/ui/)]
      ])
    )
    const ok = rows.find((r) => r.outcome === 'ok')!
    expect(ok.args).toContain(approved.tokenId!)
    expect(ok.args).toContain('labelFromTerminal')
    expect(ok.args).toContain('ana@mac (ttys001)')
  })
})

describe('§12.2: a business with its own Claude login keeps its history', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-login-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  function world() {
    const system = path.join(tmp, 'system-claude')
    const userData = path.join(tmp, 'ud')
    fs.mkdirSync(path.join(system, 'projects'), { recursive: true })
    const logins = new BusinessLogins({ companyDir: (id) => path.join(userData, 'companies', id), systemDir: () => system })
    const dir = logins.prepare('co_acme', 'claude').dir
    fs.writeFileSync(path.join(dir, '.credentials.json'), '{}')
    const conv = '11111111-2222-3333-4444-555555555555'
    const line = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello from Acme' }, uuid: 'u1', timestamp: '2026-12-04T10:00:00.000Z' })
    fs.mkdirSync(path.join(dir, 'projects', '-Users-ana-acme'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'projects', '-Users-ana-acme', `${conv}.jsonl`), `${line}\n`)
    fs.mkdirSync(path.join(userData, 'chats'), { recursive: true })
    fs.writeFileSync(path.join(userData, 'chats', 'index.json'), JSON.stringify({ s_acme: { mode: 'chat', conv, cwd: tmp, at: '2026-12-04T10:00:00.000Z' } }))
    const hub = new ChatHub({
      userData,
      emit: () => undefined,
      redact: (t) => t,
      openChatsAs: () => 'chat',
      claudeVersion: () => null,
      killGroup: () => false,
      claudeDir: (companyId) => claudeDataDir({ CLAUDE_CONFIG_DIR: system, ...(companyId ? logins.envFor(companyId, 'claude') : {}) }),
      companyOf: (sid) => (sid === 's_acme' ? 'co_acme' : null)
    })
    return { hub, dir, conv, system }
  }

  it('the transcript is found in the business\'s folder (and not as a system one)', () => {
    const w = world()
    expect(w.hub.transcriptFile(w.conv, 'co_acme')).toContain(path.join('accounts', 'claude', 'projects'))
    expect(w.hub.transcriptFile(w.conv)).toBeNull()
    expect(w.hub.transcript(w.conv, 'co_acme')).toHaveLength(1)
    expect(w.hub.claudeDirs('co_acme')).toEqual([path.resolve(w.dir), path.resolve(w.system)])
  })

  it('an ended chat of that business shows its messages', () => {
    const w = world()
    const snap = w.hub.snapshot('s_acme', { agentSessionId: w.conv, adapter: 'claude', status: 'exited', companyId: 'co_acme' })
    expect(JSON.stringify(snap)).toContain('hello from Acme')
    // the session's business comes from the store when the caller does not say it
    const again = w.hub.snapshot('s_acme', { agentSessionId: w.conv, adapter: 'claude', status: 'exited' })
    expect(JSON.stringify(again)).toContain('hello from Acme')
  })

  it('the phone\'s terminal feed asks for the session\'s business', () => {
    const w = world()
    const asked: (string | null | undefined)[] = []
    const host = terminalHost({
      live: () => null,
      claudeFile: (conv, companyId) => (asked.push(companyId), w.hub.transcriptFile(conv, companyId)),
      claudeRoots: () => [],
      codexHome: () => tmp,
      redact: (t) => t
    })
    const ref = host.transcript({ id: 's_acme', adapter: 'claude', agentSessionId: w.conv, companyId: 'co_acme' } as Session)
    expect(asked).toEqual(['co_acme'])
    expect(ref?.file).toContain(path.join('accounts', 'claude'))
  })
})
