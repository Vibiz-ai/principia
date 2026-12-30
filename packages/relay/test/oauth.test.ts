import { describe, expect, it } from 'vitest'
import { createRelayApp } from '../src/app.ts'
import { serverIdOfKey } from '../src/crypto.ts'
import { sqliteAdapter } from '../src/store.ts'
import { clock, identity, makeStore, signedCall } from './helpers.ts'

describe('app sign-ins', () => {
  async function setup() {
    const c = clock(Date.now())
    const app = createRelayApp({ store: await makeStore(async () => sqliteAdapter(':memory:')), push: async () => ({ ok: true }) as never, now: c.now })
    const me = identity().sign
    const state = `${serverIdOfKey(me.publicKey)}.${'a'.repeat(43)}`
    return { app, c, me, state, claim: (who = me) => signedCall(app, who, 'POST', '/v1/oauth/claim', { state }, { at: c.iso() }) }
  }

  it('holds the answer for the server that asked, once', async () => {
    const { app, state, claim } = await setup()
    expect((await claim()).json).toEqual({ answer: null })
    const page = await app.request(`/oauth/callback?state=${state}&code=abc&iss=https%3A%2F%2Fx.example`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(await page.text()).not.toContain('abc')
    // a second visit does not replace it
    await app.request(`/oauth/callback?state=${state}&code=other`)
    expect((await claim(identity().sign)).status).toBe(403)
    expect((await claim()).json).toEqual({ answer: { code: 'abc', error: null, iss: 'https://x.example' } })
    expect((await claim()).json).toEqual({ answer: null })
  })

  it('forgets after ten minutes, and refuses anything that is not a sign-in', async () => {
    const { app, c, state, claim } = await setup()
    await app.request(`/oauth/callback?state=${state}&code=abc`)
    c.advance(11 * 60_000)
    expect((await claim()).json).toEqual({ answer: null })
    const bad = await app.request('/oauth/callback?state=<script>&code=x')
    expect(bad.status).toBe(400)
    expect(await bad.text()).not.toContain('<script>')
  })
})
