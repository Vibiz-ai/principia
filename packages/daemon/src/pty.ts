/**
 * node-pty, loaded once at daemon start (an upgrade that replaces files under a running daemon cannot break it later).
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

/** The node-pty surface the daemon uses. */
export interface PtyLike {
  pid: number
  onData(cb: (d: string) => void): unknown
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown
  write(d: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}

export type SpawnPty = (file: string, args: string[], opts: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }) => PtyLike

export function loadNodePty(): SpawnPty {
  const require = createRequire(import.meta.url)
  let dir: string
  try {
    dir = path.dirname(require.resolve('node-pty/package.json'))
  } catch (e) {
    throw new Error(`node-pty is not installed: ${String(e)}`)
  }
  // node-pty's own post-install sets the exec bit on spawn-helper; pnpm skips build scripts unless approved, and
  // without the bit every spawn fails with posix_spawnp. Set it here, once.
  for (const helper of [path.join(dir, 'build', 'Release', 'spawn-helper'), path.join(dir, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper')]) {
    try {
      const st = fs.statSync(helper)
      if ((st.mode & 0o111) !== 0o111) fs.chmodSync(helper, 0o755)
    } catch {
      /* not this layout */
    }
  }
  let mod: { spawn(file: string, args: string[], opts: Record<string, unknown>): PtyLike }
  try {
    mod = require('node-pty') as typeof mod
  } catch (e) {
    throw new Error(
      `node-pty's native module does not load (${e instanceof Error ? e.message : String(e)}). On Linux it is built from source: ` +
        'allow its build script (pnpm onlyBuiltDependencies: node-pty) and run `pnpm rebuild node-pty` with python3, make and g++ installed.',
    )
  }
  return (file, args, opts) => mod.spawn(file, args, opts)
}
