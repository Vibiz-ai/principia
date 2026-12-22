/**
 * The web client (packages/web/dist) served at `/` by the relay, so a browser with no Tailscale can open Principia
 * and reach principiad through the E2E tunnel (the page dials this same origin). Static files only: the relay
 * still holds no keys and sees ciphertext only.
 *
 *  - SPA fallback: an unknown path without a file extension gets index.html; a missing asset is a plain 404
 *  - index.html: no-cache (a redeploy is picked up at once); /assets/* (Vite's content-hashed names): one year,
 *    immutable; other files: one hour
 *  - a strict CSP: scripts from this origin only, connections to this origin (https + its wss), no framing
 *  - /v1/* is never the web app: those paths keep the relay's JSON 404
 */
import { readFile, stat } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import type { Context, Hono } from 'hono'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
}

export const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable'
export const CACHE_INDEX = 'no-cache'
export const CACHE_OTHER = 'public, max-age=3600'

const HOST_RE = /^[A-Za-z0-9.-]+(:\d{1,5})?$/

/**
 * The page's CSP. connect-src names this origin's wss:// explicitly (older Safari does not let 'self' cover
 * WebSockets); the host comes from the request and is only used when it is a plain host[:port].
 */
export function webCsp(host: string | undefined, secure: boolean): string {
  const ws = host && HOST_RE.test(host) ? ` ${secure ? 'wss' : 'ws'}://${host}` : ''
  return [
    "default-src 'self'",
    "script-src 'self'",
    // React and xterm.js set styles from script (xterm adds a <style> element for its theme)
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${ws}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function serveWeb(app: Hono<any>, webDir: string): void {
  const root = resolve(webDir)

  const handler = async (c: Context) => {
    const url = new URL(c.req.url)
    if (url.pathname === '/v1' || url.pathname.startsWith('/v1/')) return c.json({ error: { code: 'not_found', message: 'no such route' } }, 404)
    let path: string
    try {
      path = decodeURIComponent(url.pathname)
    } catch {
      return c.text('bad path', 400)
    }
    if (path.includes('\0')) return c.text('bad path', 400)
    let file = resolve(root, '.' + path)
    // never outside the web root
    if (file !== root && !file.startsWith(root + sep)) return c.text('not found', 404)
    let isFile = false
    try {
      isFile = (await stat(file)).isFile()
    } catch {
      isFile = false
    }
    if (!isFile) {
      // a missing asset is a 404, not index.html served as JavaScript
      if (extname(path) && extname(path) !== '.html') return c.text('not found', 404)
      file = resolve(root, 'index.html')
    }
    let body: Buffer
    try {
      body = await readFile(file)
    } catch {
      return c.text('the web client is not installed on this relay', 404)
    }
    const isIndex = file === resolve(root, 'index.html')
    const rel = file.slice(root.length).split(sep).join('/')
    const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() ?? url.protocol.replace(':', '')
    const headers: Record<string, string> = {
      'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': isIndex ? CACHE_INDEX : rel.startsWith('/assets/') ? CACHE_IMMUTABLE : CACHE_OTHER,
      'content-security-policy': webCsp(c.req.header('host'), proto === 'https'),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'cross-origin-opener-policy': 'same-origin',
    }
    if (c.req.method === 'HEAD') return c.body(null, 200, headers)
    return c.body(new Uint8Array(body), 200, headers)
  }
  app.get('*', handler)
}
