/** CLI-FIRST.md §13.1 acceptance 3: tokens die with their owner and when idle; children never widen; hashes only. */
import { COMMAND_SCHEMA_STRING } from '../../../shared/commands/version'
import { describe, expect, it } from 'vitest'
import { runInCall } from '../context'
import { narrowChild } from '../callers'
import { hashToken, TOKEN_IDLE_MS, Tokens } from '../tokens'
import { AGENT_A, CO_A, makeFixture, nativeOk } from './fixture'
import type { Caller } from '../../../shared/commands/types'

const d = nativeOk ? describe : describe.skip

d('session tokens (§3.2)', () => {
  it('resolve the owner\'s caller once and stop working when the owner ends', () => {
    const f = makeFixture()
    const { token } = f.tokens.mintForOwner('s_agenta')
    const info = f.tokens.verify(token)
    expect(info.caller).toMatchObject({ kind: 'agent', companyId: CO_A, sessionId: 's_agenta' })
    expect(info.depth).toBe(1)
    // the same owner gets the same token while it lives
    expect(f.tokens.mintForOwner('s_agenta').token).toBe(token)
    f.tokens.revokeOwner('s_agenta')
    expect(() => f.tokens.verify(token)).toThrow(/ended/)
    // a new token after the owner ends
    expect(f.tokens.mintForOwner('s_agenta').token).not.toBe(token)
  })

  it('stop working after 12 h unused (fake clock), not while used', () => {
    const f = makeFixture()
    const { token } = f.tokens.mintForOwner('s_agenta')
    f.clock.now += TOKEN_IDLE_MS - 60_000
    expect(f.tokens.verify(token).id).toBeTruthy()
    f.clock.now += TOKEN_IDLE_MS - 60_000
    expect(f.tokens.verify(token).id).toBeTruthy()
    f.clock.now += TOKEN_IDLE_MS + 1
    expect(() => f.tokens.verify(token)).toThrow(/12 hours/)
  })

  it('stores only the hash', () => {
    const f = makeFixture()
    const { token, id } = f.tokens.mintForOwner('s_agenta')
    const rows = f.db.prepare('SELECT * FROM cmd_tokens').all() as Record<string, unknown>[]
    expect(JSON.stringify(rows)).not.toContain(token)
    expect(rows.find((r) => r.id === id)!.hash).toBe(hashToken(token))
    expect(token.startsWith('pct_')).toBe(true)
  })

  it('a child token carries the parent depth + 1 and never a wider caller', () => {
    const f = makeFixture()
    const parent = f.tokens.mintForOwner('s_agenta')
    const p = f.tokens.verify(parent.token)
    // an agent of Acme starts a chat: the child is minted inside that call
    const child = runInCall({ caller: p.caller, command: 'chat start', requestId: null, depth: p.depth, tokenId: p.id, ownerId: 's_agenta', auditId: null }, () => f.tokens.mintForOwner('s_agentb'))
    // its owner is a Beta session: wider than Acme -> refused and revoked
    expect(() => f.tokens.verify(child.token)).toThrow(/more than/)
    const ok = runInCall({ caller: p.caller, command: 'chat start', requestId: null, depth: p.depth, tokenId: p.id, ownerId: 's_agenta', auditId: null }, () => f.tokens.mintForOwner('s_taska'))
    const c = f.tokens.verify(ok.token)
    expect(c.depth).toBe(2)
    expect(c.parentId).toBe(p.id)
    expect(c.caller).toMatchObject({ companyId: CO_A })
  })

  it('narrowChild: business callers stay in their business, Slack and task children keep their kind', () => {
    const general: Caller = { kind: 'general', sessionId: 's_g', personId: 'founder' }
    expect(narrowChild(AGENT_A, general)).toBeNull()
    expect(narrowChild(general, AGENT_A)).toEqual(AGENT_A)
    const slack: Caller = { kind: 'slack', companyId: CO_A, runId: 'r_1', sessionId: null, triggerId: null, personId: 'founder' }
    expect(narrowChild(slack, AGENT_A)?.kind).toBe('slack')
    const task: Caller = { kind: 'task', companyId: CO_A, taskId: 'task_parent', runId: null, stepId: null, personId: 'founder' }
    expect(narrowChild(task, AGENT_A)).toMatchObject({ kind: 'task', taskId: 'task_parent' })
  })

  it('tokens of an earlier run are revoked at startup; expired rows pruned', () => {
    const f = makeFixture()
    const { token } = f.tokens.mintForOwner('s_agenta')
    const t2 = new Tokens(f.db, { now: () => f.clock.now })
    expect(t2.revokeAllOwned()).toBe(1)
    expect(() => t2.verify(token)).toThrow()
  })

  it('CLI-FIRST.md §13.3: a session the daemon kept running keeps its token across the restart, and it still dies with it', () => {
    const f = makeFixture()
    const { token } = f.tokens.mintForOwner('s_agenta')
    const other = f.tokens.mintForOwner('s_agentb').token
    const t2 = new Tokens(f.db, { now: () => f.clock.now })
    expect(t2.revokeAllOwned(new Set(['s_agenta']))).toBe(1)
    expect(t2.verify(token).caller).toMatchObject({ kind: 'agent', sessionId: 's_agenta' })
    expect(() => t2.verify(other)).toThrow()
    t2.revokeOwner('s_agenta')
    expect(() => t2.verify(token)).toThrow(/ended/)
  })

  it('the env carries the token, socket and schema, never argv', () => {
    const f = makeFixture()
    const env = f.tokens.envFor('s_agenta', '/tmp/p.sock')
    expect(env.PRINCIPIA_TOKEN).toMatch(/^pct_/)
    expect(env.PRINCIPIA_SOCKET).toBe('/tmp/p.sock')
    expect(env.PRINCIPIA_SCHEMA).toBe(COMMAND_SCHEMA_STRING)
  })

  it('a socket call with the token acts as its owner', async () => {
    const f = makeFixture()
    const { token } = f.tokens.mintForOwner('s_agenta')
    f.handlers.set('tasks:get', () => ({ id: 'task_other' }))
    const r = await f.layer.call({ v: 1, command: ['task', 'show'], args: { id: 'task_other' } }, { kind: 'socket', token })
    expect(r.ok).toBe(true)
    expect(r.meta.caller).toBe('agent:co_acme/s_agenta')
    const none = await f.layer.call({ v: 1, command: ['task', 'show'], args: { id: 'task_other' } }, { kind: 'socket', token: null })
    expect(!none.ok && none.error.code).toBe('token_expired')
  })
})
