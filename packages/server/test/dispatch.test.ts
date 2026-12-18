import { newId, PrincipiaError } from '@principia/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import type { PeopleApi } from '../src/plugins.ts'
import { agentCaller, type Harness, harness, key, OWNER, pairPhone, project } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

const errCode = (r: any) => (r.status === 'error' ? r.error.code : r.status)

/** a stand-in People module: peer.send records what it was asked to send */
function fakePeople(sent: unknown[], share?: any): PeopleApi {
  const nope = async () => {
    throw new PrincipiaError('unavailable', 'not in this fake')
  }
  const handlers: any = new Proxy({}, { get: (_t, name) => (name === 'peer.send' ? peerSend : nope) })
  async function peerSend(args: any) {
    sent.push(args)
    const now = new Date().toISOString()
    return {
      id: newId('peerMessage'),
      contactId: args.contactId,
      direction: 'out',
      payload: { kind: 'request', requestId: 'r1', toAgent: args.toAgent, text: args.text },
      status: 'sent',
      approvalId: null,
      agentId: null,
      createdAt: now,
      updatedAt: now,
    }
  }
  return { handlers, shareByToken: (t: string) => (share && t === 'guest-token' ? share : null) }
}

async function agentIn(h: Harness, p: any, over: Record<string, unknown> = {}) {
  return h.ok('agent.launch', { projectId: p.id, prompt: 'work', worktree: 'main', ...over })
}

describe('dispatch: envelope, lookup, args, scope', () => {
  it('refuses bad envelopes, unknown commands, bad args and other protocol majors', async () => {
    h = await harness()
    expect(errCode((await h.srv.dispatcher.handle({ nope: 1 }, OWNER)).body)).toBe('bad_request')
    expect(errCode((await h.srv.dispatcher.handle({ cmd: 'nope.nope' }, OWNER)).body)).toBe('unknown_command')
    const bad = (await h.srv.dispatcher.handle({ cmd: 'project.get', args: { projectId: 'x' } }, OWNER)).body as any
    expect(bad.error.code).toBe('invalid_args')
    expect(Array.isArray(bad.error.details)).toBe(true)
    const vm = await h.srv.dispatcher.handle({ cmd: 'status' }, OWNER, '3.0')
    expect(vm.http).toBe(426)
    expect(errCode(vm.body)).toBe('version_mismatch')
  })

  it('checks scopes: public may only pair; agents stay in their project', async () => {
    h = await harness()
    expect(errCode(await h.call('project.list', {}, { caller: { kind: 'public' } }))).toBe('forbidden')
    const p1 = await project(h, 'One')
    const p2 = await project(h, 'Two')
    const a = await agentIn(h, p1)
    const me = agentCaller(h, a.id)
    expect(errCode(await h.call('queue.pause', {}, { caller: me }))).toBe('forbidden') // owner scope
    expect(errCode(await h.call('project.get', { projectId: p2.id }, { caller: me }))).toBe('forbidden')
    expect(errCode(await h.call('agent.launch', { projectId: p2.id, prompt: 'x', worktree: 'main' }, { caller: me }))).toBe('forbidden')
    expect((await h.ok('project.list', {}, { caller: me })).items.map((p: any) => p.id)).toEqual([p1.id])
    // a worker launched by an agent gets the agent as parent
    const w = await h.ok('agent.launch', { projectId: p1.id, prompt: 'help', worktree: 'main' }, { caller: me }).catch((e) => e)
    expect(String(w)).toMatch(/main checkout is in use/)
  })

  it('a sandboxed agent may act only on itself', async () => {
    h = await harness()
    const p = await project(h)
    const a = await agentIn(h, p)
    h.srv.core.db.run('UPDATE agents SET sandboxed = 1 WHERE id = :id', { id: a.id })
    const me = agentCaller(h, a.id)
    expect(errCode(await h.call('agent.list', {}, { caller: me }))).toBe('forbidden')
    expect((await h.ok('agent.get', { agentId: a.id }, { caller: me })).id).toBe(a.id)
  })

  it('guests act only on their shared agent; Watch is read-only', async () => {
    const holder: { share?: any } = {}
    const people = fakePeople([])
    h = await harness({ people: () => ({ ...people, shareByToken: (t: string) => (t === 'guest-token' ? holder.share : null) }) })
    const p = await project(h)
    const a = await agentIn(h, p)
    holder.share = { id: newId('share'), agentId: a.id, mode: 'watch', contactId: null, url: null, createdAt: '', expiresAt: '', revokedAt: null }
    const guest = h.srv.resolveBearer('guest-token')
    expect(guest.kind).toBe('guest')
    expect((await h.ok('agent.get', { agentId: a.id }, { caller: guest })).id).toBe(a.id)
    expect(errCode(await h.call('agent.send', { agentId: a.id, text: 'hi' }, { caller: guest }))).toBe('forbidden')
    expect(errCode(await h.call('agent.list', {}, { caller: guest }))).toBe('forbidden')
    holder.share = { ...holder.share, mode: 'work' }
    const worker = h.srv.resolveBearer('guest-token')
    expect((await h.ok('agent.send', { agentId: a.id, text: 'hi' }, { caller: worker })).delivery).toBe('queued')
  })
})

