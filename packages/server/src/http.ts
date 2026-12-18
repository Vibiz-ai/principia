/**
 * principiad's HTTP API (Hono): POST /v1/cmd, POST /v1/hook, GET /v1/health, the web client at /. One app per
 * transport: the unix socket (0600, the owner's CLI on the server) is the owner without a token; TCP callers
 * authenticate with a bearer token (device, agent or share).
 */
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { Hono } from 'hono'
import { HookRequest, MAX_REQUEST_BYTES, PROTOCOL_VERSION, PrincipiaError, HEADERS, API_PATHS, ERROR_CODES } from '@principia/protocol'
import type { Caller } from './auth.ts'
import type { Agents } from './agents.ts'
import type { Dispatcher } from './dispatch.ts'
import type { Logger } from './log.ts'

export type Transport = 'unix' | 'tcp'

export interface HttpDeps {
  dispatcher: Dispatcher
  agents: Agents
  log: Logger
  /** bearer token -> caller (throws unauthorized / revoked) */
  resolveBearer: (token: string) => Caller
  webDir: string | null
}

export function bearerOf(header: string | undefined | null): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '')
  return m ? m[1]! : null
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
}

export function buildApp(d: HttpDeps, transport: Transport): Hono {
  const app = new Hono()

  const callerFor = (auth: string | undefined): Caller => {
    if (transport === 'unix') return { kind: 'owner', deviceId: null }
    const token = bearerOf(auth)
    return token ? d.resolveBearer(token) : { kind: 'public' }
  }

  async function readBody(req: Request): Promise<string> {
    const len = Number(req.headers.get('content-length') ?? 0)
    if (len > MAX_REQUEST_BYTES) throw new PrincipiaError('too_large', 'the request is over the size cap')
    const text = await req.text()
    if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) throw new PrincipiaError('too_large', 'the request is over the size cap')
    return text
  }

  app.get(API_PATHS.health, (c) => c.json({ ok: true, protocol: PROTOCOL_VERSION }))

  app.post(API_PATHS.cmd, async (c) => {
    let raw: unknown = null
    try {
      const text = await readBody(c.req.raw)
      try {
        raw = JSON.parse(text)
      } catch {
        throw new PrincipiaError('bad_request', 'the body is not JSON')
      }
      const caller = callerFor(c.req.header(HEADERS.authorization))
      const a = await d.dispatcher.handle(raw, caller, c.req.header(HEADERS.protocol) ?? null)
      return c.json(a.body, a.http as 200)
    } catch (e) {
      const a = d.dispatcher.reject(raw, e)
      return c.json(a.body, a.http as 400)
    }
  })

  app.post(API_PATHS.hook, async (c) => {
    try {
      const caller = callerFor(c.req.header(HEADERS.authorization))
      if (caller.kind !== 'agent') throw new PrincipiaError('unauthorized', 'hooks need the agent’s own token')
      const parsed = HookRequest.safeParse(JSON.parse(await readBody(c.req.raw)))
      if (!parsed.success) throw new PrincipiaError('invalid_args', 'not a valid hook request', { details: parsed.error.issues })
      return c.json(await d.agents.hook(parsed.data, caller.agent))
    } catch (e) {
      const err = PrincipiaError.from(e)
      if (err.code === 'internal') d.log.error('hook failed', { error: err })
      return c.json({ error: err.toJSON() }, ERROR_CODES[err.code].http as 400)
    }
  })

  app.get('*', async (c) => {
    if (!d.webDir || !existsSync(d.webDir)) return c.text('principiad is running. The web client is not installed (PRINCIPIA_WEB_DIR).', 200)
    const path = normalize(decodeURIComponent(new URL(c.req.url).pathname)).replace(/^(\.\.[/\\])+/, '')
    let file = join(d.webDir, path)
    if (!file.startsWith(d.webDir) || !existsSync(file) || !statSync(file).isFile()) file = join(d.webDir, 'index.html')
    try {
      const body = await readFile(file)
      return c.body(body, 200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' })
    } catch {
      return c.text('not found', 404)
    }
  })

  return app
}
