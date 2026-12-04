/**
 * CLI-FIRST.md §13.4 (the Business phase) through dispatch: `business show` with the thelastapi projects read through
 * the vibiz CLI's read-only allowlist, `business link|unlink vibiz` and `business login|logout` for the founder only,
 * people and person_id on every row, and the founder's paired terminal (pairing, the sliding token, logout, revoke).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallResult, Caller } from '../../../shared/commands/types'
import { exitCodeOf, FOUNDER_CLI } from '../../../shared/commands/types'
import { byPath } from '../../../shared/commands/registry'
import { refusal } from '../../../shared/commands/access'
import type { BusinessHost } from '../composite/business'
import { VibizLinks, VibizReader, VIBIZ_READS, type VibizExec } from '../../business/vibiz'
import { BusinessLogins } from '../../business/logins'
import { DEVICE_SLIDING_MS, TOKEN_IDLE_MS } from '../tokens'
import { Pairing, pairOverSocket } from '../pairing'
import { AGENT_A, AGENT_B, CO_A, CO_B, GENERAL, makeFixture, nativeOk, row, taskInput, type Fixture } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })
const result = <T = unknown>(r: CallResult): T => (r.ok && !r.status ? r.result : undefined) as T
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)

let tmp: string
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'principia-biz-'))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

const STATUS = `Acme shop  (prj_123)\n  https://acme-shop.vibiz.app\n  ● hosting   ready\n  ● database  ready\n\n  deployments\n  ● dpl_9  production ready    https://acme-shop.vibiz.app  ← live\n`

/** A fixture whose business host's links live in that fixture's own db. */
function withBusiness(host: BusinessHost, extra: Parameters<typeof makeFixture>[0] = {}): Fixture {
  const g = makeFixture({ ...extra, business: host })
  host.links = new VibizLinks(g.db)
  return g
}

function fakeVibiz(over: Partial<Record<'site' | 'payments' | 'inbox', { code: number; stdout: string; stderr?: string } | Error>> = {}): { exec: VibizExec; seen: { argv: readonly string[]; env: Record<string, string> }[] } {
  const seen: { argv: readonly string[]; env: Record<string, string> }[] = []
  const exec: VibizExec = async (argv, o) => {
    seen.push({ argv, env: o.env })
    const part = argv[1] === 'status' ? 'site' : argv[1] === 'payments' ? 'payments' : 'inbox'
    const v = over[part]
    if (v instanceof Error) throw v
    if (v) return { stderr: '', ...v }
    if (part === 'site') return { code: 0, stdout: STATUS, stderr: '' }
    if (part === 'payments') return { code: 0, stdout: JSON.stringify({ balance: { available: 1200, currency: 'usd' }, next_step: null, secret_key: 'sk_live_x' }), stderr: '' }
    return { code: 0, stdout: JSON.stringify([{ address: 'hello@acme.com', unread: 3 }]), stderr: '' }
  }
  return { exec, seen }
}

function businessHost(exec: VibizExec, keys: Record<string, string | null> = { [CO_A]: 'vz_sk_acme', [CO_B]: 'vz_sk_beta' }): BusinessHost {
  return {
    passport: (id) => (id === CO_A || id === CO_B ? { id, name: id === CO_A ? 'Acme' : 'Beta', mission: 'Sell things', audience: '', products: '', goals: '', pausedAt: null, archivedAt: null, autopilot: false } : null),
    projects: (id) => (id === CO_A ? [{ id: 'repo_web', name: 'acme-web' }] : []),
    agents: () => [],
    links: null as unknown as VibizLinks,
    vibiz: new VibizReader({ exec, keyOf: (id) => keys[id] ?? null, baseEnv: () => ({ PATH: '/usr/bin:/bin', HOME: tmp, SECRET_OF_THE_MAC: 'nope' }) }),
    logins: new BusinessLogins({ companyDir: (id) => path.join(tmp, 'companies', id), systemDir: (p) => path.join(tmp, 'system', p) })
  }
}

