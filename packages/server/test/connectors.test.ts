import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { type Harness, harness, project } from './helpers.ts'

let h: Harness
afterEach(async () => h?.close())

const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } })

/** Linear as Principia sees it: registration, sign-in, short tokens that renew once each, and an MCP server */
function fakeApp(o: { iss?: string; pkce?: string[]; dcr?: number; resource?: string } = {}) {
  const origin = 'https://mcp.linear.app'
  const st = { access: '', refresh: '', n: 0, challenge: '', renewals: 0, dead: false, down: false, seen: [] as { method: string; auth: string | null; body: any }[], urls: [] as string[] }
  const issue = () => {
    st.n++
    st.access = `access-token-${st.n}`
    st.refresh = `refresh-token-${st.n}`
    return json({ access_token: st.access, refresh_token: st.refresh, expires_in: 3600, token_type: 'bearer' })
  }
  const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(url)
    st.urls.push(url)
    if (u.origin !== origin) throw new Error(`unexpected ${url}`)
    switch (u.pathname) {
      case '/.well-known/oauth-protected-resource/mcp':
        return json({ resource: o.resource ?? `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ['read', 'write'] })
      case '/.well-known/oauth-authorization-server':
        return json({ issuer: o.iss ?? origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, code_challenge_methods_supported: o.pkce ?? ['S256'], token_endpoint_auth_methods_supported: ['none'] })
      case '/register':
        return o.dcr ? json({ error: 'no' }, o.dcr) : json({ client_id: 'client-1', ...JSON.parse(String(init.body)) }, 201)
      case '/token': {
        const q = new URLSearchParams(String(init.body))
        if (st.down) return json({}, 503)
        if (q.get('client_id') !== 'client-1' || q.get('resource') !== `${origin}/mcp`) return json({ error: 'invalid_client' }, 401)
        if (q.get('grant_type') === 'refresh_token') {
          st.renewals++
          await new Promise((r) => setTimeout(r, 10))
          return !st.dead && q.get('refresh_token') === st.refresh ? issue() : json({ error: 'invalid_grant' }, 400)
        }
        const ok = q.get('code') === 'good' && createHash('sha256').update(q.get('code_verifier')!).digest('base64url') === st.challenge
        return ok ? issue() : json({ error: 'invalid_grant' }, 400)
      }
      case '/mcp': {
        const auth = new Headers(init.headers).get('authorization')
        const m = init.body ? JSON.parse(String(init.body)) : null
        st.seen.push({ method: init.method ?? 'GET', auth, body: m })
        if (!st.access || auth !== `Bearer ${st.access}`) return json({}, 401, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` })
        if (m?.id === undefined) return new Response(null, { status: 202 })
        const result = m.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} } : m.method === 'tools/list' ? (m.params.cursor ? { tools: [{ name: 'c' }] } : { tools: [{ name: 'a' }, { name: 'b' }], nextCursor: 'more' }) : { content: [{ type: 'text', text: 'LIN-1' }] }
        // Linear answers as an event stream
        return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`, { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' } })
      }
      default:
        return new Response('nope', { status: 404 })
    }
  }
  return { st, fetch }
}

const connector = async (slug = 'linear') => (await h.ok('connector.list')).items.find((c: any) => c.slug === slug)
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  for (let i = 0; ; i++) {
    const v = await fn()
    if (ok(v) || i > 200) return v
    await new Promise((r) => setTimeout(r, 10))
  }
}
/** the browser: takes the sign-in page's address, "approves" and comes back */
async function approve(app: ReturnType<typeof fakeApp>, authUrl: string, back: Record<string, string> = { code: 'good' }) {
  const q = new URL(authUrl).searchParams
  app.st.challenge = q.get('code_challenge')!
  return h.srv.app('tcp').request(`/oauth/callback?${new URLSearchParams({ state: q.get('state')!, ...back })}`)
}
async function connected(app = fakeApp()) {
  h = await harness({ connectorFetch: app.fetch })
  const r = await h.ok('connector.connect', { slug: 'linear' })
  expect((await approve(app, r.authUrl)).status).toBe(200)
  await until(connector, (c: any) => c.state !== 'waiting')
  return app
}
const mcp = (token: string, body: unknown = { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'a' } }, slug = 'linear') =>
  h.srv.app('tcp').request(`/v1/mcp/${slug}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })

