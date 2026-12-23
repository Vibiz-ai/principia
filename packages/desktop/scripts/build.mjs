// bundles the main process and the preload into out/ (CommonJS, electron external), and principiad, the session
// daemon and the CLI into out-server/ for "This Mac" (the app ships it as Resources/server)
import { build } from 'esbuild'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkgs = join(root, '..')
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], logLevel: 'warning' }
await build({ ...common, entryPoints: [join(root, 'src/main.ts')], outfile: join(root, 'out/main.cjs') })
await build({ ...common, entryPoints: [join(root, 'src/preload.ts')], outfile: join(root, 'out/preload.cjs') })
// the session reader's worker thread (session-sync.ts), loaded with eval from inside app.asar
await build({ ...common, entryPoints: [join(root, 'src/session-worker.ts')], outfile: join(root, 'out/session-worker.cjs') })

// ---- the local server: three ESM bundles next to node-pty (native, kept outside the bundle) ----------------------
const out = join(root, 'out-server')
rmSync(out, { recursive: true, force: true })
mkdirSync(join(out, 'bin'), { recursive: true })
const version = JSON.parse(readFileSync(join(pkgs, 'daemon', 'package.json'), 'utf8')).version
// the daemon reads ../package.json (its version) relative to its own file
writeFileSync(join(out, 'package.json'), JSON.stringify({ name: 'principia-local-server', version, private: true }, null, 2) + '\n')
const server = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // native: node-pty (shipped below); optional speedups of ws never installed
  external: ['node-pty', 'bufferutil', 'utf-8-validate'],
  banner: {
    js: [
      "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
      // started with ELECTRON_RUN_AS_NODE=1: never hand that on to the processes this one starts
      'delete process.env.ELECTRON_RUN_AS_NODE;',
      // NODE_PATH (where node-pty is) was read at startup; the processes this one starts do not get it
      'delete process.env.NODE_PATH;',
    ].join('\n'),
  },
  logLevel: 'warning',
}
await build({ ...server, entryPoints: [join(pkgs, 'server/src/main.ts')], outfile: join(out, 'bin/principiad.mjs') })
await build({ ...server, entryPoints: [join(pkgs, 'daemon/src/main.ts')], outfile: join(out, 'bin/daemon.mjs') })
await build({ ...server, entryPoints: [join(pkgs, 'cli/src/main.ts')], outfile: join(out, 'bin/principia.mjs') })

const ptyDir = dirname(createRequire(join(pkgs, 'daemon', 'package.json')).resolve('node-pty/package.json'))
// not node_modules/: electron-builder drops that from extraResources; the daemon finds it through NODE_PATH
const ptyOut = join(out, 'modules', 'node-pty')
mkdirSync(ptyOut, { recursive: true })
cpSync(join(ptyDir, 'package.json'), join(ptyOut, 'package.json'))
cpSync(join(ptyDir, 'lib'), join(ptyOut, 'lib'), { recursive: true, filter: (f) => !/\.(map|test\.js)$/.test(f) && !f.endsWith('.test.js') })
const arch = `${process.platform}-${process.arch}`
cpSync(join(ptyDir, 'prebuilds', arch), join(ptyOut, 'prebuilds', arch), { recursive: true })
console.log('desktop: out/main.cjs out/preload.cjs out/session-worker.cjs out-server/{bin/principiad.mjs,bin/daemon.mjs,bin/principia.mjs,modules/node-pty}')
