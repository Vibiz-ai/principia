/**
 * Connected apps (protocol connectors.ts). principiad is the only MCP client an app knows: it registers itself, runs
 * the OAuth sign-in (authorization code + PKCE), keeps and renews the tokens, and passes the agents' MCP calls on
 * (forward) with the token added. So one sign-in serves Claude Code and Codex alike, and no agent holds a login.
 *
 *  - the browser comes back to the relay (or to principiad on loopback when there is no relay); we collect the code
 *  - a sign-in under way lives in memory only: an app that was connected stays so until the new sign-in succeeds
 */
import { createHash, randomBytes } from 'node:crypto'
import { type Connector, CONNECTOR_CATALOG, OAUTH_CALLBACK_PATH, OAUTH_STATE, type OAuthAnswer, PrincipiaError } from '@principia/protocol'
import type { Core } from './core.ts'
import { iso } from './util.ts'

const SIGN_IN_TTL_MS = 10 * 60_000
const POLL_MS = 2000
const CALL_MS = 20_000
/** renew this long before the token ends */
const EARLY_MS = 60_000
const MCP_VERSION = '2025-06-18'

export type WebFetch = (url: string, init?: RequestInit) => Promise<Response>

interface Secret {
  key?: string
  access?: string
  refresh?: string
  expiresAt?: number
  client?: Client
  tokenUrl?: string
  resource?: string
}
interface Client {
  id: string
  secret?: string
  method: 'none' | 'client_secret_post' | 'client_secret_basic'
}
interface SignIn {
  connector: Connector
  state: string
  verifier: string
  pkce: boolean
  issuer: string
  issRequired: boolean
  redirectUri: string
  secret: Secret & { client: Client; tokenUrl: string }
  timer: ReturnType<typeof setTimeout>
  poll?: ReturnType<typeof setTimeout>
}
interface Meta {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  registration_endpoint?: string
  code_challenge_methods_supported?: string[]
  token_endpoint_auth_methods_supported?: string[]
  scopes_supported?: string[]
  authorization_response_iss_parameter_supported?: boolean
}

const b64u = (n: number) => randomBytes(n).toString('base64url')
const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined)
const loopback = (u: URL) => u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')

/** https, or plain http to this machine. */
function safeUrl(raw: string, what: string): URL {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new PrincipiaError('invalid_args', `${what} is not a web address`)
  }
  if ((u.protocol !== 'https:' && !loopback(u)) || u.username || u.password) throw new PrincipiaError('invalid_args', `${what} must start with https://`)
  return u
}

export class Connectors {
  private readonly core: Core
  private readonly fetchImpl: WebFetch
  private readonly signIns = new Map<string, SignIn>()
  private readonly failed = new Map<string, Connector>()
  private readonly renewing = new Map<string, Promise<Secret>>()
  /** set when principiad has a relay: how the browser's answer gets here, and where the browser is sent */
  private relay: { url: string; answer: (state: string) => Promise<OAuthAnswer | null> } | null = null
  private serverId = ''

  constructor(core: Core, fetchImpl: WebFetch = globalThis.fetch) {
    this.core = core
    this.fetchImpl = fetchImpl
    this.refreshSecrets()
  }

  wire(serverId: string, relay: { url: string; answer: (state: string) => Promise<OAuthAnswer | null> } | null): void {
    this.serverId = serverId
    this.relay = relay
  }

  // ---- what is connected ---------------------------------------------------------------------------------------

  private row(slug: string): Record<string, unknown> | undefined {
    return this.core.db.get('SELECT * FROM connectors WHERE slug = :slug', { slug })
  }

  private toConnector(r: Record<string, unknown>): Connector {
    return {
      slug: String(r.slug),
      name: String(r.name),
      url: String(r.url),
      auth: String(r.auth) as Connector['auth'],
      state: String(r.state) as Connector['state'],
      error: r.error === null ? null : String(r.error),
      tools: r.tools === null ? null : Number(r.tools),
      connectedAt: String(r.connected_at),
    }
  }

