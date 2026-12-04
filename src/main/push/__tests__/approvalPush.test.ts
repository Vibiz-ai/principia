/**
 * CLI-FIRST.md §13.4: one push when an approval card opens, a reminder at 80 % of its time, one outcome push that
 * replaces it, nothing but a title and the ask id, and nothing at all with no cloud or no phone.
 */
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { ApprovalPush, approvalTitle, outcomeTitle, PhonePushTokens, pushKindOf, type ApprovalEvent, type PushRelay } from '../approvalPush'
import type { PushSendRequest } from '../../../shared/cloud'
import { apnsPayload, PushSendSchema, relayPush, type PushSender } from '../../../cloud/control/push'
import { openDatabase } from '../../db'

let nativeOk = true
try {
  new Database(':memory:').close()
} catch {
  nativeOk = false
}

const T0 = Date.parse('2026-12-04T10:00:00.000Z')
const TOKEN = 'ab'.repeat(32)
const ev = (over: Partial<ApprovalEvent> = {}): ApprovalEvent => ({
  id: 'apr_1',
  kind: 'delete',
  status: 'pending',
  askId: 'ask_1',
  createdAt: new Date(T0).toISOString(),
  expiresAt: new Date(T0 + 30 * 60_000).toISOString(),
  ...over
})

function rig(o: { relay?: boolean; targets?: number } = {}) {
  const sent: PushSendRequest[] = []
  const forgot: string[] = []
  const timers: { fn: () => void; ms: number; canceled: boolean }[] = []
  const clock = { now: T0 }
  const relay: PushRelay = { send: async (p) => (sent.push(p), p.token === 'cd'.repeat(32) ? { sent: false, reason: 'Unregistered', unregistered: true } : { sent: true }) }
  const push = new ApprovalPush({
    tokens: {
      targets: () => [{ deviceId: 'dev_1', token: TOKEN, environment: 'production' as const }, { deviceId: 'dev_2', token: 'cd'.repeat(32), environment: 'sandbox' as const }].slice(0, o.targets ?? 1),
      forget: (t) => void forgot.push(t)
    },
    relay: () => (o.relay === false ? null : relay),
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const t = { fn, ms, canceled: false }
      timers.push(t)
      return { cancel: () => void (t.canceled = true) }
    }
  })
  return { push, sent, forgot, timers, clock }
}

describe('ApprovalPush', () => {
  it('opens with one push: a title of the kind only and the ask id, collapsed by the approval', async () => {
    const r = rig()
    await r.push.onChanged(ev())
    await r.push.onChanged(ev()) // the same card again: no second push
    expect(r.sent).toEqual([{ title: 'Approval needed: a delete', askId: 'ask_1', collapseId: 'apr_1', kind: 'approval', token: TOKEN, environment: 'production' }])
  })

  it('reminds at 80 % when it had 10 minutes or more, then the outcome replaces it once', async () => {
    const r = rig()
    await r.push.onChanged(ev())
    expect(r.timers).toHaveLength(1)
    expect(r.timers[0]!.ms).toBe(24 * 60_000)
    r.clock.now = T0 + 24 * 60_000
    r.timers[0]!.fn()
    await new Promise((s) => setTimeout(s, 0))
    expect(r.sent[1]).toMatchObject({ title: 'Still waiting: a delete (6 min left)', kind: 'approval', collapseId: 'apr_1' })
    await r.push.onChanged(ev({ status: 'expired' }))
    await r.push.onChanged(ev({ status: 'expired' }))
    expect(r.sent.slice(2)).toEqual([expect.objectContaining({ title: 'Expired: nobody answered, nothing was done', kind: 'outcome', collapseId: 'apr_1' })])
  })

  it('a decided card cancels its reminder; a short card has none', async () => {
    const r = rig()
    await r.push.onChanged(ev())
    await r.push.onChanged(ev({ status: 'approved', decidedVia: 'phone' }))
    expect(r.timers[0]!.canceled).toBe(true)
    expect(r.sent[1]!.title).toBe('Approved on your phone: done')
    await r.push.onChanged(ev({ id: 'apr_2', expiresAt: new Date(T0 + 5 * 60_000).toISOString() }))
    expect(r.timers).toHaveLength(1)
  })

  it('no cloud linked, no ask, or no phone: nothing is sent', async () => {
    const r = rig({ relay: false })
    await r.push.onChanged(ev())
    expect(r.sent).toEqual([])
    const n = rig({ targets: 0 })
    await n.push.onChanged(ev())
    expect(n.sent).toEqual([])
    const a = rig()
    await a.push.onChanged(ev({ askId: null }))
    expect(a.sent).toEqual([])
  })

  it('a token APNs no longer knows is forgotten', async () => {
    const r = rig({ targets: 2 })
    await r.push.onChanged(ev())
    expect(r.sent).toHaveLength(2)
    expect(r.forgot).toEqual(['cd'.repeat(32)])
  })

  it('titles never carry work content', () => {
    expect(approvalTitle('money')).toBe('Approval needed: spending money')
    expect(outcomeTitle({ status: 'denied', decidedVia: 'cli' })).toBe('Denied in your terminal: nothing was done')
    expect(outcomeTitle({ status: 'failed', decidedVia: 'mac' })).toBe('Approved on your Mac, but it failed')
  })
})