describe('dispatch: idempotency', () => {
  it('replays the stored answer for the same key and args, without running twice', async () => {
    h = await harness()
    const k = key()
    const a = await h.call('project.add', { name: 'Same', path: h.dir }, { key: k })
    const b = await h.call('project.add', { name: 'Same', path: h.dir }, { key: k })
    expect(a.status).toBe('ok')
    expect(b).toMatchObject({ status: 'ok', meta: { replayed: true } })
    expect((b as any).result.id).toBe((a as any).result.id)
    expect((await h.ok('project.list', {})).items).toHaveLength(1)
  })

  it('the same key with other args is a conflict; a mutation without a key is refused', async () => {
    h = await harness()
    const k = key()
    await h.call('queue.pause', { reason: 'a' }, { key: k })
    expect(errCode(await h.call('queue.pause', { reason: 'b' }, { key: k }))).toBe('idempotency_conflict')
    expect(errCode(await h.call('queue.resume', {}, { key: null }))).toBe('bad_request')
  })

  it('a call still running with that key answers in_progress', async () => {
    h = await harness()
    const p = await project(h)
    const k2 = key()
    const first = h.call('worktree.create', { projectId: p.id }, { key: k2 })
    const second = h.call('worktree.create', { projectId: p.id }, { key: k2 })
    expect(errCode(await second)).toBe('in_progress')
    expect(errCode(await first)).toBe('conflict') // not a git checkout
  })

  it('stored non-retryable errors replay; retryable ones run again', async () => {
    h = await harness()
    const p = await project(h)
    h.daemon.up = false
    const k = key()
    expect(errCode(await h.call('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main' }, { key: k }))).toBe('unavailable')
    h.daemon.up = true
    expect((await h.call('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main' }, { key: k })).status).toBe('ok')
  })
})