  private find(slug: string): Connector | null {
    const r = this.row(slug)
    return this.signIns.get(slug)?.connector ?? this.failed.get(slug) ?? (r ? this.toConnector(r) : null)
  }

  /** where the browser comes back to */
  callbackUrl(): string {
    return new URL(OAUTH_CALLBACK_PATH, this.relay?.url ?? this.core.config.agentUrl).toString()
  }

  list(): Connector[] {
    const slugs = new Set([...this.core.db.all<{ slug: string }>('SELECT slug FROM connectors ORDER BY connected_at').map((r) => r.slug), ...this.signIns.keys(), ...this.failed.keys()])
    return [...slugs].map((s) => this.find(s)!)
  }

  /** the slugs an agent starting now gets */
  ready(): string[] {
    return this.core.db.all<{ slug: string }>(`SELECT slug FROM connectors WHERE state = 'connected' ORDER BY slug`).map((r) => r.slug)
  }

  private publish(slug: string): void {
    this.core.bus.publish({ type: 'connector.updated', slug, connector: this.find(slug) })
  }

  private secret(slug: string): Secret {
    return JSON.parse(String(this.row(slug)!.secret)) as Secret
  }

  private refreshSecrets(): void {
    const all = this.core.db.all<{ secret: string }>('SELECT secret FROM connectors').map((r) => JSON.parse(r.secret) as Secret)
    this.core.redactor.setConnectorSecrets(all.flatMap((s) => [s.key, s.access, s.refresh, s.client?.secret].filter((v): v is string => !!v)))
  }

  // ---- connect -------------------------------------------------------------------------------------------------

