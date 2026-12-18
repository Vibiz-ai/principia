import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAILBOX_MAX_ENVELOPE_BYTES, MAILBOX_RATE_PER_HOUR, type PeerEnvelope } from '@principia/protocol'
import { createRelayApp } from '../src/app.ts'
import { openEnvelope, sealEnvelope, signDetached, type PeerIdentityKeys } from '../src/crypto.ts'
import type { RelayStore } from '../src/store.ts'
import { BACKENDS, clock, identity, makeStore, signedCall } from './helpers.ts'

const DAY = 86_400_000

describe.each(BACKENDS)('mailbox on $name', ({ make }) => {
  let store: RelayStore
  let clk: ReturnType<typeof clock>
  let app: ReturnType<typeof createRelayApp>
  let alice: PeerIdentityKeys
  let bob: PeerIdentityKeys

  beforeEach(async () => {
    store = await makeStore(make)
    clk = clock()
    app = createRelayApp({ store, now: clk.now, push: async () => ({ ok: true }), cronSecret: 'cron-s3cret' })
    alice = identity()
    bob = identity()
  })
  afterEach(() => store.db.close())

  const envTo = (to: PeerIdentityKeys, from = alice, text = 'hi') =>
    sealEnvelope({ from, toSign: to.sign.publicKey, toBox: to.box.publicKey, payload: { kind: 'request', requestId: 'r', toAgent: 'a', text }, at: clk.iso() })
  const put = (env: PeerEnvelope, signer = alice) => signedCall(app, signer.sign, 'PUT', `/v1/mailbox/${env.to}`, env, { at: clk.iso() })
  const get = (who: PeerIdentityKeys, q = '') => signedCall(app, who.sign, 'GET', `/v1/mailbox/${who.sign.publicKey}${q}`, undefined, { at: clk.iso() })
  const ack = (who: PeerIdentityKeys, seqs: number[]) => signedCall(app, who.sign, 'POST', `/v1/mailbox/${who.sign.publicKey}/ack`, { seqs }, { at: clk.iso() })

  it('signs the query too: a request whose query differs from the signed one is refused', async () => {
    const at = clk.iso()
    const signed = signedCall(app, bob.sign, 'GET', `/v1/mailbox/${bob.sign.publicKey}?after=0`, undefined, { at })
    expect((await signed).status).toBe(200)
    // replay the same headers against another query: the relay must see a different target
    const { signRelayRequest } = await import('../src/crypto.ts')
    const auth = signRelayRequest(bob.sign, 'GET', `/v1/mailbox/${bob.sign.publicKey}?after=0`, '', at)
    const res = await app.request(`http://relay/v1/mailbox/${bob.sign.publicKey}?after=5`, {
      method: 'GET',
      headers: { 'x-principia-key': auth.key, 'x-principia-at': auth.at, 'x-principia-sig': auth.sig },
    })
    expect(res.status).toBe(401)
  })

  it('put -> get -> open -> ack, and acked envelopes are gone', async () => {
    const env = envTo(bob, alice, 'secret question')
    const r = await put(env)
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ ok: true, storedUntil: new Date(clk.now() + 7 * DAY).toISOString() })

    const g = await get(bob)
    expect(g.status).toBe(200)
    expect(g.json.next).toBeNull()
    expect(g.json.envelopes).toHaveLength(1)
    expect(openEnvelope(g.json.envelopes[0].envelope, bob)).toMatchObject({ text: 'secret question' })

    const a = await ack(bob, [g.json.envelopes[0].seq])
    expect(a.json).toEqual({ ok: true, acked: 1 })
    expect((await get(bob)).json.envelopes).toEqual([])
  })

  it('re-putting the same envelope id is idempotent', async () => {
    const env = envTo(bob)
    const first = await put(env)
    clk.advance(1000)
    const second = await put(env)
    expect(second.status).toBe(200)
    expect(second.json.storedUntil).toBe(first.json.storedUntil)
    expect((await get(bob)).json.envelopes).toHaveLength(1)
  })

  it('rejects an envelope whose signature does not verify', async () => {
    const env = envTo(bob)
    const forged = { ...env, ct: envTo(bob, alice, 'other').ct }
    const r = await put(forged)
    expect(r.status).toBe(401)
    expect(r.json.error.code).toBe('bad_signature')

    const wrongSigner = { ...env, sig: signDetached('whatever', identity().sign) }
    expect((await put(wrongSigner)).json.error.code).toBe('bad_signature')
    expect((await get(bob)).json.envelopes).toEqual([])
  })

  it('only the sender may put, only the recipient may read or ack', async () => {
    const env = envTo(bob)
    const mallory = identity()
    const byOther = await put(env, mallory)
    expect(byOther.status).toBe(403)

    expect((await put(env)).status).toBe(200)
    const peek = await signedCall(app, mallory.sign, 'GET', `/v1/mailbox/${bob.sign.publicKey}`, undefined, { at: clk.iso() })
    expect(peek.status).toBe(403)
    const ackOther = await signedCall(app, mallory.sign, 'POST', `/v1/mailbox/${bob.sign.publicKey}/ack`, { seqs: [1] }, { at: clk.iso() })
    expect(ackOther.status).toBe(403)

    const misrouted = await signedCall(app, alice.sign, 'PUT', `/v1/mailbox/${mallory.sign.publicKey}`, env, { at: clk.iso() })
    expect(misrouted.json.error.code).toBe('bad_request')
  })

  it('request auth: bad signature, stale clock and missing headers are refused', async () => {
    const env = envTo(bob)
    const badSig = await signedCall(app, alice.sign, 'PUT', `/v1/mailbox/${bob.sign.publicKey}`, env, {
      at: clk.iso(),
      tamper: (h) => (h['x-principia-sig'] = signDetached('nope', alice.sign)),
    })
    expect(badSig.json.error.code).toBe('bad_signature')
    const stale = await signedCall(app, alice.sign, 'PUT', `/v1/mailbox/${bob.sign.publicKey}`, env, { at: new Date(clk.now() - 61_000).toISOString() })
    expect(stale.json.error.code).toBe('unauthorized')
    const none = await app.request(`http://relay/v1/mailbox/${bob.sign.publicKey}`, { method: 'PUT', body: JSON.stringify(env) })
    expect(none.status).toBe(401)
  })

  it('refuses envelopes over the size cap', async () => {
    const big = envTo(bob, alice, 'x'.repeat(MAILBOX_MAX_ENVELOPE_BYTES))
    const r = await put(big)
    expect(r.status).toBe(413)
    expect(r.json.error.code).toBe('too_large')
  })

  it(`rate-limits ${MAILBOX_RATE_PER_HOUR}/h per sender->recipient pair`, async () => {
    for (let i = 0; i < MAILBOX_RATE_PER_HOUR; i++) expect((await put(envTo(bob))).status).toBe(200)
    const over = await put(envTo(bob))
    expect(over.status).toBe(429)
    expect(over.json.error.code).toBe('rate_limited')

    // acking does not reset the budget
    const page = (await get(bob)).json
    await ack(bob, page.envelopes.map((e: { seq: number }) => e.seq))
    expect((await put(envTo(bob))).status).toBe(429)

    // other pairs are unaffected
    const carol = identity()
    expect((await put(envTo(carol))).status).toBe(200)
    expect((await put(envTo(bob, carol), carol)).status).toBe(200)

    // an hour later the window has moved
    clk.advance(3_600_001)
    expect((await put(envTo(bob))).status).toBe(200)
  })

  it('pages with after/next', async () => {
    for (let i = 0; i < 5; i++) await put(envTo(bob, alice, `m${i}`))
    const p1 = await get(bob, '?limit=2')
    expect(p1.json.envelopes).toHaveLength(2)
    expect(p1.json.next).toBe(p1.json.envelopes[1].seq)
    const p2 = await get(bob, `?limit=2&after=${p1.json.next}`)
    const p3 = await get(bob, `?limit=2&after=${p2.json.next}`)
    expect(p3.json.envelopes).toHaveLength(1)
    expect(p3.json.next).toBeNull()
    const texts = [...p1.json.envelopes, ...p2.json.envelopes, ...p3.json.envelopes].map((e: { envelope: PeerEnvelope }) => (openEnvelope(e.envelope, bob) as { text: string }).text)
    expect(texts).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])
  })

  it('keeps envelopes 7 days: hidden at expiry, deleted by the purge cron', async () => {
    await put(envTo(bob))
    clk.advance(7 * DAY - 1000)
    expect((await get(bob)).json.envelopes).toHaveLength(1)
    clk.advance(1000)
    expect((await get(bob)).json.envelopes).toHaveLength(0)

    expect((await app.request('http://relay/v1/cron/purge')).status).toBe(401)
    const purged = await app.request('http://relay/v1/cron/purge', { headers: { authorization: 'Bearer cron-s3cret' } })
    expect(await purged.json()).toEqual({ ok: true, purged: 1 })
  })
})
