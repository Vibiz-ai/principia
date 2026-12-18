import { describe, expect, it } from 'vitest'
import { fromB64u, toB64u, utf8 } from '../src/lib/b64u.ts'
import { clientTunnelKeys, counterNonce, FrameCipher, generateBoxKeyPair, generateDeviceKeys, serverTunnelKeys, signText, verifyText } from '../src/lib/crypto.ts'

describe('base64url', () => {
  it('round-trips every length and matches the standard alphabet', () => {
    for (let n = 0; n < 40; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 0xff)
      const s = toB64u(bytes)
      expect(s).toBe(Buffer.from(bytes).toString('base64url'))
      expect([...fromB64u(s)]).toEqual([...bytes])
    }
  })
  it('rejects junk', () => {
    expect(() => fromB64u('ab+c')).toThrow()
    expect(() => fromB64u('a')).toThrow()
  })
})

describe('device keys', () => {
  it('make 43-char public keys and verifiable signatures', () => {
    const k = generateDeviceKeys()
    expect(toB64u(k.sign.publicKey)).toHaveLength(43)
    expect(toB64u(k.box.publicKey)).toHaveLength(43)
    const sig = signText('hello', k.sign.secret)
    expect(sig).toHaveLength(86)
    expect(verifyText('hello', sig, toB64u(k.sign.publicKey))).toBe(true)
    expect(verifyText('hellO', sig, toB64u(k.sign.publicKey))).toBe(false)
  })
})

describe('tunnel keys', () => {
  it('both sides derive the same two keys, and they differ per direction', () => {
    const phoneStatic = generateBoxKeyPair()
    const serverStatic = generateBoxKeyPair()
    const ephC = generateBoxKeyPair()
    const ephS = generateBoxKeyPair()
    const c = clientTunnelKeys({ deviceId: 'dev_X', serverId: 'srv', eph: ephC, serverEphPublic: ephS.publicKey, staticSecret: phoneStatic.secret, serverStaticPublic: serverStatic.publicKey })
    const s = serverTunnelKeys({ deviceId: 'dev_X', serverId: 'srv', eph: ephS, clientEphPublic: ephC.publicKey, staticSecret: serverStatic.secret, clientStaticPublic: phoneStatic.publicKey })
    expect(toB64u(c.c2s)).toBe(toB64u(s.c2s))
    expect(toB64u(c.s2c)).toBe(toB64u(s.s2c))
    expect(toB64u(c.c2s)).not.toBe(toB64u(c.s2c))
  })
  it('a different static key (an impostor phone) gives different keys', () => {
    const serverStatic = generateBoxKeyPair()
    const ephC = generateBoxKeyPair()
    const ephS = generateBoxKeyPair()
    const real = generateBoxKeyPair()
    const fake = generateBoxKeyPair()
    const c = clientTunnelKeys({ deviceId: 'd', serverId: 's', eph: ephC, serverEphPublic: ephS.publicKey, staticSecret: fake.secret, serverStaticPublic: serverStatic.publicKey })
    const s = serverTunnelKeys({ deviceId: 'd', serverId: 's', eph: ephS, clientEphPublic: ephC.publicKey, staticSecret: serverStatic.secret, clientStaticPublic: real.publicKey })
    expect(toB64u(c.c2s)).not.toBe(toB64u(s.c2s))
  })
})

describe('frame cipher', () => {
  it('nonce is 4 zero bytes and a big-endian counter', () => {
    expect([...counterNonce(0)]).toEqual(new Array(12).fill(0))
    expect([...counterNonce(258)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2])
  })
  it('decrypts in order and refuses a replayed or reordered frame', () => {
    const key = new Uint8Array(32).fill(7)
    const tx = new FrameCipher(key)
    const rx = new FrameCipher(key)
    const a = tx.seal(utf8('one'))
    const b = tx.seal(utf8('two'))
    expect(new TextDecoder().decode(rx.open(a))).toBe('one')
    expect(() => rx.open(a)).toThrow()
    const rx2 = new FrameCipher(key)
    expect(() => rx2.open(b)).toThrow()
  })
})

describe('utf8', () => {
  it('decodes like TextDecoder, including emoji and bad bytes', async () => {
    const { fromUtf8 } = await import('../src/lib/b64u.ts')
    for (const s of ['', 'abc', 'ñandú', '日本語', 'agent 🚀 done', '\u0000\u007f\u0080߿ࠀ￿']) {
      expect(fromUtf8(utf8(s))).toBe(s)
    }
    const bad = Uint8Array.from([0x61, 0xff, 0xc3, 0x62])
    expect(fromUtf8(bad)).toBe(new TextDecoder().decode(bad))
  })
})