d('business show and the vibiz link (§12.1)', () => {
  it('link is the founder\'s; show reads each linked project through the read-only allowlist with the business key only', async () => {
    const v = fakeVibiz()
    const g = withBusiness(businessHost(v.exec))
    // an agent cannot link
    expect(code(await g.layer.call({ v: 1, command: ['business', 'link', 'vibiz'], args: { slug: 'acme-shop' } }, as(AGENT_A)))).toBe('forbidden')
    const linked = await g.layer.call({ v: 1, command: ['business', 'link', 'vibiz'], args: { slug: 'Acme-Shop', companyId: CO_A }, requestId: 'req_link_0001' }, as(FOUNDER_CLI))
    expect(code(linked)).toBe('ok')
    expect(result<{ slug: string; added: boolean }>(linked)).toMatchObject({ slug: 'acme-shop', added: true })
    // the agent of that business reads its own business, with the thelastapi parts
    const shown = result<{ id: string; projects: unknown[]; logins: { provider: string; uses: string }[]; vibiz: { slug: string; site: { url: string; resources: unknown[]; live: string | null }; payments: Record<string, unknown>; inbox: unknown; error: string | null }[] }>(
      await g.layer.call({ v: 1, command: ['business', 'show'] }, as(AGENT_A))
    )
    expect(shown.id).toBe(CO_A)
    expect(shown.projects).toEqual([{ id: 'repo_web', name: 'acme-web' }])
    expect(shown.logins).toEqual([{ provider: 'claude', uses: 'system' }, { provider: 'codex', uses: 'system' }])
    expect(shown.vibiz).toHaveLength(1)
    const p = shown.vibiz[0]!
    expect(p.error).toBeNull()
    expect(p.site).toMatchObject({ url: 'https://acme-shop.vibiz.app', resources: [{ type: 'hosting', status: 'ready' }, { type: 'database', status: 'ready' }] })
    expect(p.site.live).toContain('production ready')
    expect(p.payments).toMatchObject({ balance: { available: 1200 } })
    // a secret-looking field never comes back
    expect(p.payments.secret_key).toBe('[hidden]')
    expect(p.inbox).toEqual([{ address: 'hello@acme.com', unread: 3 }])
    // exactly the allowlist, with the business's own key and project, and nothing else of the Mac's env
    expect(v.seen.map((s) => s.argv.slice(1).join(' ')).sort()).toEqual(Object.values(VIBIZ_READS).map((a) => a.join(' ')).sort())
    for (const s of v.seen) {
      expect(s.env.VIBIZ_API_KEY).toBe('vz_sk_acme')
      expect(s.env.VIBIZ_PROJECT).toBe('acme-shop')
      expect(s.env.SECRET_OF_THE_MAC).toBeUndefined()
    }
    // cached: a second show within the minute runs nothing
    await g.layer.call({ v: 1, command: ['business', 'show'] }, as(AGENT_A))
    expect(v.seen).toHaveLength(3)
    // another business's agent sees its own (no links), never Acme's
    expect(code(await g.layer.call({ v: 1, command: ['business', 'show'], args: { companyId: CO_A } }, as(AGENT_B)))).toBe('not_found')
    expect(result<{ vibiz: unknown[] }>(await g.layer.call({ v: 1, command: ['business', 'show'] }, as(AGENT_B))).vibiz).toEqual([])
    // General may read any business by name
    expect(result<{ id: string }>(await g.layer.call({ v: 1, command: ['business', 'show'], args: { companyId: 'Acme' } }, as(GENERAL))).id).toBe(CO_A)
    // unlink, then it is gone
    expect(code(await g.layer.call({ v: 1, command: ['business', 'unlink', 'vibiz'], args: { slug: 'acme-shop', companyId: CO_A }, requestId: 'req_unlink_001' }, as(FOUNDER_CLI)))).toBe('ok')
    expect(result<{ vibiz: unknown[] }>(await g.layer.call({ v: 1, command: ['business', 'show'] }, as(AGENT_A))).vibiz).toEqual([])
  })

  it('a failing vibiz CLI is that project\'s error; the rest of business show still answers', async () => {
    const v = fakeVibiz({ payments: { code: 1, stdout: '', stderr: 'Error: this key cannot read payments (vz_sk_acme)' }, inbox: new Error('spawn vibiz ENOENT') })
    const host = businessHost(v.exec)
    const g = withBusiness(host)
    host.links.add(CO_A, 'acme-shop', 'founder/cli')
    const shown = result<{ name: string; vibiz: { site: unknown; payments: unknown; inbox: unknown; error: string }[] }>(await g.layer.call({ v: 1, command: ['business', 'show'], args: { companyId: CO_A } }, as(FOUNDER_CLI)))
    expect(shown.name).toBe('Acme')
    const p = shown.vibiz[0]!
    expect(p.site).toBeTruthy()
    expect(p.payments).toBeNull()
    expect(p.inbox).toBeNull()
    expect(p.error).toContain('payments:')
    expect(p.error).toContain('inbox: spawn vibiz ENOENT')
    // the key never shows in an error
    expect(p.error).not.toContain('vz_sk_acme')
  })

  it('a business with no VIBIZ_API_KEY says so and runs nothing', async () => {
    const v = fakeVibiz()
    const host = businessHost(v.exec, { [CO_A]: null })
    const g = withBusiness(host)
    host.links.add(CO_A, 'acme-shop', 'founder/cli')
    const shown = result<{ vibiz: { error: string }[] }>(await g.layer.call({ v: 1, command: ['business', 'show'], args: { companyId: CO_A } }, as(FOUNDER_CLI)))
    expect(shown.vibiz[0]!.error).toMatch(/no VIBIZ_API_KEY/)
    expect(v.seen).toHaveLength(0)
  })
})

