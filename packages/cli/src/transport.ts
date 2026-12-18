/**
 * How the CLI reaches principiad, in this order:
 *   1. --url / --socket flags
 *   2. $PRINCIPIA_URL + $PRINCIPIA_TOKEN (agents get these at spawn, protocol AGENT_ENV)
 *   3. principiad's unix socket on this machine (the owner's CLI on the server), with the owner token principiad
 *      writes next to it (OWNER_TOKEN_NAME, 0600), read here on its own; an explicit or agent token wins
 *   4. the saved login ($XDG_CONFIG_HOME/principia/cli.json: {url, token}, a device token) — `principia login`
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  AGENT_ENV,
  API_PATHS,
  CmdResponse,
  HEADERS,
  MAX_RESPONSE_BYTES,
  PROTOCOL_VERSION,
  PrincipiaError,
  OWNER_TOKEN_NAME,
  SERVER_SOCKET_NAME,
  type CmdRequest,
} from '@principia/protocol'

export type Env = Record<string, string | undefined>

/** principiad's own unix socket: `<runDir>/principiad-v2.sock` (protocol SERVER_SOCKET_NAME). */
export { SERVER_SOCKET_NAME }

export type Endpoint =
  | { kind: 'socket'; path: string; token?: string }
  | { kind: 'http'; url: string; token?: string }

export interface ConnectOpts {
  url?: string
  socket?: string
  authToken?: string
}

export function configPath(env: Env): string {
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config')
  return join(base, 'principia', 'cli.json')
}

export function readLogin(env: Env): { url: string; token?: string } | null {
  const p = configPath(env)
  if (!existsSync(p)) return null
  try {
    const j = JSON.parse(readFileSync(p, 'utf8')) as { url?: unknown; token?: unknown }
    if (typeof j.url !== 'string') return null
    return { url: j.url, ...(typeof j.token === 'string' ? { token: j.token } : {}) }
  } catch {
    return null
  }
}

/** Saves {url, token} with mode 0600 (the token is a device token). */
export function writeLogin(env: Env, login: { url: string; token?: string }): string {
  const p = configPath(env)
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 })
  writeFileSync(p, JSON.stringify(login, null, 2) + '\n', { mode: 0o600 })
  chmodSync(p, 0o600)
  return p
}

/** Where principiad's socket may be: $PRINCIPIA_RUN_DIR, /run/principia (system unit), $XDG_RUNTIME_DIR/principia (user unit), ~/.principia/run (macOS). */
export function socketCandidates(env: Env): string[] {
  const dirs: string[] = []
  if (env.PRINCIPIA_RUN_DIR) dirs.push(env.PRINCIPIA_RUN_DIR)
  dirs.push('/run/principia')
  if (env.XDG_RUNTIME_DIR) dirs.push(join(env.XDG_RUNTIME_DIR, 'principia'))
  dirs.push(join(env.HOME || homedir(), '.principia', 'run'))
  return dirs.map((d) => join(d, SERVER_SOCKET_NAME))
}

/** The owner token next to a socket (principiad rewrites it on every start), or null when it is not readable. */
export function readOwnerToken(socketPath: string): string | null {
  try {
    const t = readFileSync(join(dirname(socketPath), OWNER_TOKEN_NAME), 'utf8').trim()
    return t || null
  } catch {
    return null
  }
}

/** On the socket, a caller with no token of its own (not an agent, no --auth-token) uses the owner token. */
function socketEndpoint(path: string, token: string | undefined, ownerToken: (p: string) => string | null): Endpoint {
  const t = token ?? ownerToken(path) ?? undefined
  return { kind: 'socket', path, ...(t ? { token: t } : {}) }
}

