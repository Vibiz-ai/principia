import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRelayApp } from '../src/app.ts'
import { generateSignKeyPair, serverIdOfKey, type KeyPair } from '../src/crypto.ts'
import { pushRouter, type PushMessage, type PushOutcome } from '../src/push.ts'
import type { RelayStore } from '../src/store.ts'
import { BACKENDS, clock, deviceId, makeStore, signedCall } from './helpers.ts'

const TOKEN = 'a1'.repeat(32)

describe.each(BACKENDS)('push on $name', ({ make }) => {
  let store: RelayStore
  let clk: ReturnType<typeof clock>
  let sent: PushMessage[]
  let outcome: PushOutcome
  let app: ReturnType<typeof createRelayApp>
  let server: KeyPair
  let serverId = ''
  let dev: string

  beforeEach(async () => {
    store = await makeStore(make)
    clk = clock()
    sent = []
    outcome = { ok: true }
    app = createRelayApp({ store, now: clk.now, push: async (m) => (sent.push(m), outcome) })
    server = generateSignKeyPair()
    serverId = serverIdOfKey(server.publicKey)
    dev = deviceId()
  })
  afterEach(() => store.db.close())

  const call = (path: string, body: unknown, signer = server) => signedCall(app, signer, 'POST', path, body, { at: clk.iso() })
  const register = (signer = server) => call('/v1/push/register', { serverId, deviceId: dev, provider: 'apns', token: TOKEN }, signer)

  it('registers a token and sends a content-free push', async () => {
    expect((await register()).json).toEqual({ ok: true })
    const r = await call('/v1/push/send', { serverId, deviceId: dev, badge: 3 })
    expect(r.json).toEqual({ ok: true, sent: true })
    expect(sent).toEqual([{ provider: 'apns', token: TOKEN, badge: 3 }])
  })

  it('a serverId belongs to its key: no other key can use it, even on a fresh relay', async () => {
    const other = generateSignKeyPair()
    // squatting first does not work: the id is the hash of the victim's key
    expect((await register(other)).status).toBe(403)
    expect((await register()).json).toEqual({ ok: true })
    expect((await register(other)).status).toBe(403)
    expect((await call('/v1/push/send', { serverId, deviceId: dev }, other)).status).toBe(403)
    expect(sent).toEqual([])
  })

  it('collapses a burst with the same collapse key within 60s', async () => {
    await register()
    expect((await call('/v1/push/send', { serverId, deviceId: dev, collapse: 'inbox' })).json.sent).toBe(true)
    clk.advance(10_000)
    expect((await call('/v1/push/send', { serverId, deviceId: dev, collapse: 'inbox' })).json).toEqual({ ok: true, sent: false, reason: 'collapsed' })
    expect((await call('/v1/push/send', { serverId, deviceId: dev, collapse: 'other' })).json.sent).toBe(true)
    clk.advance(61_000)
    expect((await call('/v1/push/send', { serverId, deviceId: dev, collapse: 'other' })).json.sent).toBe(true)
    expect(sent).toHaveLength(3)
  })

  it('drops a token the provider says is unregistered; unregister removes it too', async () => {
    await register()
    outcome = { ok: false, unregistered: true, error: 'DeviceNotRegistered' }
    expect((await call('/v1/push/send', { serverId, deviceId: dev })).json).toEqual({ ok: true, sent: false, reason: 'unregistered' })
    expect((await call('/v1/push/send', { serverId, deviceId: dev })).status).toBe(404)

    outcome = { ok: true }
    await register()
    expect((await call('/v1/push/unregister', { serverId, deviceId: dev })).json).toEqual({ ok: true, removed: true })
    expect((await call('/v1/push/send', { serverId, deviceId: dev })).status).toBe(404)
  })

  it('refuses providers it cannot deliver to and invalid bodies', async () => {
    for (const provider of ['fcm', 'expo']) {
      const r = await call('/v1/push/register', { serverId, deviceId: dev, provider, token: 'ExponentPushToken[abc]' })
      expect(r.status).toBe(422)
    }
    expect((await call('/v1/push/register', { serverId, deviceId: dev, provider: 'apns', token: 'ExponentPushToken[abc]' })).status).toBe(422)
    expect((await call('/v1/push/send', { serverId, deviceId: 'not-a-device' })).json.error.code).toBe('invalid_args')
  })
})

describe('provider routing', () => {
  it('apns goes to the apns sender; anything else is reported unregistered so the relay drops it', async () => {
    const seen: PushMessage[] = []
    const route = pushRouter({ apns: async (m) => (seen.push(m), { ok: true }) })
    expect(await route({ provider: 'apns', token: TOKEN })).toEqual({ ok: true })
    expect(await route({ provider: 'expo', token: 'ExponentPushToken[old]' })).toMatchObject({ ok: false, unregistered: true })
    expect(await route({ provider: 'fcm', token: 'x' })).toMatchObject({ ok: false, unregistered: true })
    expect(seen).toEqual([{ provider: 'apns', token: TOKEN }])
  })
})