d('business show degrades', () => {
  it('a part that cannot be read (agents with Departments off) is empty; the rest answers', async () => {
    const v = fakeVibiz()
    const host = businessHost(v.exec)
    host.agents = () => {
      throw new Error('Departments are experimental')
    }
    const g = withBusiness(host)
    const r = await g.layer.call({ v: 1, command: ['business', 'show'], args: { companyId: CO_A } }, as(FOUNDER_CLI))
    expect(code(r)).toBe('ok')
    expect(result<{ agents: unknown[]; projects: unknown[] }>(r)).toMatchObject({ agents: [], projects: [{ id: 'repo_web' }] })
  })
})

d('business logins (§12.2)', () => {
  it('login prepares the business folder (founder only); show then says which login each provider uses', async () => {
    const v = fakeVibiz()
    const host = businessHost(v.exec)
    const g = withBusiness(host)
    fs.mkdirSync(path.join(tmp, 'system', 'claude', 'skills'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'system', 'claude', 'settings.json'), '{}')
    expect(code(await g.layer.call({ v: 1, command: ['business', 'login'], args: { provider: 'claude' } }, as(AGENT_A)))).toBe('forbidden')
    const r = result<{ dir: string; env: Record<string, string>; argv: string[]; shared: string[]; alreadySignedIn: boolean }>(
      await g.layer.call({ v: 1, command: ['business', 'login'], args: { provider: 'claude', companyId: CO_A }, requestId: 'req_login_0001' }, as(FOUNDER_CLI))
    )
    expect(r.dir).toBe(path.join(tmp, 'companies', CO_A, 'accounts', 'claude'))
    expect(r.env).toEqual({ CLAUDE_CONFIG_DIR: r.dir })
    expect(r.argv).toEqual(['claude', 'auth', 'login'])
    expect(r.shared.sort()).toEqual(['settings.json', 'skills'])
    expect(r.alreadySignedIn).toBe(false)
    expect(fs.statSync(r.dir).mode & 0o777).toBe(0o700)
    // the folder alone is no login yet
    expect(host.logins!.envFor(CO_A, 'claude')).toEqual({})
    // signed in (what `claude auth login` writes there): spawns of Acme use it, Beta keeps the system one
    fs.writeFileSync(path.join(r.dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@acme.com' } }))
    expect(host.logins!.envFor(CO_A, 'claude')).toEqual({ CLAUDE_CONFIG_DIR: r.dir })
    expect(host.logins!.envFor(CO_B, 'claude')).toEqual({})
    expect(host.logins!.envFor(CO_A, 'codex')).toEqual({})
    expect(host.logins!.envFor(CO_A, 'shell')).toEqual({})
    const shown = result<{ logins: { provider: string; uses: string }[] }>(await g.layer.call({ v: 1, command: ['business', 'show'] }, as(AGENT_A)))
    expect(shown.logins).toEqual([{ provider: 'claude', uses: 'business' }, { provider: 'codex', uses: 'system' }])
    // and never a credential
    expect(JSON.stringify(shown)).not.toContain('a@acme.com')
    // logout is irreversible: --yes, then the folder goes
    expect(code(await g.layer.call({ v: 1, command: ['business', 'logout'], args: { provider: 'claude', companyId: CO_A }, requestId: 'req_logout_001' }, as(FOUNDER_CLI)))).toBe('confirm_required')
    expect(code(await g.layer.call({ v: 1, command: ['business', 'logout'], args: { provider: 'claude', companyId: CO_A }, requestId: 'req_logout_001', yes: true }, as(FOUNDER_CLI)))).toBe('ok')
    expect(fs.existsSync(r.dir)).toBe(false)
    expect(host.logins!.envFor(CO_A, 'claude')).toEqual({})
    // the system folder was never touched
    expect(fs.existsSync(path.join(tmp, 'system', 'claude', 'settings.json'))).toBe(true)
  })

  it('codex: auth.json is the login; CODEX_HOME is the business folder', () => {
    const l = new BusinessLogins({ companyDir: (id) => path.join(tmp, 'companies', id), systemDir: (p) => path.join(tmp, 'system', p) })
    const r = l.prepare(CO_A, 'codex')
    expect(r.argv).toEqual(['codex', 'login'])
    expect(l.envFor(CO_A, 'codex')).toEqual({})
    fs.writeFileSync(path.join(r.dir, 'auth.json'), '{"tokens":{}}')
    expect(l.envFor(CO_A, 'codex')).toEqual({ CODEX_HOME: r.dir })
    expect(l.state(CO_A)).toEqual([{ provider: 'claude', uses: 'system', prepared: false }, { provider: 'codex', uses: 'business', prepared: true }])
  })

  it('an unknown business never fails a spawn (the system login)', () => {
    const l = new BusinessLogins({
      companyDir: () => {
        throw new Error('no such company')
      }
    })
    expect(l.envFor('co_nope', 'claude')).toEqual({})
    expect(l.envFor(null, 'claude')).toEqual({})
  })
})

d('people and person_id (§12.3)', () => {
  it('every audit, approval, request and token row says person_id founder', async () => {
    const f = makeFixture({ people: true })
    f.tokens.mintForOwner('s_agenta')
    f.tokens.mintDevice('ana@mac')
    await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('One') }, requestId: 'req_people_001' }, as(AGENT_A))
    // an irreversible command from an agent: an approval
    const w = await f.layer.call({ v: 1, command: ['task', 'work', 'remove'], args: { id: 'wt_none' }, requestId: 'req_people_002' }, as(AGENT_A))
    void w
    await f.layer.call({ v: 1, command: ['business', 'list'] }, as(FOUNDER_CLI))
    for (const t of ['cmd_audit', 'cmd_requests', 'cmd_tokens', 'cmd_approvals']) {
      const rows = f.db.prepare(`SELECT person_id AS p FROM ${t}`).all() as { p: string }[]
      if (t !== 'cmd_approvals') expect(rows.length, t).toBeGreaterThan(0)
      for (const r of rows) expect(r.p, t).toBe('founder')
    }
    expect((f.db.prepare('SELECT id, role, company_ids FROM people').all() as unknown[])).toEqual([{ id: 'founder', role: 'founder', company_ids: null }])
    expect(result<{ items: { id: string }[] }>(await f.layer.call({ v: 1, command: ['app', 'people', 'list'] }, as(FOUNDER_CLI))).items.map((p) => p.id)).toEqual(['founder'])
  })

  it('a caller acting for another person reaches only that person\'s businesses (scope checks take person and caller)', async () => {
    const f = makeFixture({ people: true })
    row(f.db, 'people', { id: 'pe_ana', name: 'Ana', role: 'member', company_ids: JSON.stringify([CO_A]), created_at: '2026-12-01T00:00:00.000Z' })
    const anaInA: Caller = { ...AGENT_A, personId: 'pe_ana' }
    const anaInB: Caller = { ...AGENT_B, personId: 'pe_ana' }
    expect(code(await f.layer.call({ v: 1, command: ['task', 'list'] }, as(anaInA)))).toBe('ok')
    expect(code(await f.layer.call({ v: 1, command: ['task', 'list'] }, as(anaInB)))).toBe('not_found')
    // a person Principia does not know reaches nothing
    expect(code(await f.layer.call({ v: 1, command: ['task', 'list'] }, as({ ...AGENT_A, personId: 'pe_ghost' })))).toBe('forbidden')
    // the founder still reaches both
    expect(code(await f.layer.call({ v: 1, command: ['task', 'list'] }, as(AGENT_B)))).toBe('ok')
  })
})

