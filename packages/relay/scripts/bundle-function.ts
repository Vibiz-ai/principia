/**
 * Build the folder that `vibiz deploy` uploads for the function half of the relay (push + mailbox + purge cron):
 *   packages/relay/.deploy/{src/index.js, package.json, vibiz.json}
 * The workspace package @principia/protocol is not on npm, so it (and zod) are bundled in; hono and pg stay real
 * dependencies so the host detects Hono and installs pg. Run: pnpm --filter @principia/relay bundle:function
 * then, once a thelastapi project exists for it: cd packages/relay/.deploy && vibiz deploy (NOT done by this script).
 */
import { build } from 'esbuild'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, '.deploy')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }

rmSync(out, { recursive: true, force: true })
mkdirSync(join(out, 'src'), { recursive: true })
await build({
  entryPoints: [join(root, 'src/function.ts')],
  outfile: join(out, 'src/index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['hono', 'hono/*', 'pg', 'pg-native'],
  logLevel: 'info',
})
writeFileSync(
  join(out, 'package.json'),
  JSON.stringify(
    {
      name: 'principia-relay',
      private: true,
      type: 'module',
      main: 'src/index.js',
      engines: { node: '>=22.18' },
      dependencies: { hono: pkg.dependencies.hono, pg: pkg.dependencies.pg },
    },
    null,
    2,
  ) + '\n',
)
copyFileSync(join(root, 'vibiz.json'), join(out, 'vibiz.json'))
console.log(`function bundle ready in ${out}`)