;(nativeOk ? describe : describe.skip)('PhonePushTokens', () => {
  it('only paired, live phones with a token are targets', () => {
    const db = openDatabase(':memory:')
    const ins = db.prepare('INSERT INTO phone_devices (id, name, token_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)')
    const cols = (db.prepare('PRAGMA table_info(phone_devices)').all() as { name: string; notnull: number; dflt_value: unknown }[]).filter((c) => c.notnull && c.dflt_value === null).map((c) => c.name)
    expect(cols.every((c) => ['id', 'name', 'token_hash', 'created_at', 'expires_at'].includes(c))).toBe(true)
    ins.run('dev_live', 'iPhone', 'h1', '2026-12-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', null)
    ins.run('dev_revoked', 'Old', 'h2', '2026-12-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z')
    ins.run('dev_expired', 'Lost', 'h3', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', null)
    const t = new PhonePushTokens(db, () => T0)
    expect(t.set('dev_live', TOKEN, 'sandbox')).toBe(true)
    expect(t.set('dev_revoked', TOKEN)).toBe(false)
    t.set('dev_expired', 'ef'.repeat(32))
    expect(t.targets()).toEqual([{ deviceId: 'dev_live', token: TOKEN, environment: 'sandbox' }])
    t.forget(TOKEN)
    expect(t.targets()).toEqual([])
    db.close()
  })
})

describe('§5: money, a customer email, a public post are never approved from a notification', () => {
  it('their push is a review (no Approve action), the reminder too; other kinds keep Approve', async () => {
    expect(pushKindOf('money')).toBe('review')
    expect(pushKindOf('customer_email')).toBe('review')
    expect(pushKindOf('public_post')).toBe('review')
    expect(pushKindOf('delete')).toBe('approval')
    for (const kind of ['money', 'customer_email', 'public_post'] as const) {
      const r = rig()
      await r.push.onChanged(ev({ kind, id: `apr_${kind}` }))
      r.clock.now = T0 + 24 * 60_000
      r.timers[0]!.fn()
      await Promise.resolve()
      expect(r.sent.map((p) => p.kind)).toEqual(['review', 'review'])
      const payload = apnsPayload(r.sent[0]!)
      expect(payload).toMatchObject({ aps: { category: 'PRINCIPIA_REVIEW' } })
      expect(JSON.stringify(payload)).not.toContain('PRINCIPIA_APPROVAL')
    }
  })
  it('a cloud that does not know review yet gets a plain notification (no actions), never an approval', async () => {
    const sent: PushSendRequest[] = []
    const push = new ApprovalPush({
      tokens: { targets: () => [{ deviceId: 'dev_1', token: TOKEN, environment: 'production' as const }], forget: () => undefined },
      relay: () => ({
        send: async (p) => {
          if (p.kind === 'review') throw new Error('bad_request: kind')
          sent.push(p)
          return { sent: true }
        }
      }),
      now: () => T0,
      setTimer: () => ({ cancel: () => undefined })
    })
    await push.onChanged(ev({ kind: 'money' }))
    expect(sent.map((p) => p.kind)).toEqual(['outcome'])
  })
  it('the relay takes review and sends it at high priority with the review category', async () => {
    const seen: PushSendRequest[] = []
    const sender: PushSender = { send: async (p) => (seen.push(p), { sent: true }) }
    const review = { token: TOKEN, environment: 'production', title: 'Approval needed: spending money', askId: 'ask_1', collapseId: 'apr_1', kind: 'review' }
    expect(await relayPush(sender, review)).toEqual({ sent: true })
    expect(apnsPayload(review as PushSendRequest)).toEqual({ aps: { alert: { title: 'Approval needed: spending money' }, sound: 'default', category: 'PRINCIPIA_REVIEW', 'thread-id': 'principia-approvals' }, askId: 'ask_1' })
  })
})

describe('the cloud push relay (POST /v1/push)', () => {
  const ok = { token: TOKEN, environment: 'production', title: 'Approval needed: a delete', askId: 'ask_1', collapseId: 'apr_1', kind: 'approval' }
  it('the payload is the title, the ask id and the category: nothing else', () => {
    expect(apnsPayload(ok as PushSendRequest)).toEqual({ aps: { alert: { title: 'Approval needed: a delete' }, sound: 'default', category: 'PRINCIPIA_APPROVAL', 'thread-id': 'principia-approvals' }, askId: 'ask_1' })
    expect(JSON.stringify(apnsPayload({ ...ok, kind: 'outcome' } as PushSendRequest))).not.toContain('category')
  })
  it('refuses any other field, a bad token or ask id; says when push is not set up', async () => {
    const seen: PushSendRequest[] = []
    const sender: PushSender = { send: async (p) => (seen.push(p), { sent: true }) }
    await expect(relayPush(sender, { ...ok, body: 'the customer email text' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(relayPush(sender, { ...ok, token: 'nope' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(relayPush(sender, { ...ok, askId: 'task_1' })).rejects.toMatchObject({ code: 'bad_request' })
    expect(seen).toEqual([])
    expect(await relayPush(sender, ok)).toEqual({ sent: true })
    expect(seen).toEqual([ok])
    expect(await relayPush(null, ok)).toEqual({ sent: false, reason: 'push_not_configured' })
    expect(PushSendSchema.safeParse({ ...ok, title: 'x'.repeat(500) }).success).toBe(false)
  })
})