d('the founder\'s own terminal (§12.4)', () => {
  it('login: the code, approve, the token works as the founder; the wrong secret or another process cannot collect it', async () => {
    const f = makeFixture({ people: true })
    const pairing = new Pairing({ tokens: f.tokens, refuse: async (pid) => (pid === 666 ? 'it runs inside a Principia session' : null), now: () => f.clock.now })
    const start = await pairOverSocket(pairing, 'start', { args: { label: 'ana@mac (ttys001)' } }, 4242)
    expect(start.ok).toBe(true)
    const s = result<{ pairingId: string; code: string; secret: string }>(start)
    expect(s.code).toMatch(/^\d{4}$/)
    expect(pairing.pending().map((p) => ({ id: p.id, code: p.code, label: p.label }))).toEqual([{ id: s.pairingId, code: s.code, label: 'ana@mac (ttys001)' }])
    // the wrong code does not approve
    expect(() => pairing.approve(s.pairingId, '0000' === s.code ? '1111' : '0000', 'mac')).toThrow(/code does not match/)
    // nobody else collects it: a wrong secret is not found, another process is refused
    expect(code(await pairOverSocket(pairing, 'wait', { args: { pairingId: s.pairingId, secret: 'nope' } }, 4242))).toBe('not_found')
    expect(code(await pairOverSocket(pairing, 'wait', { args: { pairingId: s.pairingId, secret: s.secret } }, 4243))).toBe('peer_refused')
    const waiting = pairOverSocket(pairing, 'wait', { args: { pairingId: s.pairingId, secret: s.secret } }, 4242)
    pairing.approve(s.pairingId, s.code, 'mac')
    const got = await waiting
    expect(code(got)).toBe('ok')
    const tok = result<{ token: string; tokenId: string }>(got)
    expect(tok.token).toMatch(/^pct_/)
    // collected once only
    expect(code(await pairOverSocket(pairing, 'wait', { args: { pairingId: s.pairingId, secret: s.secret } }, 4242))).toBe('conflict')
    // the token is the founder's from the CLI: business list works with the founder's scope
    const list = await f.layer.call({ v: 1, command: ['business', 'list'] }, { kind: 'socket', token: tok.token })
    expect(code(list)).toBe('ok')
    expect(list.meta.caller).toBe('founder/cli')
    // a founder-only command too
    expect(code(await f.layer.call({ v: 1, command: ['app', 'people', 'list'] }, { kind: 'socket', token: tok.token }))).toBe('ok')
    // the row: no owner, person founder, depth 0, a 30-day sliding expiry, the label
    const r = f.db.prepare('SELECT owner_id, person_id, depth, label, sliding_ms FROM cmd_tokens WHERE id = ?').get(tok.tokenId)
    expect(r).toEqual({ owner_id: null, person_id: 'founder', depth: 0, label: 'ana@mac (ttys001)', sliding_ms: DEVICE_SLIDING_MS })
    // no 12 h idle cap: two days unused, it still works, and each use slides its expiry
    f.clock.now += 2 * TOKEN_IDLE_MS * 2
    expect(code(await f.layer.call({ v: 1, command: ['business', 'list'] }, { kind: 'socket', token: tok.token }))).toBe('ok')
    const exp = (f.db.prepare('SELECT expires_at AS e FROM cmd_tokens WHERE id = ?').get(tok.tokenId) as { e: string }).e
    expect(Date.parse(exp)).toBe(f.clock.now + DEVICE_SLIDING_MS)
    // 31 days unused: gone
    f.clock.now += 31 * 86400_000
    expect(code(await f.layer.call({ v: 1, command: ['business', 'list'] }, { kind: 'socket', token: tok.token }))).toBe('token_expired')
  })

  it('a process inside a Principia session cannot even ask to pair', async () => {
    const f = makeFixture()
    const pairing = new Pairing({ tokens: f.tokens, refuse: async (pid) => (pid === 666 ? 'it runs inside a Principia session' : null) })
    const r = await pairOverSocket(pairing, 'start', { args: {} }, 666)
    expect(code(r)).toBe('peer_refused')
    expect(exitCodeOf(r)).toBe(5)
    expect(pairing.pending()).toEqual([])
    // an unknown peer (the kernel could not say) is refused too
    expect(code(await pairOverSocket(pairing, 'start', { args: {} }, null))).toBe('peer_refused')
  })

  it('the Mac card decides: deny says no, no answer expires, approve from a paired terminal needs the code', async () => {
    const f = makeFixture({ people: true })
    const answers: ('approve' | 'deny' | null)[] = ['deny']
    const shown: string[] = []
    const pairing = new Pairing({
      tokens: f.tokens,
      refuse: async () => null,
      now: () => f.clock.now,
      ttlMs: 1000,
      confirm: async (r) => {
        shown.push(r.code)
        return answers.shift() ?? null
      }
    })
    const a = result<{ pairingId: string; code: string; secret: string }>(await pairOverSocket(pairing, 'start', { args: {} }, 1))
    expect(shown).toEqual([a.code])
    const denied = await pairOverSocket(pairing, 'wait', { args: { pairingId: a.pairingId, secret: a.secret } }, 1)
    expect(code(denied)).toBe('approval_denied')
    expect(exitCodeOf(denied)).toBe(8)
    // nobody answers: expired, nothing minted
    const b = result<{ pairingId: string; secret: string }>(await pairOverSocket(pairing, 'start', { args: {} }, 1))
    const waiting = pairOverSocket(pairing, 'wait', { args: { pairingId: b.pairingId, secret: b.secret } }, 1)
    f.clock.now += 2000
    const expired = await waiting
    expect(code(expired)).toBe('approval_expired')
    expect((f.db.prepare('SELECT COUNT(*) AS n FROM cmd_tokens WHERE sliding_ms IS NOT NULL').get() as { n: number }).n).toBe(0)
  })

  it('app cli-devices approve (a paired terminal approves another with its code); list, revoke and logout end tokens', async () => {
    let pairing!: Pairing
    const g = makeFixture({
      people: true,
      cliDevices: ({ tokens }) => {
        pairing ??= new Pairing({ tokens, refuse: async () => null })
        return { tokens, pairing, cliTarget: () => null }
      }
    })
    const first = g.tokens.mintDevice('first terminal')
    // the composite makes the pairing on first use
    await g.layer.call({ v: 1, command: ['app', 'cli-devices', 'pending'] }, { kind: 'socket', token: first.token })
    const s = result<{ pairingId: string; code: string; secret: string }>(await pairOverSocket(pairing, 'start', { args: { label: 'second' } }, 7))
    const pend = result<{ items: { id: string; code: string }[] }>(await g.layer.call({ v: 1, command: ['app', 'cli-devices', 'pending'] }, { kind: 'socket', token: first.token }))
    expect(pend.items.map((p) => p.id)).toEqual([s.pairingId])
    // §12.4: from a paired terminal it is confirmed on the Mac or the phone first (the token file is readable by agents)
    const onMac = async (args: Record<string, unknown>, requestId: string): Promise<CallResult> => {
      const w = await g.layer.call({ v: 1, command: ['app', 'cli-devices', 'approve'], args, requestId, wait: 0 }, { kind: 'socket', token: first.token })
      expect(code(w)).toBe('waiting_for_you')
      const ap = (w as { approval: { id: string; kind: string } }).approval
      expect(ap.kind).toBe('terminal')
      return (await g.approvals.decide(ap.id, 'approve', 'ui')).outcome!
    }
    expect(code(await onMac({ id: s.pairingId, code: 'xxxx' }, 'req_pairapp_01'))).toBe('bad_request')
    expect(code(await onMac({ id: s.pairingId, code: s.code }, 'req_pairapp_02'))).toBe('ok')
    const second = result<{ token: string; tokenId: string }>(await pairOverSocket(pairing, 'wait', { args: { pairingId: s.pairingId, secret: s.secret } }, 7))
    const list = result<{ items: { id: string; label: string; revokedAt: string | null }[] }>(await g.layer.call({ v: 1, command: ['app', 'cli-devices', 'list'] }, { kind: 'socket', token: second.token }))
    expect(list.items.map((d) => d.label).sort()).toEqual(['first terminal', 'second'])
    // an agent never sees or reaches these
    expect(refusal(byPath('app cli-devices list')!, AGENT_A)).toBeTruthy()
    // revoke the first from the second (§3.3: a write from a paired terminal, confirmed on the Mac); logout the second
    const confirmed = async (args: Record<string, unknown>, requestId: string): Promise<CallResult> => {
      const w = await g.layer.call({ v: 1, command: ['app', 'cli-devices', 'revoke'], args, requestId, wait: 0 }, { kind: 'socket', token: second.token })
      expect(code(w)).toBe('waiting_for_you')
      return (await g.approvals.decide((w as { approval: { id: string } }).approval.id, 'approve', 'ui')).outcome!
    }
    expect(code(await confirmed({ id: first.id }, 'req_revoke_001'))).toBe('ok')
    expect(code(await g.layer.call({ v: 1, command: ['business', 'list'] }, { kind: 'socket', token: first.token }))).toBe('token_expired')
    // a session token is not a paired terminal: revoke refuses it
    const sess = g.tokens.mintForOwner('s_agenta')
    expect(code(await confirmed({ id: sess.id }, 'req_revoke_002'))).toBe('not_found')
    expect(code(await g.layer.call({ v: 1, command: ['logout'], requestId: 'req_logout_0001' }, { kind: 'socket', token: second.token }))).toBe('ok')
    expect(code(await g.layer.call({ v: 1, command: ['business', 'list'] }, { kind: 'socket', token: second.token }))).toBe('token_expired')
  })

  it('app cli install links the principia command into a folder, uninstall removes only its own link', async () => {
    const target = path.join(tmp, 'Principia.app', 'Contents', 'Resources', 'bin', 'principia')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, '#!/bin/sh\n')
    const g = makeFixture({ cliDevices: ({ tokens }) => ({ tokens, pairing: null, cliTarget: () => target, home: tmp, pathEnv: () => '/usr/bin' }) })
    const r = result<{ link: string; onPath: boolean; hint?: string; changed: boolean }>(await g.layer.call({ v: 1, command: ['app', 'cli', 'install'], requestId: 'req_install_01' }, as(FOUNDER_CLI)))
    expect(r.link).toBe(path.join(tmp, '.local', 'bin', 'principia'))
    expect(fs.readlinkSync(r.link)).toBe(target)
    expect(r.onPath).toBe(false)
    expect(r.hint).toContain('export PATH')
    // again: nothing changes
    expect(result<{ changed: boolean }>(await g.layer.call({ v: 1, command: ['app', 'cli', 'install'], requestId: 'req_install_02' }, as(FOUNDER_CLI))).changed).toBe(false)
    // a file of the founder's own there is never replaced
    const other = path.join(tmp, 'other')
    fs.mkdirSync(other)
    fs.writeFileSync(path.join(other, 'principia'), 'mine')
    expect(code(await g.layer.call({ v: 1, command: ['app', 'cli', 'install'], args: { dir: other }, requestId: 'req_install_03' }, as(FOUNDER_CLI)))).toBe('conflict')
    expect(code(await g.layer.call({ v: 1, command: ['app', 'cli', 'uninstall'], requestId: 'req_uninst_001' }, as(FOUNDER_CLI)))).toBe('ok')
    expect(fs.existsSync(r.link)).toBe(false)
  })
})
