/**
 * Bundle the long-running relay (src/main.ts: HTTP + WebSocket tunnel + purge) into one file for a container:
 *   packages/relay/.container/relay.mjs
 *   packages/relay/.container/web/   the built web client (packages/web/dist), served at `/` with RELAY_WEB_DIR
 * Everything is bundled (the workspace @principia/protocol, zod, hono, ws, pg); only optional native addons stay
 * out. Run: pnpm --filter @principia/relay build (web build + this), as the Dockerfile does in its build stage.
 * `bundle:server` alone copies whatever packages/web/dist holds and refuses to ship without one unless
 * RELAY_BUNDLE_NO_WEB=1.
 */
import { build } from 'esbuild'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, '.container')
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
await build({
  entryPoints: [join(root, 'src/main.ts')],
  outfile: join(out, 'relay.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // optional native speedups of ws and pg: never installed, never required at run time
  external: ['bufferutil', 'utf-8-validate', 'pg-native'],
  // CommonJS deps (pg, ws) call require(): give the ESM bundle one
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'info',
})
const webDist = join(root, '..', 'web', 'dist')
if (existsSync(join(webDist, 'index.html'))) {
  cpSync(webDist, join(out, 'web'), { recursive: true })
  console.log(`web client copied from ${webDist}`)
} else if (process.env.RELAY_BUNDLE_NO_WEB !== '1') {
  console.error(`no web build at ${webDist}: run pnpm --filter @principia/web build first (or RELAY_BUNDLE_NO_WEB=1)`)
  process.exit(1)
}
console.log(`server bundle ready in ${out}`)
