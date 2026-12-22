/** The relay serves the built web client at `/` without touching its own /v1 routes or the tunnel WebSocket. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RELAY_PATHS } from '@principia/protocol'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRelayApp } from '../src/app.ts'
import { startRelay } from '../src/server.ts'
import { RelayStore, sqliteAdapter } from '../src/store.ts'
import { CACHE_IMMUTABLE, CACHE_INDEX, webCsp } from '../src/web.ts'

let dir = ''
const INDEX = '<!doctype html><html><head><script type="module" src="/assets/index-AbC123xy.js"></script></head><body><div id="root"></div></body></html>'
const JS = 'console.log("principia")'

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-web-'))
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'index.html'), INDEX)
  writeFileSync(join(dir, 'assets', 'index-AbC123xy.js'), JS)
  writeFileSync(join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  writeFileSync(join(dir, 'manifest.webmanifest'), '{"name":"Principia"}')
  writeFileSync(join(dir, '..', 'relay-web-secret.txt'), 'outside the web root')
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
  rmSync(join(dir, '..', 'relay-web-secret.txt'), { force: true })
})

async function app() {
  const store = new RelayStore(await sqliteAdapter(':memory:'))
  await store.migrate()
  return createRelayApp({ store, push: async () => ({ ok: true }), webDir: dir, revision: 'rev-9' })
}

describe('web client at /', () => {
  it('serves index.html (no-cache, strict CSP with this origin’s wss) and SPA-falls back for app paths', async () => {
    const a = await app()
    const res = await a.request('https://relay.example/', { headers: { host: 'relay.example', 'x-forwarded-proto': 'https' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe(CACHE_INDEX)
    const csp = res.headers.get('content-security-policy')!
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("connect-src 'self' wss://relay.example")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toMatch(/script-src[^;]*unsafe/)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await res.text()).toBe(INDEX)

    const deep = await a.request('https://relay.example/agents/agt_123')
    expect(deep.status).toBe(200)
    expect(await deep.text()).toBe(INDEX)
    expect(deep.headers.get('cache-control')).toBe(CACHE_INDEX)
  })

  it('serves hashed assets for a year, immutable, with the right type; a missing asset is a 404', async () => {
    const a = await app()
    const js = await a.request('https://relay.example/assets/index-AbC123xy.js')
    expect(js.status).toBe(200)
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(js.headers.get('cache-control')).toBe(CACHE_IMMUTABLE)
    expect(await js.text()).toBe(JS)
    const svg = await a.request('https://relay.example/icon.svg')
    expect(svg.headers.get('content-type')).toBe('image/svg+xml')
    expect(svg.headers.get('cache-control')).not.toBe(CACHE_IMMUTABLE)
    expect((await a.request('https://relay.example/manifest.webmanifest')).headers.get('content-type')).toContain('application/manifest+json')
    expect((await a.request('https://relay.example/assets/index-gone.js')).status).toBe(404)
  })

  it('never serves a file outside the web root', async () => {
    const a = await app()
    for (const p of ['/%2e%2e/relay-web-secret.txt', '/..%2frelay-web-secret.txt', '/assets/..%2f..%2frelay-web-secret.txt']) {
      const res = await a.request(`https://relay.example${p}`)
      expect(await res.text()).not.toContain('outside the web root')
    }
  })

  it('leaves the relay routes alone', async () => {
    const a = await app()
    const health = await a.request('https://relay.example/v1/health')
    expect(await health.json()).toEqual({ ok: true, v: 1, rev: 'rev-9' })
    const missing = await a.request('https://relay.example/v1/nope')
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ error: { code: 'not_found' } })
    // push and mailbox still demand their signatures
    const push = await a.request(`https://relay.example${RELAY_PATHS.pushSend}`, { method: 'POST', body: '{}' })
    expect(push.status).toBe(401)
    const mailbox = await a.request(`https://relay.example${RELAY_PATHS.mailbox.replace(':recipient', 'A'.repeat(43))}`)
    expect(mailbox.status).toBe(401)
  })

  it('without a web dir, / is the old JSON 404', async () => {
    const store = new RelayStore(await sqliteAdapter(':memory:'))
    await store.migrate()
    const a = createRelayApp({ store, push: async () => ({ ok: true }) })
    expect((await a.request('https://relay.example/')).status).toBe(404)
  })

  it('a real relay serves the page and still upgrades the tunnel WebSocket on the same port', async () => {
    const store = new RelayStore(await sqliteAdapter(':memory:'))
    await store.migrate()
    const relay = await startRelay({ store, push: async () => ({ ok: true }), webDir: dir })
    try {
      const res = await fetch(`http://127.0.0.1:${relay.port}/`)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-security-policy')).toContain(`ws://127.0.0.1:${relay.port}`)
      const ws = new WebSocket(`ws://127.0.0.1:${relay.port}${RELAY_PATHS.phone}?serverId=s&deviceId=dev_x`)
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve()
        ws.onerror = () => reject(new Error('the tunnel WebSocket did not open'))
      })
      ws.close()
    } finally {
      await relay.close()
    }
  })

  it('the CSP drops a host header that is not a plain host', () => {
    expect(webCsp('evil.example; script-src *', true)).not.toContain('evil')
    expect(webCsp('relay.example:8443', false)).toContain('ws://relay.example:8443')
  })
})
