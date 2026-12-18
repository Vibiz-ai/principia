/**
 * Bundle the long-running relay (src/main.ts: HTTP + WebSocket tunnel + purge) into one file for a container:
 *   packages/relay/.container/relay.mjs
 * Everything is bundled (the workspace @principia/protocol, zod, hono, ws, pg); only optional native addons stay
 * out. Run: pnpm --filter @principia/relay bundle:server (the Dockerfile does this in its build stage).
 */
import { build } from 'esbuild'
import { mkdirSync, rmSync } from 'node:fs'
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
console.log(`server bundle ready in ${out}`)
