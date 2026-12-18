import { describe, expect, it } from 'vitest'
import { newId, PeerEnvelope, PeerPayload } from '@principia/protocol'
import {
  TunnelCipher,
  deriveTunnelKeys,
  generateBoxKeyPair,
  openEnvelope,
  sealEnvelope,
  signDetached,
  verifyDetached,
  verifyEnvelope,
  fromB64u,
  b64u,
} from '../src/crypto.ts'
import { identity } from './helpers.ts'

function pairedTunnel(opts: { wrongServerStatic?: boolean } = {}) {
  const deviceId = newId('device')
  const serverId = 'srv-test'
  const devStatic = generateBoxKeyPair()
  const srvStatic = generateBoxKeyPair()
  const ephC = generateBoxKeyPair()
  const ephS = generateBoxKeyPair()
  const common = { deviceId, serverId, ephC: ephC.publicKey, ephS: ephS.publicKey }
  const client = deriveTunnelKeys({
    ...common,
    role: 'client',
    myEph: ephC,
    myStatic: devStatic,
    theirStatic: opts.wrongServerStatic ? generateBoxKeyPair().publicKey : srvStatic.publicKey,
  })
  const server = deriveTunnelKeys({ ...common, role: 'server', myEph: ephS, myStatic: srvStatic, theirStatic: devStatic.publicKey })
  return { client, server }
}

describe('tunnel crypto (KK-like handshake + ChaCha20-Poly1305)', () => {
  it('both sides derive matching, direction-separated keys', () => {
    const { client, server } = pairedTunnel()
    expect(client.send.equals(server.recv)).toBe(true)
    expect(client.recv.equals(server.send)).toBe(true)
    expect(client.send.equals(client.recv)).toBe(false)
    expect(client.send.length).toBe(32)
  })

  it('round-trips frames both ways with counter nonces', () => {
    const { client, server } = pairedTunnel()
    const c = new TunnelCipher(client)
    const s = new TunnelCipher(server)
    for (let i = 0; i < 3; i++) expect(s.decrypt(c.encrypt(`hello ${i}`)).toString()).toBe(`hello ${i}`)
    expect(c.decrypt(s.encrypt('back')).toString()).toBe('back')
  })

  it('a peer that does not hold the paired static key cannot read frames', () => {
    const { client, server } = pairedTunnel({ wrongServerStatic: true })
    expect(() => new TunnelCipher(server).decrypt(new TunnelCipher(client).encrypt('secret'))).toThrow()
  })

  it('rejects tampered, replayed and reordered frames', () => {
    const { client, server } = pairedTunnel()
    const c = new TunnelCipher(client)
    const f0 = c.encrypt('zero')
    const f1 = c.encrypt('one')

    const tampered = fromB64u(f0)
    tampered[tampered.length - 1]! ^= 1
    expect(() => new TunnelCipher(server).decrypt(b64u(tampered))).toThrow()

    const s = new TunnelCipher(server)
    expect(() => s.decrypt(f1)).toThrow(/out of order/)
    expect(s.decrypt(f0).toString()).toBe('zero')
    expect(() => s.decrypt(f0)).toThrow(/out of order/)
    expect(s.decrypt(f1).toString()).toBe('one')
  })
})

describe('peer envelopes', () => {
  const payload: PeerPayload = { kind: 'request', requestId: 'r1', toAgent: 'builder', text: 'please run the tests' }

  it('seal -> schema-valid, signed envelope -> open by the recipient only', () => {
    const alice = identity()
    const bob = identity()
    const env = sealEnvelope({ from: alice, toSign: bob.sign.publicKey, toBox: bob.box.publicKey, payload })
    expect(PeerEnvelope.parse(env)).toEqual(env)
    expect(verifyEnvelope(env)).toBe(true)
    expect(env.ct).not.toContain(b64u(Buffer.from('please')))
    expect(openEnvelope(env, bob)).toEqual(payload)
    expect(() => openEnvelope(env, identity())).toThrow()
  })

  it('any change to a signed field breaks the signature', () => {
    const alice = identity()
    const bob = identity()
    const env = sealEnvelope({ from: alice, toSign: bob.sign.publicKey, toBox: bob.box.publicKey, payload })
    expect(verifyEnvelope({ ...env, at: new Date(0).toISOString() })).toBe(false)
    expect(verifyEnvelope({ ...env, to: identity().sign.publicKey })).toBe(false)
    expect(verifyEnvelope({ ...env, from: identity().sign.publicKey })).toBe(false)
    const ct = fromB64u(env.ct)
    ct[0]! ^= 1
    expect(verifyEnvelope({ ...env, ct: b64u(ct) })).toBe(false)
  })

  it('verifyDetached never throws on garbage', () => {
    const k = identity().sign
    const sig = signDetached('x', k)
    expect(verifyDetached('x', sig, k.publicKey)).toBe(true)
    expect(verifyDetached('x', 'not-a-sig', k.publicKey)).toBe(false)
    expect(verifyDetached('x', sig, 'short')).toBe(false)
  })
})
