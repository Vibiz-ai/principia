import { chmodSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { envelopeSigningString, PeerEnvelope, relayAuthString, RELAY_AUTH_HEADERS } from '@principia/protocol'
import {
  b64u,
  fingerprint,
  fromB64u,
  identityIsConsistent,
  loadOrCreateIdentity,
  openEnvelope,
  publicIdentity,
  relayAuth,
  sealEnvelope,
  serverIdOf,
  sha256Hex,
  signDetached,
  verifyDetached,
  EnvelopeError,
} from './crypto.ts'
import { RelayMailbox } from './mailbox.ts'

const tmp = () => mkdtempSync(join(tmpdir(), 'people-crypto-'))
const ident = (name: string) => loadOrCreateIdentity(join(tmp(), 'id', 'identity.json'), { name, relayUrl: 'https://relay.test' })

describe('identity', () => {
  it('is generated once, stored 0600, and reloads the same keys', () => {
    const path = join(tmp(), 'state', 'identity.json')
    const a = loadOrCreateIdentity(path, { name: 'alice', relayUrl: null })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(fromB64u(a.sign.publicKey)).toHaveLength(32)
    expect(fromB64u(a.box.publicKey)).toHaveLength(32)
    const again = loadOrCreateIdentity(path, { name: 'alice2', relayUrl: 'https://r' })
    expect(again.sign).toEqual(a.sign)
    expect(again.box).toEqual(a.box)
    expect(again.serverId).toBe(serverIdOf(a.sign.publicKey))
    expect(again.serverId).toHaveLength(22)
    expect(JSON.parse(readFileSync(path, 'utf8')).name).toBe('alice')
  })

  it('tightens a too-open identity file back to 0600', () => {
    const path = join(tmp(), 'identity.json')
    loadOrCreateIdentity(path, { name: 'a', relayUrl: null })
    chmodSync(path, 0o644)
    loadOrCreateIdentity(path, { name: 'a', relayUrl: null })
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('public identity is consistent; a swapped key is not', () => {
    const a = ident('a')
    const b = ident('b')
    const pub = publicIdentity(a)
    expect(identityIsConsistent(pub)).toBe(true)
    expect(identityIsConsistent({ ...pub, signPublicKey: b.sign.publicKey })).toBe(false)
    expect(fingerprint(pub)).toMatch(/^([0-9a-f]{4} ){5}[0-9a-f]{4}$/)
    expect(fingerprint(pub)).not.toBe(fingerprint(publicIdentity(b)))
  })
})

describe('signatures', () => {
  it('verify, and reject tampering, wrong keys and garbage', () => {
    const a = ident('a')
    const b = ident('b')
    const sig = signDetached('hello', a.sign)
    expect(verifyDetached('hello', sig, a.sign.publicKey)).toBe(true)
    expect(verifyDetached('hellO', sig, a.sign.publicKey)).toBe(false)
    expect(verifyDetached('hello', sig, b.sign.publicKey)).toBe(false)
    expect(verifyDetached('hello', 'AAAA', a.sign.publicKey)).toBe(false)
    expect(verifyDetached('hello', sig, 'not-a-key')).toBe(false)
  })
})

describe('peer envelopes', () => {
  const payload = { kind: 'request' as const, requestId: 'r1', toAgent: 'helper', text: 'please summarize README' }

  it('round-trip, match the protocol schema, and hide the plaintext', () => {
    const a = ident('a')
    const b = ident('b')
    const env = sealEnvelope(a, publicIdentity(b), payload)
    expect(PeerEnvelope.safeParse(env).success).toBe(true)
    expect(env.from).toBe(a.sign.publicKey)
    expect(env.to).toBe(b.sign.publicKey)
    expect(Buffer.from(fromB64u(env.ct)).toString('utf8')).not.toContain('README')
    expect(verifyDetached(envelopeSigningString(env), env.sig, a.sign.publicKey)).toBe(true)
    expect(openEnvelope(env, b).payload).toEqual(payload)
  })

  it('reject: not for us, tampered field, tampered ciphertext, re-signed by someone else, stale, future', () => {
    const a = ident('a')
    const b = ident('b')
    const m = ident('mallory')
    const env = sealEnvelope(a, publicIdentity(b), payload)
    const reason = (raw: unknown, now?: number) => {
      try {
        openEnvelope(raw, b, now)
        return 'opened'
      } catch (e) {
        return (e as EnvelopeError).reason
      }
    }
    expect(() => openEnvelope(env, m)).toThrow(EnvelopeError)
    expect(reason({ ...env, at: new Date(Date.parse(env.at) + 1).toISOString() })).toBe('signature')
    const ct = fromB64u(env.ct)
    ct[0] = ct[0]! ^ 1
    expect(reason({ ...env, ct: b64u(ct) })).toBe('signature')
    // mallory re-signs a copy as herself: it opens, but as a message FROM mallory (the sender is whoever signed)
    const forged = { ...env, from: m.sign.publicKey }
    expect(reason({ ...forged, sig: signDetached(envelopeSigningString(forged), m.sign) })).toBe('opened')
    // a valid signature over a ciphertext mallory changed does not decrypt
    const bad = { ...env, from: m.sign.publicKey, ct: b64u(ct) }
    expect(reason({ ...bad, sig: signDetached(envelopeSigningString(bad), m.sign) })).toBe('decrypt')
    expect(reason(env, Date.parse(env.at) + 9 * 24 * 3600_000)).toBe('stale')
    expect(reason(env, Date.parse(env.at) - 10 * 60_000)).toBe('stale')
    expect(reason({ hello: 1 })).toBe('shape')
  })

  it('refuse a payload that is not a PeerPayload', () => {
    const a = ident('a')
    const b = ident('b')
    expect(() => sealEnvelope(a, publicIdentity(b), { kind: 'run_shell', cmd: 'rm -rf /' } as never)).toThrow()
  })
})

describe('relay auth', () => {
  it('signs method, path, time and body hash; the mailbox client sends those headers', async () => {
    const a = ident('a')
    const at = '2026-12-18T09:00:00.000Z'
    const h = relayAuth(a.sign, 'put', '/v1/mailbox/x', '{"a":1}', at)
    expect(verifyDetached(relayAuthString('PUT', '/v1/mailbox/x', at, sha256Hex('{"a":1}')), h.sig, a.sign.publicKey)).toBe(true)

    const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = []
    const mb = new RelayMailbox(a, async (url, init) => {
      calls.push({ url, ...init })
      return { ok: true, status: 200, text: async () => (init.method === 'GET' ? '{"envelopes":[{"seq":3,"envelope":{"x":1}},{"bad":1}],"next":null}' : '') }
    })
    const batch = await mb.fetch(2)
    expect(batch.envelopes).toEqual([{ seq: 3, envelope: { x: 1 } }])
    const get = calls[0]!
    expect(get.url).toBe(`https://relay.test/v1/mailbox/${a.sign.publicKey}?after=2`)
    const path = `/v1/mailbox/${a.sign.publicKey}?after=2`
    expect(verifyDetached(relayAuthString('GET', path, get.headers[RELAY_AUTH_HEADERS.at]!, sha256Hex('')), get.headers[RELAY_AUTH_HEADERS.sig]!, a.sign.publicKey)).toBe(true)
    await mb.ack([3])
    expect(calls[1]!.url).toBe(`https://relay.test/v1/mailbox/${a.sign.publicKey}/ack`)
    expect(JSON.parse(calls[1]!.body!)).toEqual({ seqs: [3] })
  })
})