export function resolveEndpoint(
  opts: ConnectOpts,
  env: Env,
  exists: (p: string) => boolean = existsSync,
  ownerToken: (socketPath: string) => string | null = readOwnerToken,
): Endpoint {
  const token = opts.authToken ?? env[AGENT_ENV.token]
  if (opts.socket) return socketEndpoint(opts.socket, token, ownerToken)
  if (opts.url) return { kind: 'http', url: opts.url, ...(token ? { token } : {}) }
  const envUrl = env[AGENT_ENV.url]
  if (envUrl) return { kind: 'http', url: envUrl, ...(token ? { token } : {}) }
  const sock = socketCandidates(env).find(exists)
  if (sock) return socketEndpoint(sock, token, ownerToken)
  const login = readLogin(env)
  if (login) {
    const t = opts.authToken ?? login.token
    return { kind: 'http', url: login.url, ...(t ? { token: t } : {}) }
  }
  throw new PrincipiaError('unavailable', 'no principiad to talk to', {
    hint: `start it with "principia serve", or set ${AGENT_ENV.url}, or "principia login --url <url> --auth-token <device token>"`,
  })
}

export interface RawResponse {
  status: number
  body: string
}

/** One HTTP exchange over the socket or TCP. Network failures throw PrincipiaError('unavailable' | 'timeout'). */
export function exchange(ep: Endpoint, method: 'GET' | 'POST', path: string, body: string | null, timeoutMs: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { [HEADERS.protocol]: PROTOCOL_VERSION, accept: 'application/json' }
    if (ep.token) headers[HEADERS.authorization] = `Bearer ${ep.token}`
    if (body !== null) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(Buffer.byteLength(body))
    }
    let req
    if (ep.kind === 'socket') {
      req = httpRequest({ socketPath: ep.path, path, method, headers })
    } else {
      let u: URL
      try {
        // keep any base path the URL has (e.g. behind a proxy prefix)
        u = new URL(ep.url.replace(/\/+$/, '') + path)
      } catch {
        reject(new PrincipiaError('bad_request', `not a URL: ${ep.url}`))
        return
      }
      const fn = u.protocol === 'https:' ? httpsRequest : httpRequest
      req = fn(u, { method, headers })
    }
    let done = false
    const finish = (err: Error | null, res?: RawResponse): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(res!)
    }
    const timer = setTimeout(() => {
      req.destroy()
      finish(new PrincipiaError('timeout', `principiad did not answer within ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    req.on('error', (e: NodeJS.ErrnoException) => {
      finish(new PrincipiaError('unavailable', `cannot reach principiad (${e.code ?? e.message})`, { hint: where(ep) }))
    })
    req.on('response', (res: IncomingMessage) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_RESPONSE_BYTES + 64 * 1024) {
          req.destroy()
          finish(new PrincipiaError('too_large', 'principiad answered more than the size cap'))
          return
        }
        chunks.push(c)
      })
      res.on('end', () => finish(null, { status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', (e) => finish(new PrincipiaError('unavailable', `connection broke: ${e.message}`)))
    })
    if (body !== null) req.write(body)
    req.end()
  })
}

const where = (ep: Endpoint): string => (ep.kind === 'socket' ? `socket ${ep.path}` : ep.url)

/** POST /v1/cmd. Answers the parsed envelope; a body that is not an envelope is an `internal` error. */
export async function sendCmd(ep: Endpoint, req: CmdRequest, timeoutMs: number): Promise<CmdResponse> {
  const raw = await exchange(ep, 'POST', API_PATHS.cmd, JSON.stringify(req), timeoutMs)
  let json: unknown
  try {
    json = JSON.parse(raw.body)
  } catch {
    throw new PrincipiaError('internal', `principiad answered HTTP ${raw.status} with a non-JSON body`, { details: raw.body.slice(0, 200) })
  }
  const parsed = CmdResponse.safeParse(json)
  if (!parsed.success) {
    throw new PrincipiaError('internal', `principiad answered HTTP ${raw.status} with an unexpected body`, { details: parsed.error.issues.slice(0, 5) })
  }
  return parsed.data
}