  async connect(a: { slug: string; address?: string | undefined; name?: string | undefined; key?: string | undefined; clientId?: string | undefined; clientSecret?: string | undefined }): Promise<{ connector: Connector; authUrl: string | null }> {
    const app = CONNECTOR_CATALOG.find((c) => c.slug === a.slug)
    const had = this.row(a.slug)
    if (app && a.address && a.address !== app.url) throw new PrincipiaError('conflict', `${app.name} is already an app in the list; pick another name`)
    const url = app?.url ?? a.address ?? (had ? String(had.url) : undefined)
    if (!url) throw new PrincipiaError('invalid_args', `no app called ${a.slug}; give its address`)
    if (!app && had && a.address && a.address !== String(had.url)) throw new PrincipiaError('conflict', `${a.slug} is already connected to another address; pick another name`)
    const u = safeUrl(url, 'the address')
    // the owner's own client: given now, or the one that worked before
    const own = a.clientId ? { id: a.clientId, ...(a.clientSecret ? { secret: a.clientSecret } : {}) } : app?.ownClient && had ? this.secret(a.slug).client : undefined
    if (app?.ownClient && !own?.secret) throw new PrincipiaError('invalid_args', `${app.name} needs the client id and secret of an app in your own account`)
    this.drop(a.slug)
    const base = { slug: a.slug, name: app?.name ?? a.name ?? (had ? String(had.name) : a.slug), url: u.toString() }

    if (a.key || app?.open) {
      const secret: Secret = a.key ? { key: a.key } : {}
      return { connector: this.save({ ...base, auth: a.key ? 'key' : 'none' }, secret, await this.hello(base.url, secret)), authUrl: null }
    }
    const first = await this.call(base.url, {}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: this.initParams() })
    await first.body?.cancel().catch(() => undefined)
    // an app of the owner's own that asks for no login
    if (!app && first.ok) return { connector: this.save({ ...base, auth: 'none' }, {}, await this.hello(base.url, {})), authUrl: null }
    if (!app && first.status !== 401) throw new PrincipiaError('unavailable', `that address does not answer like an MCP server (HTTP ${first.status})`)
    return this.signIn(base, first.headers.get('www-authenticate') ?? '', own, app?.ownClient?.scopes)
  }

  private async signIn(base: { slug: string; name: string; url: string }, challenge: string, own?: { id: string; secret?: string }, ownScopes?: readonly string[]): Promise<{ connector: Connector; authUrl: string }> {
    const { meta, resource, scopes: offered } = await this.discover(base, challenge)
    const scopes = ownScopes ? [...ownScopes] : offered
    const redirectUri = this.callbackUrl()
    const client = own ? ownClient(own, meta) : await this.register(base.name, meta, redirectUri)
    const state = `${this.serverId}.${b64u(32)}`
    const verifier = b64u(48)
    // Slack refuses PKCE to an app not switched to a public client; there the client's secret, which only we hold, guards the code
    const pkce = !ownScopes
    const page = safeUrl(meta.authorization_endpoint, 'the sign-in page')
    const asked = scopes?.length && meta.scopes_supported?.includes('offline_access') ? [...new Set([...scopes, 'offline_access'])] : scopes
    const q: Record<string, string | undefined> = {
      response_type: 'code',
      client_id: client.id,
      redirect_uri: redirectUri,
      state,
      code_challenge: pkce ? createHash('sha256').update(verifier).digest('base64url') : undefined,
      code_challenge_method: pkce ? 'S256' : undefined,
      scope: asked?.length ? asked.join(' ') : undefined,
      resource,
    }
    for (const [k, v] of Object.entries(q)) if (v !== undefined) page.searchParams.set(k, v)
    // another click may have started one meanwhile: the last one counts
    this.drop(base.slug)
    const connector: Connector = { ...base, auth: 'oauth', state: 'waiting', error: null, tools: null, connectedAt: null }
    const s: SignIn = {
      connector,
      state,
      verifier,
      pkce,
      issuer: meta.issuer,
      issRequired: meta.authorization_response_iss_parameter_supported === true,
      redirectUri,
      secret: { client, tokenUrl: safeUrl(meta.token_endpoint, 'the token address').toString(), ...(resource ? { resource } : {}) },
      timer: setTimeout(() => this.fail(s, 'Nobody finished the sign-in. Try again.'), SIGN_IN_TTL_MS),
    }
    s.timer.unref()
    this.signIns.set(base.slug, s)
    if (this.relay) this.pollRelay(s)
    this.publish(base.slug)
    return { connector, authUrl: page.toString() }
  }

  /** where to sign in: the app's protected-resource metadata (RFC 9728), then its authorization server's (RFC 8414) */
  private async discover(base: { name: string; url: string }, challenge: string): Promise<{ meta: Meta; resource: string | undefined; scopes: string[] | undefined }> {
    const u = new URL(base.url)
    const path = u.pathname.replace(/\/+$/, '')
    const named = /resource_metadata="?([^",\s]+)/i.exec(challenge)?.[1]
    const prm = await this.firstJson([...(named ? [named] : []), `${u.origin}/.well-known/oauth-protected-resource${path}`, `${u.origin}/.well-known/oauth-protected-resource`])
    const resource = text(prm?.resource)
    // a token meant for somebody else's address must never be asked for here
    if (resource && new URL(resource).origin !== u.origin) throw new PrincipiaError('unavailable', `${base.name} names another address in its sign-in details`)
    const issuer = strings(prm?.authorization_servers)?.[0] ?? u.origin
    const i = safeUrl(issuer, 'the sign-in server')
    const ip = i.pathname.replace(/\/+$/, '')
    const m = await this.firstJson([`${i.origin}/.well-known/oauth-authorization-server${ip}`, `${i.origin}/.well-known/openid-configuration${ip}`, `${i.origin}${ip}/.well-known/openid-configuration`])
    const authorize = text(m?.authorization_endpoint)
    const token = text(m?.token_endpoint)
    if (!m || !authorize || !token) throw new PrincipiaError('unavailable', `${base.name} does not say how to sign in. If it gives you an API key, use that.`)
    if (text(m.issuer)?.replace(/\/+$/, '') !== issuer.replace(/\/+$/, '')) throw new PrincipiaError('unavailable', `${base.name}’s sign-in details do not match its address`)
    const pkce = strings(m.code_challenge_methods_supported)
    if (!pkce?.includes('S256')) throw new PrincipiaError('unavailable', `${base.name}’s sign-in is not safe enough to use (no PKCE)`)
    const registration = text(m.registration_endpoint)
    const methods = strings(m.token_endpoint_auth_methods_supported)
    const supported = strings(m.scopes_supported)
    const asked = /scope="([^"]+)"/i.exec(challenge)?.[1]?.split(/\s+/)
    return {
      meta: {
        issuer: text(m.issuer)!,
        authorization_endpoint: authorize,
        token_endpoint: token,
        ...(registration ? { registration_endpoint: registration } : {}),
        ...(methods ? { token_endpoint_auth_methods_supported: methods } : {}),
        ...(supported ? { scopes_supported: supported } : {}),
        authorization_response_iss_parameter_supported: m.authorization_response_iss_parameter_supported === true,
      },
      resource,
      scopes: asked ?? strings(prm?.scopes_supported),
    }
  }

  private async firstJson(urls: string[]): Promise<Record<string, unknown> | null> {
    for (const raw of urls) {
      const r = await this.fetchImpl(safeUrl(raw, 'the sign-in details').toString(), { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(CALL_MS) }).catch(() => null)
      if (!r?.ok) continue
      const j = (await r.json().catch(() => null)) as unknown
      if (j && typeof j === 'object' && !Array.isArray(j)) return j as Record<string, unknown>
    }
    return null
  }

  private async register(name: string, meta: Meta, redirectUri: string): Promise<Client> {
    if (!meta.registration_endpoint) throw new PrincipiaError('unavailable', `${name} only lets approved apps sign in. If it gives you an API key, use that.`)
    const can = meta.token_endpoint_auth_methods_supported ?? ['client_secret_basic']
    const method = (['none', 'client_secret_post', 'client_secret_basic'] as const).find((m) => can.includes(m)) ?? 'none'
    const r = await this.fetchImpl(safeUrl(meta.registration_endpoint, 'the registration address').toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_name: 'Principia', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: method }),
      signal: AbortSignal.timeout(CALL_MS),
    }).catch(() => null)
    const j = r?.ok ? ((await r.json().catch(() => null)) as Record<string, unknown> | null) : null
    const id = text(j?.client_id)
    if (!id) throw new PrincipiaError('unavailable', `${name} did not let Principia sign in${r ? ` (HTTP ${r.status})` : ''}. If it gives you an API key, use that.`)
    const secret = text(j!.client_secret)
    const given = text(j!.token_endpoint_auth_method) ?? (secret ? (can.includes('client_secret_basic') ? 'client_secret_basic' : 'client_secret_post') : 'none')
    if (!secret || given === 'none') return { id, method: 'none' }
    return { id, secret, method: given === 'client_secret_post' ? 'client_secret_post' : 'client_secret_basic' }
  }

  // ---- the browser came back -----------------------------------------------------------------------------------

  private pollRelay(s: SignIn): void {
    s.poll = setTimeout(() => {
      void this.relay!.answer(s.state)
        .catch((e: unknown) => {
          if (PrincipiaError.from(e).code === 'not_found') this.fail(s, 'Your relay is too old for this. Update it and try again.')
          return null
        })
        .then((a) => {
          if (this.signIns.get(s.connector.slug) !== s) return
          if (a) void this.finish(s, a)
          else this.pollRelay(s)
        })
    }, POLL_MS)
    s.poll.unref()
  }

  /** The browser's answer when there is no relay (principiad's own /oauth/callback). False: no such sign-in. */
  answer(state: string, a: OAuthAnswer): boolean {
    if (!OAUTH_STATE.test(state)) return false
    const s = [...this.signIns.values()].find((x) => x.state === state)
    if (!s) return false
    void this.finish(s, a)
    return true
  }

  private async finish(s: SignIn, a: OAuthAnswer): Promise<void> {
    // one answer per sign-in
    const { verifier } = s
    if (!verifier) return
    s.verifier = ''
    clearTimeout(s.poll)
    const { slug, name, url } = s.connector
    try {
      if (a.iss !== null ? a.iss !== s.issuer : s.issRequired) throw new PrincipiaError('forbidden', 'The answer did not come from the right sign-in page.')
      if (!a.code) throw new PrincipiaError('forbidden', a.error === 'access_denied' || !a.error ? 'You did not allow it.' : `${name} said: ${a.error}`)
      const got = await this.token(s.secret, { grant_type: 'authorization_code', code: a.code, redirect_uri: s.redirectUri, ...(s.pkce ? { code_verifier: verifier } : {}) })
      if ('refused' in got) throw new PrincipiaError('unavailable', /secret|client/.test(got.refused) ? `${name} did not accept the client id and secret. Copy them again.` : `${name} did not accept the sign-in${got.refused ? ` (${got.refused})` : ''}. Try again.`)
      const secret: Secret = { ...s.secret, ...got }
      const tools = await this.hello(url, secret)
      // canceled or started again while we asked
      if (this.signIns.get(slug) !== s) return
      this.drop(slug)
      this.save({ slug, name, url, auth: 'oauth' }, secret, tools)
    } catch (e) {
      this.fail(s, PrincipiaError.from(e).message)
    }
  }

  private fail(s: SignIn, why: string): void {
    const { slug } = s.connector
    if (this.signIns.get(slug) !== s) return
    this.drop(slug)
    this.failed.set(slug, { ...s.connector, state: 'failed', error: this.core.redactor.string(why).slice(0, 300) })
    this.core.log.warn('connector sign-in failed', { slug, why })
    this.publish(slug)
  }

  private drop(slug: string): void {
    const s = this.signIns.get(slug)
    if (s) {
      clearTimeout(s.timer)
      clearTimeout(s.poll)
    }
    this.signIns.delete(slug)
    this.failed.delete(slug)
  }

  private save(c: { slug: string; name: string; url: string; auth: Connector['auth'] }, secret: Secret, tools: number | null): Connector {
    this.core.db.run(
      `INSERT INTO connectors(slug, name, url, auth, state, error, tools, secret, connected_at) VALUES (:slug, :name, :url, :auth, 'connected', NULL, :tools, :secret, :now)
       ON CONFLICT(slug) DO UPDATE SET name = :name, url = :url, auth = :auth, state = 'connected', error = NULL, tools = :tools, secret = :secret, connected_at = :now`,
      { ...c, tools, secret: JSON.stringify(secret), now: iso(this.core.clock.now()) },
    )
    this.refreshSecrets()
    this.core.log.info('connector connected', { slug: c.slug, tools })
    this.publish(c.slug)
    return this.find(c.slug)!
  }

  remove(slug: string): Connector[] {
    const trying = this.signIns.has(slug) || this.failed.has(slug)
    this.drop(slug)
    // stopping a sign-in keeps what was connected before it
    if (!trying) this.core.db.run('DELETE FROM connectors WHERE slug = :slug', { slug })
    this.refreshSecrets()
    this.publish(slug)
    return this.list()
  }

  close(): void {
    for (const slug of [...this.signIns.keys()]) this.drop(slug)
  }

  // ---- tokens --------------------------------------------------------------------------------------------------

  private async token(s: Secret & { client: Client; tokenUrl: string }, grant: Record<string, string>): Promise<Pick<Secret, 'access' | 'refresh' | 'expiresAt'> | { refused: string }> {
    const { client } = s
    const body = new URLSearchParams({ ...grant, ...(s.resource ? { resource: s.resource } : {}) })
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }
    if (client.method === 'client_secret_basic') headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret ?? '')}`).toString('base64')}`
    else {
      body.set('client_id', client.id)
      if (client.method === 'client_secret_post') body.set('client_secret', client.secret ?? '')
    }
    const r = await this.fetchImpl(s.tokenUrl, { method: 'POST', headers, body: body.toString(), redirect: 'error', signal: AbortSignal.timeout(CALL_MS) }).catch(() => null)
    if (!r || r.status >= 500 || r.status === 429) throw new PrincipiaError('unavailable', 'the sign-in server did not answer')
    const j = (await r.json().catch(() => null)) as Record<string, unknown> | null
    const access = text(j?.access_token)
    if (!r.ok || !access) return { refused: (text(j?.error) ?? '').replace(/[^\w .-]/g, '').slice(0, 80) }
    const ttl = Number(j!.expires_in)
    const refresh = text(j!.refresh_token)
    return { access, ...(refresh ? { refresh } : {}), ...(Number.isFinite(ttl) && ttl > 0 ? { expiresAt: this.core.clock.now() + ttl * 1000 } : {}) }
  }

  /** One renewal at a time per app: a refresh token often works once. */
  private renew(slug: string, used: string | undefined): Promise<Secret> {
    const cur = this.secret(slug)
    // another call renewed it already
    if (cur.access !== used) return Promise.resolve(cur)
    const running = this.renewing.get(slug)
    if (running) return running
    const p = (async () => {
      const { client, tokenUrl, refresh } = cur
      const got = client && tokenUrl && refresh ? await this.token({ ...cur, client, tokenUrl }, { grant_type: 'refresh_token', refresh_token: refresh }) : { refused: '' }
      if ('refused' in got) throw this.signedOut(slug, used)
      const { expiresAt: _old, ...rest } = cur
      const next: Secret = { ...rest, ...got }
      this.core.db.run('UPDATE connectors SET secret = :secret WHERE slug = :slug AND secret = :before', { slug, secret: JSON.stringify(next), before: JSON.stringify(cur) })
      this.refreshSecrets()
      return next
    })().finally(() => this.renewing.delete(slug))
    this.renewing.set(slug, p)
    return p
  }

  private signedOut(slug: string, used: string | undefined): PrincipiaError {
    const r = this.row(slug)
    const name = r ? String(r.name) : slug
    const s = r ? this.secret(slug) : null
    // only if the login that was refused is still the one we have
    if (s && (s.access ?? s.key) === used && r!.state === 'connected') {
      this.core.db.run(`UPDATE connectors SET state = 'needs_login', error = :why WHERE slug = :slug`, { slug, why: s.key ? 'The key no longer works' : 'Signed out' })
      this.core.log.warn('connector needs a login', { slug })
      this.publish(slug)
    }
    return new PrincipiaError('forbidden', `${name} is signed out. Ask the owner to connect it again in Principia, under Connections.`)
  }

  // ---- MCP -----------------------------------------------------------------------------------------------------

  private initParams() {
    return { protocolVersion: MCP_VERSION, capabilities: {}, clientInfo: { name: 'Principia', version: '2' } }
  }

  private call(url: string, secret: Secret, message: unknown, extra: Record<string, string> = {}): Promise<Response> {
    const bearer = secret.key ?? secret.access
    return this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...extra },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(CALL_MS),
    }).catch(() => {
      throw new PrincipiaError('unavailable', `could not reach ${new URL(url).host}`)
    })
  }

  /** Says hello as an agent would and counts the tools: proof the login works. Null: it would not list them. */
  private async hello(url: string, secret: Secret): Promise<number | null> {
    const init = await this.call(url, secret, { jsonrpc: '2.0', id: 1, method: 'initialize', params: this.initParams() })
    if (init.status === 401 || init.status === 403) throw new PrincipiaError('forbidden', secret.key ? 'That key was not accepted.' : 'The app refused the login.')
    const hi = init.ok ? await reply(init, 1) : null
    if (!hi?.result) throw new PrincipiaError('unavailable', `that address does not answer like an MCP server (HTTP ${init.status})`)
    const session = init.headers.get('mcp-session-id')
    const h = { 'mcp-protocol-version': text((hi.result as Record<string, unknown>).protocolVersion) ?? MCP_VERSION, ...(session ? { 'mcp-session-id': session } : {}) }
    try {
      await (await this.call(url, secret, { jsonrpc: '2.0', method: 'notifications/initialized' }, h)).body?.cancel()
      let n = 0
      let cursor: string | undefined
      for (let page = 0; page < 20; page++) {
        const id = page + 2
        const r = (await reply(await this.call(url, secret, { jsonrpc: '2.0', id, method: 'tools/list', params: cursor ? { cursor } : {} }, h), id))?.result as { tools?: unknown[]; nextCursor?: unknown } | undefined
        if (!Array.isArray(r?.tools)) return page ? n : null
        n += r.tools.length
        cursor = text(r.nextCursor)
        if (!cursor) break
      }
      return n
    } catch {
      return null
    }
  }

  /** An agent's MCP request, passed on with the login added. The answer streams back as it comes. */
  async forward(slug: string, req: { method: string; headers: Headers; body: string | null; signal: AbortSignal }): Promise<Response> {
    const r = this.row(slug)
    if (!r) throw new PrincipiaError('not_found', `${slug} is not connected`)
    let secret = this.secret(slug)
    const bearer = () => secret.key ?? secret.access
    if (r.state !== 'connected') throw this.signedOut(slug, bearer())
    if (secret.expiresAt && secret.expiresAt - EARLY_MS < this.core.clock.now()) secret = await this.renew(slug, secret.access)
    const send = () => {
      const headers: Record<string, string> = {}
      for (const k of ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) {
        const v = req.headers.get(k)
        if (v) headers[k] = v
      }
      const b = bearer()
      if (b) headers.authorization = `Bearer ${b}`
      return this.fetchImpl(String(r.url), { method: req.method, headers, ...(req.body === null ? {} : { body: req.body }), signal: req.signal }).catch(() => {
        throw new PrincipiaError('unavailable', `${String(r.name)} did not answer`)
      })
    }
    let res = await send()
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined)
      if (secret.key || !secret.access) throw this.signedOut(slug, bearer())
      secret = await this.renew(slug, secret.access)
      res = await send()
      if (res.status === 401) {
        await res.body?.cancel().catch(() => undefined)
        throw this.signedOut(slug, bearer())
      }
    }
    const headers = new Headers({ 'cache-control': 'no-store' })
    for (const k of ['content-type', 'mcp-session-id', 'mcp-protocol-version', 'retry-after']) {
      const v = res.headers.get(k)
      if (v) headers.set(k, v)
    }
    return new Response(res.body, { status: res.status, headers })
  }
}

/** The owner's own client, with the way to show its secret that the app takes. */
function ownClient(own: { id: string; secret?: string }, meta: Meta): Client {
  if (!own.secret) return { id: own.id, method: 'none' }
  return { id: own.id, secret: own.secret, method: meta.token_endpoint_auth_methods_supported?.includes('client_secret_post') ? 'client_secret_post' : 'client_secret_basic' }
}

/** The JSON-RPC answer to request `id`, from a JSON body or an event stream (read only as far as needed). */
async function reply(res: Response, id: number): Promise<{ result?: unknown } | null> {
  if (!res.ok || !res.body) return null
  const mine = (raw: string): { result?: unknown } | null => {
    try {
      const j = JSON.parse(raw) as { id?: unknown; result?: unknown }
      return j.id === id ? j : null
    } catch {
      return null
    }
  }
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) return mine(await res.text())
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      buf += done ? '\n\n' : dec.decode(value, { stream: true })
      const parts = buf.split(/\r?\n\r?\n/)
      buf = parts.pop()!
      for (const p of parts) {
        const hit = mine(p.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n'))
        if (hit) return hit
      }
      if (done) return null
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
