import path from 'node:path'

/**
 * node-pty from the path the app itself uses. The packaged daemon runs from app.asar.unpacked, and node-pty finds its
 * spawn-helper by turning "app.asar" into "app.asar.unpacked" in its own path: loaded from the unpacked copy, that
 * becomes "app.asar.unpacked.unpacked" and every spawn fails (posix_spawnp). Loaded through app.asar (Electron reads it
 * as node too, and loads the native part from the unpacked copy) the helper path comes out right.
 */
export function nodePtyPath(scriptDir: string): string {
  const marker = `${path.sep}app.asar.unpacked${path.sep}`
  const i = scriptDir.indexOf(marker)
  if (i < 0) return 'node-pty'
  return path.join(scriptDir.slice(0, i), 'app.asar', 'node_modules', 'node-pty')
}
