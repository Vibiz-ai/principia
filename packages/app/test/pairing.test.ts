import { newId } from '@principia/protocol'
import { describe, expect, it } from 'vitest'
import { toB64u, utf8 } from '../src/lib/b64u.ts'
import { generateDeviceKeys } from '../src/lib/crypto.ts'
import { pairCompleteArgs, parsePairingLink, PairingError } from '../src/lib/pairing.ts'
import { makePresenceProof, needsPresence } from '../src/lib/presence.ts'
import { verifyText } from '../src/lib/crypto.ts'
import { presenceSigningString, COMMANDS } from '@principia/protocol'
import { approval } from './helpers.ts'

const NOW = Date.parse('2026-12-18T09:00:00.000Z')
const qr = {
  v: 1,
  serverId: 'srv-abc',
  serverName: 'principia VM',
  serverSignPublicKey: 'A'.repeat(43),
  serverBoxPublicKey: 'B'.repeat(43),
  relayUrl: 'wss://relay.example',
  tailnetUrl: 'http://principia.tail1234.ts.net:7433',
  pairingId: newId('pairing'),
  secret: 'S'.repeat(43),
  expiresAt: '2026-12-18T09:05:00.000Z',
}
const encode = (o: unknown) => toB64u(utf8(JSON.stringify(o)))

describe('pairing link', () => {
  it('parses the principia:// link, an https link and the bare payload', () => {
    const d = encode(qr)
    expect(parsePairingLink(`principia://pair?d=${d}`, NOW).serverId).toBe('srv-abc')
    expect(parsePairingLink(`https://x.example/pair?v=1&d=${d}`, NOW).pairingId).toBe(qr.pairingId)
    expect(parsePairingLink(`  ${d}\n`, NOW).tailnetUrl).toBe(qr.tailnetUrl)
  })
  it('refuses expired, damaged, foreign and addressless codes', () => {
    expect(() => parsePairingLink(`principia://pair?d=${encode(qr)}`, Date.parse(qr.expiresAt))).toThrow(/expired/)
    expect(() => parsePairingLink('principia://pair?d=%%%', NOW)).toThrow(PairingError)
    expect(() => parsePairingLink('https://example.com', NOW)).toThrow(/not a Principia/)
    expect(() => parsePairingLink(encode({ ...qr, v: 2 }), NOW)).toThrow(/version/)
    expect(() => parsePairingLink(encode({ ...qr, relayUrl: null, tailnetUrl: null }), NOW)).toThrow(/address/)
  })
  it('builds device.pair.complete args the registry accepts', () => {
    const keys = generateDeviceKeys()
    const args = pairCompleteArgs(parsePairingLink(encode(qr), NOW), keys, "Lautaro's iPhone", 'ios')
    const spec = COMMANDS.find((c) => c.name === 'device.pair.complete')!
    expect(spec.args.safeParse(args).success).toBe(true)
    expect(args.signPublicKey).toBe(toB64u(keys.sign.publicKey))
  })
})

describe('presence proof', () => {
  it('signs the contract string for one decision', () => {
    const keys = generateDeviceKeys()
    const a = approval({ risky: true })
    const deviceId = newId('device')
    const proof = makePresenceProof({ deviceId, approvalId: a.id, decision: 'approve', signSecret: keys.sign.secret, at: '2026-12-18T09:01:00.000Z' })
    const pub = toB64u(keys.sign.publicKey)
    expect(verifyText(presenceSigningString(a.id, 'approve', proof.at), proof.signature, pub)).toBe(true)
    expect(verifyText(presenceSigningString(a.id, 'deny', proof.at), proof.signature, pub)).toBe(false)
    const decide = COMMANDS.find((c) => c.name === 'approval.decide')!
    expect(decide.args.safeParse({ approvalId: a.id, decision: 'approve', presence: proof }).success).toBe(true)
  })
  it('is needed for risky approvals only', () => {
    expect(needsPresence(approval({ risky: true }))).toBe(true)
    expect(needsPresence(approval({ kind: 'risky_action' }))).toBe(true)
    expect(needsPresence(approval())).toBe(false)
  })
})