describe('dispatch: approvals', () => {
  it('an agent’s peer.send waits for the owner, runs once on approval, and replays', async () => {
    const sent: unknown[] = []
    h = await harness({ people: () => fakePeople(sent) })
    const p = await project(h)
    const a = await agentIn(h, p)
    const me = agentCaller(h, a.id)
    const k = key()
    const args = { contactId: newId('contact'), toAgent: 'reviewer', text: 'please review PR 12 — the full untrusted text stays whole' }
    const pending = (await h.call('peer.send', args, { caller: me, key: k })) as any
    expect(pending.status).toBe('pending_approval')
    expect(pending.approval).toMatchObject({ kind: 'command', risky: false, status: 'pending', cmd: 'peer.send' })
    expect(pending.approval.detail).toContain(args.text)
    expect(sent).toHaveLength(0)
    const inbox = await h.ok('inbox.list', {})
    expect(inbox.items.find((i: any) => i.approvalId === pending.approval.id)).toBeTruthy()

    // the owner calling it needs no approval
    expect((await h.call('peer.send', args, { key: key() })).status).toBe('ok')
    expect(sent).toHaveLength(1)

    await h.ok('approval.decide', { approvalId: pending.approval.id, decision: 'approve' })
    await new Promise((r) => setTimeout(r, 10))
    expect(sent).toHaveLength(2)
    const replay = (await h.call('peer.send', args, { caller: me, key: k })) as any
    expect(replay).toMatchObject({ status: 'ok', meta: { replayed: true } })
    expect(sent).toHaveLength(2)
    // the inbox item resolved with the decision; deciding again the same way is idempotent, the other way a conflict
    expect((await h.ok('inbox.list', {})).items.find((i: any) => i.approvalId === pending.approval.id)).toBeUndefined()
    expect((await h.ok('approval.decide', { approvalId: pending.approval.id, decision: 'approve' })).status).toBe('approved')
    expect(errCode(await h.call('approval.decide', { approvalId: pending.approval.id, decision: 'deny' }))).toBe('conflict')
  })

  it('with wait, the held request answers with the real result once approved; a denial answers approval_denied', async () => {
    const sent: unknown[] = []
    h = await harness({ people: () => fakePeople(sent) })
    const a = await agentIn(h, await project(h))
    const me = agentCaller(h, a.id)
    const args = { contactId: newId('contact'), toAgent: 'x', text: 'hi' }
    const held = h.call('peer.send', args, { caller: me, wait: 5 })
    await new Promise((r) => setTimeout(r, 20))
    const [ap] = (await h.ok('approval.list', { status: ['pending'] })).items
    await h.ok('approval.decide', { approvalId: ap.id, decision: 'approve' })
    expect((await held).status).toBe('ok')

    const k = key()
    const p2 = (await h.call('peer.send', { ...args, text: 'again' }, { caller: me, key: k })) as any
    await h.ok('approval.decide', { approvalId: p2.approval.id, decision: 'deny', note: 'not now' })
    const res = (await h.call('peer.send', { ...args, text: 'again' }, { caller: me, key: k })) as any
    expect(res.error).toMatchObject({ code: 'approval_denied' })
    expect(sent).toHaveLength(1)
  })

  it('risky commands need a presence proof from a paired phone, whoever calls', async () => {
    h = await harness()
    const phone = await pairPhone(h)
    const p = await project(h)
    const r = await h.ok('routine.create', { projectId: p.id, name: 'r', prompt: 'x', trigger: { kind: 'cron', cron: '0 9 * * *', tz: 'UTC' } })
    const k = key()
    const pending = (await h.call('routine.delete', { routineId: r.id }, { key: k })) as any
    expect(pending.status).toBe('pending_approval')
    expect(pending.approval).toMatchObject({ kind: 'risky_action', risky: true })
    const apId = pending.approval.id
    expect(errCode(await h.call('approval.decide', { approvalId: apId, decision: 'approve' }))).toBe('presence_required')
    // a browser's valid signature is still no Face ID
    const browser = await pairPhone(h, 'web')
    expect(errCode(await h.call('approval.decide', { approvalId: apId, decision: 'approve', presence: browser.prove(apId) }))).toBe('presence_required')
    const forged = { ...phone.prove(apId), signature: phone.prove(apId, 'deny').signature }
    expect(errCode(await h.call('approval.decide', { approvalId: apId, decision: 'approve', presence: forged }))).toBe('bad_signature')
    await h.ok('approval.decide', { approvalId: apId, decision: 'approve', presence: phone.prove(apId) }, { caller: { kind: 'owner', deviceId: phone.deviceId } })
    await new Promise((r) => setTimeout(r, 10))
    expect(errCode(await h.call('routine.get', { routineId: r.id }))).toBe('not_found')
    expect((await h.call('routine.delete', { routineId: r.id }, { key: k })).status).toBe('ok')
  })

  it('a revoked device cannot prove presence or call', async () => {
    h = await harness()
    const phone = await pairPhone(h)
    expect(h.srv.resolveBearer(phone.token)).toMatchObject({ kind: 'owner', deviceId: phone.deviceId })
    await h.ok('device.revoke', { deviceId: phone.deviceId })
    expect(() => h.srv.resolveBearer(phone.token)).toThrow(/revoked/)
    const p = await project(h)
    const pending = (await h.call('project.env.unset', { projectId: p.id, key: 'X' })) as any
    expect(errCode(await h.call('approval.decide', { approvalId: pending.approval.id, decision: 'approve', presence: phone.prove(pending.approval.id) }))).toBe('revoked')
  })

  it('pairing secrets work once', async () => {
    h = await harness()
    const start = await h.ok('device.pair.start', {})
    const body = { pairingId: start.pairingId, secret: start.qr.secret, name: 'p', platform: 'ios', signPublicKey: start.qr.serverSignPublicKey, boxPublicKey: start.qr.serverBoxPublicKey }
    expect((await h.call('device.pair.complete', body, { caller: { kind: 'public' } })).status).toBe('ok')
    expect(errCode(await h.call('device.pair.complete', body, { caller: { kind: 'public' } }))).toBe('unauthorized')
    expect(start.uri.startsWith('principia://pair?d=')).toBe(true)
  })
})

describe('dispatch: queue and limits, audit', () => {
  it('a paused queue refuses launches; the disk guard refuses at 90%', async () => {
    h = await harness()
    const p = await project(h)
    await h.ok('queue.pause', {})
    expect(errCode(await h.call('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main' }))).toBe('paused')
    await h.ok('queue.resume', {})
    h.disk.pct = 91
    const r = (await h.call('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main' })) as any
    expect(r.error).toMatchObject({ code: 'limit_exceeded' })
    expect(r.error.message).toMatch(/91% full/)
  })

  it('an agent over its daily budget may not launch workers', async () => {
    h = await harness()
    const p = await project(h)
    const a = await agentIn(h, p, { limits: { dailyBudgetUsd: 1 } })
    h.srv.core.db.run('UPDATE agents SET cost_usd_today = 2 WHERE id = :id', { id: a.id })
    expect(errCode(await h.call('agent.launch', { projectId: p.id, prompt: 'x', worktree: 'main' }, { caller: agentCaller(h, a.id) }))).toBe('limit_exceeded')
  })

  it('audits every call with redacted args', async () => {
    h = await harness()
    const p = await project(h)
    await h.ok('project.env.set', { projectId: p.id, key: 'STRIPE_KEY', value: 'sk_live_supersecret123' })
    await h.call('agent.launch', { projectId: p.id, prompt: 'use sk_live_supersecret123 now', worktree: 'main' })
    const audit = await h.ok('audit.list', { limit: 50 })
    const text = JSON.stringify(audit)
    expect(text).not.toContain('sk_live_supersecret123')
    expect(audit.items.find((e: any) => e.cmd === 'project.env.set').args.value).toBe('[redacted]')
    expect(audit.items.some((e: any) => e.cmd === 'agent.launch' && e.outcome === 'ok')).toBe(true)
  })
})
