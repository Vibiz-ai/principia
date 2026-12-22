/** Serves the bundled web client at app://principia/ : files from one folder, SPA fallback, a strict CSP. */
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

/** `localPort`: the Mac's own principiad ("This Mac"), reached directly at http/ws://127.0.0.1:<port> */
export function csp(relayUrl: string, localPort: number | null = null): string {
  const u = new URL(relayUrl)
  const ws = `${u.protocol === 'http:' ? 'ws:' : 'wss:'}//${u.host}`
  const local = localPort ? ` http://127.0.0.1:${localPort} ws://127.0.0.1:${localPort}` : ''
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' ${u.origin} ${ws}${local}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
}

/** Resolves a request path inside `root`; null when it would escape it. */
export function resolveInside(root: string, pathname: string): string | null {
  let p: string
  try {
    p = decodeURIComponent(pathname)
  } catch {
    return null
  }
  const full = normalize(join(root, p))
  return full === root || full.startsWith(root.endsWith(sep) ? root : root + sep) ? full : null
}

export async function serve(root: string, url: string, relayUrl: string, localPort: number | null = null): Promise<Response> {
  const { pathname } = new URL(url)
  const headers = { 'content-security-policy': csp(relayUrl, localPort), 'x-content-type-options': 'nosniff' }
  const file = pathname === '/' ? join(root, 'index.html') : resolveInside(root, pathname)
  if (!file) return new Response('not found', { status: 404, headers })
  try {
    const body = await readFile(file)
    return new Response(body, { headers: { ...headers, 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' } })
  } catch {
    // a route of the app (or a missing asset): the app handles it; assets with an extension 404
    if (extname(pathname)) return new Response('not found', { status: 404, headers })
    const body = await readFile(join(root, 'index.html'))
    return new Response(body, { headers: { ...headers, 'content-type': TYPES['.html']! } })
  }
}