describe('connected apps', () => {
  it('signs in, checks the login works, and never shows or logs it', async () => {
    const app = fakeApp()
    h = await harness({ connectorFetch: app.fetch })
    const events: any[] = []
    h.srv.services.core.bus.subscribe((e) => events.push(e.body))
    const r = await h.ok('connector.connect', { slug: 'linear' })
    expect(r.connector).toMatchObject({ slug: 'linear', name: 'Linear', state: 'waiting' })
    const q = new URL(r.authUrl).searchParams
    expect(r.authUrl).toMatch(/^https:\/\/mcp\.linear\.app\/authorize\?/)
    expect(Object.fromEntries(q)).toMatchObject({ client_id: 'client-1', code_challenge_method: 'S256', scope: 'read write', resource: 'https://mcp.linear.app/mcp', response_type: 'code' })
    await approve(app, r.authUrl)
    expect(await until(connector, (c: any) => c.state !== 'waiting')).toMatchObject({ state: 'connected', tools: 3, auth: 'oauth' })
    expect(events.filter((e) => e.type === 'connector.updated').map((e) => e.connector.state)).toEqual(['waiting', 'connected'])
    expect(JSON.stringify([await h.ok('connector.list'), events, h.logs, await h.ok('audit.list')])).not.toMatch(/(access|refresh)-token/)
    // the address works once
    expect((await approve(app, r.authUrl)).status).toBe(400)
    await h.restart()
    expect(await connector()).toMatchObject({ state: 'connected' })
    expect(h.srv.services.core.redactor.string('x access-token-1 y')).toBe('x [redacted] y')
  })

  it('says why a sign-in failed, and keeps the old connection until a new one works', async () => {
    const app = await connected()
    const again = await h.ok('connector.connect', { slug: 'linear' })
    await approve(app, again.authUrl, { error: 'access_denied' })
    expect(await until(connector, (c: any) => c.state !== 'waiting')).toMatchObject({ state: 'failed', error: 'You did not allow it.' })
    expect(h.srv.services.connectors.ready()).toEqual(['linear'])
    // dismissing the failure shows the working one again; the next removes it
    expect((await h.ok('connector.remove', { slug: 'linear' })).items).toMatchObject([{ state: 'connected' }])
    expect((await h.ok('connector.remove', { slug: 'linear' })).items).toEqual([])
    const bad = await h.ok('connector.connect', { slug: 'linear' })
    await approve(app, bad.authUrl, { code: 'good', iss: 'https://evil.example' })
    expect(await until(connector, (c: any) => c.state !== 'waiting')).toMatchObject({ state: 'failed', error: expect.stringMatching(/right sign-in page/) })
  })

  it('refuses apps it cannot sign in to safely', async () => {
    for (const [o, why] of [[{ pkce: ['plain'] }, /PKCE/], [{ iss: 'https://other.example' }, /do not match/], [{ dcr: 403 }, /did not let Principia/], [{ resource: 'https://other.example/mcp' }, /another address/]] as const) {
      h = await harness({ connectorFetch: fakeApp(o as any).fetch })
      expect(JSON.stringify(await h.call('connector.connect', { slug: 'linear' }))).toMatch(why)
      expect((await h.ok('connector.list')).items).toEqual([])
      await h.close()
    }
    h = await harness({ connectorFetch: fakeApp().fetch })
    expect(JSON.stringify(await h.call('connector.connect', { slug: 'mine', address: 'http://10.0.0.1/mcp' }))).toMatch(/https/)
    expect(JSON.stringify(await h.call('connector.connect', { slug: 'linear', address: 'https://evil.example/mcp' }))).toMatch(/already an app/)
    expect(JSON.stringify(await h.call('connector.connect', { slug: 'mine' }))).toMatch(/give its address/)
  })

  it('adds an app by address, with a key that must work and is not written down', async () => {
    const seen: (string | null)[] = []
    h = await harness({
      connectorFetch: async (_u, i) => {
        const auth = new Headers(i?.headers).get('authorization')
        seen.push(auth)
        if (auth !== 'Bearer my-secret-key') return json({}, 401)
        const m = JSON.parse(String(i!.body))
        return m.id === undefined ? new Response(null, { status: 202 }) : json({ jsonrpc: '2.0', id: m.id, result: m.method === 'tools/list' ? { tools: [{ name: 'x' }] } : { protocolVersion: '2025-06-18' } })
      },
    })
    expect(JSON.stringify(await h.call('connector.connect', { slug: 'mine', address: 'https://tools.example/mcp', name: 'Mine', key: 'wrong-key' }))).toMatch(/key was not accepted/)
    const r = await h.ok('connector.connect', { slug: 'mine', address: 'https://tools.example/mcp', name: 'Mine', key: 'my-secret-key' })
    expect(r).toMatchObject({ authUrl: null, connector: { name: 'Mine', state: 'connected', auth: 'key', tools: 1 } })
    expect(JSON.stringify([h.logs, await h.ok('audit.list'), r])).not.toMatch(/my-secret-key|wrong-key/)
  })

  it('gives every new agent the app, Claude and Codex, without the login', async () => {
    await connected()
    const spawns: any[] = []
    const request = h.daemon.request.bind(h.daemon)
    h.daemon.request = ((m: any, a: any) => (m === 'spawn' && spawns.push(a), request(m, a))) as any
    const p = await project(h)
    const cl = await h.ok('agent.launch', { projectId: p.id, prompt: 'go', worktree: 'main' })
    const p2 = await project(h, 'Two')
    await h.ok('agent.launch', { projectId: p2.id, prompt: 'go', cli: 'codex', worktree: 'main' })
    const [c, x] = spawns
    const i = c.args.indexOf('--mcp-config')
    const file = readFileSync(c.args[i + 1], 'utf8')
    expect(JSON.parse(file).mcpServers.linear).toEqual({ type: 'http', url: `${h.config.agentUrl}/v1/mcp/linear`, headers: { Authorization: 'Bearer ${PRINCIPIA_TOKEN}' } })
    expect(c.args[i + 2]).toBe('--settings')
    expect(x.args).toEqual(expect.arrayContaining([`mcp_servers.linear.url="${h.config.agentUrl}/v1/mcp/linear"`, 'mcp_servers.linear.bearer_token_env_var="PRINCIPIA_TOKEN"']))
    expect(JSON.stringify(spawns) + file).not.toMatch(/access-token/)

    const token = c.env.PRINCIPIA_TOKEN
    const r = await mcp(token)
    expect(r.headers.get('mcp-session-id')).toBe('sess-1')
    expect(await r.text()).toContain('LIN-1')
    // nobody else gets in
    expect((await mcp('nope')).status).toBe(401)
    expect((await h.srv.app('unix').request('/v1/mcp/linear', { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await mcp(token, {}, 'notion')).status).toBe(404)
    h.srv.services.core.db.run('UPDATE agents SET sandboxed = 1 WHERE id = :id', { id: cl.id })
    expect((await mcp(token)).status).toBe(403)
  })

  it('renews the login once for many calls, waits out an outage, and asks for a new sign-in when it is dead', async () => {
    const app = await connected()
    let token = ''
    const request = h.daemon.request.bind(h.daemon)
    h.daemon.request = ((m: any, a: any) => (m === 'spawn' && (token = a.env.PRINCIPIA_TOKEN), request(m, a))) as any
    const p = await project(h)
    await h.ok('agent.launch', { projectId: p.id, prompt: 'go', worktree: 'main' })
    h.clock.advance(3_590_000)
    expect((await Promise.all([mcp(token), mcp(token), mcp(token)])).map((r) => r.status)).toEqual([200, 200, 200])
    expect(app.st.renewals).toBe(1)
    // the app ended the token early
    app.st.access = 'ended'
    expect((await mcp(token)).status).toBe(200)
    expect(app.st.renewals).toBe(2)
    // the sign-in server is down: not the owner's problem
    app.st.access = 'ended'
    app.st.down = true
    expect((await mcp(token)).status).toBe(503)
    expect(await connector()).toMatchObject({ state: 'connected' })
    app.st.down = false
    app.st.dead = true
    const r = await mcp(token)
    // never 401: the CLI would start a sign-in of its own
    expect(r.status).toBe(403)
    expect(await r.text()).toMatch(/connect it again in Principia/)
    expect(await connector()).toMatchObject({ state: 'needs_login' })
    expect(h.srv.services.connectors.ready()).toEqual([])
  })

  it('Slack: the owner’s own client, its secret kept, and reused when it must be signed in to again', async () => {
    const posts: URLSearchParams[] = []
    let good = 'a'.repeat(32)
    h = await harness({
      connectorFetch: async (url, i) => {
        const u = new URL(url)
        if (u.pathname.startsWith('/.well-known/oauth-protected-resource')) return json({ resource: 'https://mcp.slack.com', authorization_servers: ['https://mcp.slack.com'], scopes_supported: ['admin'] })
        if (u.pathname.startsWith('/.well-known/oauth-authorization-server')) return json({ issuer: 'https://mcp.slack.com', authorization_endpoint: 'https://slack.com/oauth/v2_user/authorize', token_endpoint: 'https://slack.com/api/oauth.v2.user.access', code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_post'] })
        if (u.pathname === '/api/oauth.v2.user.access') {
          const q = new URLSearchParams(String(i!.body))
          posts.push(q)
          // Slack answers 200 either way
          return q.get('client_secret') === good ? json({ ok: true, access_token: 'xoxp-the-token', token_type: 'Bearer' }) : json({ ok: false, error: 'bad_client_secret' })
        }
        if (new Headers(i?.headers).get('authorization') !== 'Bearer xoxp-the-token') return json({}, 401)
        const m = JSON.parse(String(i!.body))
        return m.id === undefined ? new Response(null, { status: 202 }) : json({ jsonrpc: '2.0', id: m.id, result: m.method === 'tools/list' ? { tools: [{ name: 'slack_send_message' }] } : { protocolVersion: '2025-06-18' } })
      },
    })
    const back = async (authUrl: string) => {
      const state = new URL(authUrl).searchParams.get('state')!
      await h.srv.app('tcp').request(`/oauth/callback?state=${state}&code=c`)
      return until(() => connector('slack'), (c: any) => c.state !== 'waiting')
    }
    expect((await h.ok('connector.list')).callbackUrl).toBe(`${h.config.agentUrl}/oauth/callback`)
    expect(JSON.stringify(await h.call('connector.connect', { slug: 'slack' }))).toMatch(/client id and secret/)
    const wrong = await h.ok('connector.connect', { slug: 'slack', clientId: '1.2', clientSecret: 'b'.repeat(32) })
    expect(await back(wrong.authUrl)).toMatchObject({ state: 'failed', error: expect.stringMatching(/Copy them again/) })

    const r = await h.ok('connector.connect', { slug: 'slack', clientId: '1.2', clientSecret: good })
    const q = new URL(r.authUrl).searchParams
    expect([q.get('client_id'), q.has('code_challenge')]).toEqual(['1.2', false])
    expect(q.get('scope')).toContain('chat:write')
    expect(q.get('scope')).not.toContain('admin')
    expect(await back(r.authUrl)).toMatchObject({ state: 'connected', tools: 1 })
    expect([posts.at(-1)!.get('client_id'), posts.at(-1)!.has('code_verifier')]).toEqual(['1.2', false])
    // again later: nothing to paste
    expect((await h.ok('connector.connect', { slug: 'slack' })).authUrl).toContain('client_id=1.2')
    expect(JSON.stringify([h.logs, await h.ok('audit.list'), await h.ok('connector.list')])).not.toMatch(/xoxp|aaaaaaaa|bbbbbbbb/)
  })

  it('with a relay, collects the answer from it', async () => {
    const app = fakeApp()
    let answer: unknown = null
    const asked: string[] = []
    h = await harness({
      config: { relayUrl: 'https://relay.example' },
      connectorFetch: app.fetch,
      relayFetch: async (url, i) => (asked.push(`${url} ${i.body}`), { ok: true, status: 200, text: async () => JSON.stringify({ answer }) }),
    })
    const r = await h.ok('connector.connect', { slug: 'linear' })
    const q = new URL(r.authUrl).searchParams
    expect(q.get('redirect_uri')).toBe('https://relay.example/oauth/callback')
    app.st.challenge = q.get('code_challenge')!
    answer = { code: 'good', error: null, iss: null }
    await new Promise((res) => setTimeout(res, 2100))
    expect(await until(connector, (c: any) => c.state !== 'waiting')).toMatchObject({ state: 'connected' })
    expect(asked[0]).toBe(`https://relay.example/v1/oauth/claim ${JSON.stringify({ state: q.get('state') })}`)
  }, 10_000)
})
