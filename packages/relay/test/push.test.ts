import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRelayApp } from '../src/app.ts'
import { generateSignKeyPair, serverIdOfKey, type KeyPair } from '../src/crypto.ts'
import { expoMessage, expoPushSender, EXPO_PUSH_URL, PUSH_BODY, PUSH_TITLE, type PushMessage, type PushOutcome } from '../src/push.ts'
import type { RelayStore } from '../src/store.ts'
import { BACKENDS, clock, deviceId, makeStore, signedCall } from './helpers.ts'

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
  const register = (signer = server) => call('/v1/push/register', { serverId, deviceId: dev, provider: 'expo', token: 'ExponentPushToken[abc]' }, signer)

  it('registers a token and sends a content-free push', async () => {
    expect((await register()).json).toEqual({ ok: true })
    const r = await call('/v1/push/send', { serverId, deviceId: dev, badge: 3 })
    expect(r.json).toEqual({ ok: true, sent: true })
    expect(sent).toEqual([{ token: 'ExponentPushToken[abc]', badge: 3 }])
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
    const r = await call('/v1/push/register', { serverId, deviceId: dev, provider: 'apns', token: 't' })
    expect(r.status).toBe(422)
    expect((await call('/v1/push/send', { serverId, deviceId: 'not-a-device' })).json.error.code).toBe('invalid_args')
  })
})

describe('expo sender', () => {
  it('sends only the fixed text and the badge', async () => {
    let seen: { url: string; body: unknown } | null = null
    const send = expoPushSender({
      fetch: (async (url: string, init: RequestInit) => {
        seen = { url, body: JSON.parse(String(init.body)) }
        return new Response(JSON.stringify({ data: { status: 'ok', id: 'x' } }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    expect(await send({ token: 'ExponentPushToken[abc]', badge: 2 })).toEqual({ ok: true })
    expect(seen!.url).toBe(EXPO_PUSH_URL)
    expect(seen!.body).toEqual({ to: 'ExponentPushToken[abc]', title: PUSH_TITLE, body: PUSH_BODY, sound: 'default', priority: 'high', badge: 2 })
    expect(Object.keys(expoMessage({ token: 't' })).sort()).toEqual(['body', 'priority', 'sound', 'title', 'to'])
  })

  it('maps DeviceNotRegistered', async () => {
    const send = expoPushSender({
      fetch: (async () =>
        new Response(JSON.stringify({ data: { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } } }), {
          status: 200,
        })) as unknown as typeof fetch,
    })
    expect(await send({ token: 't' })).toEqual({ ok: false, unregistered: true, error: 'DeviceNotRegistered' })
  })
})
