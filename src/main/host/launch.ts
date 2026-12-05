/**
 * CLI-FIRST.md §13.3: starting the session daemon. The app's own binary as node (ELECTRON_RUN_AS_NODE=1) runs
 * out/main/session-daemon.js (asar-unpacked in the packaged app, so an update that swaps the bundle never pulls a file
 * from under it), detached: a new session and process group, no terminal, output in <userData>/logs/daemon.log. Its env
 * is the app's without anything that would make it look like a session (HIVE_SPAWN_ID, a token) or like the app.
 * No Electron imports.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** Env names never passed to the daemon: a session's tag and token, Electron's own switches, the dev founder token. */
const DROP = /^(HIVE_SPAWN_ID|HIVE_SESSION_ID|HIVE_USER_DATA|HIVE_LIVE_DIR|PRINCIPIA_TOKEN|PRINCIPIA_SOCKET|PRINCIPIA_SCHEMA|PRINCIPIA_HEADLESS|HIVE_DEV_FOUNDER_CLI|ELECTRON_RUN_AS_NODE|ELECTRON_NO_ATTACH_CONSOLE|ELECTRON_ENABLE_LOGGING|XPC_SERVICE_NAME|HIVE_SERVICE_LABEL)$/

export function daemonEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && !DROP.test(k)) out[k] = v
  out.ELECTRON_RUN_AS_NODE = '1'
  return out
}

/** out/main/session-daemon.js next to the main bundle; the asar-unpacked copy when there is one. */
export function daemonScriptPath(mainDir: string): string {
  const p = path.join(mainDir, 'session-daemon.js')
  const unpacked = p.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`)
  return unpacked !== p && fs.existsSync(unpacked) ? unpacked : p
}

/** mtime+size of the daemon script (matches scriptBuild in src/daemon/main.ts). */
export function scriptBuildOf(file: string): string | null {
  try {
    const st = fs.statSync(file)
    return `${Math.floor(st.mtimeMs).toString(36)}.${st.size.toString(36)}`
  } catch {
    return null
  }
}

export interface LaunchOptions {
  execPath: string
  script: string
  userData: string
  version: string
  env: NodeJS.ProcessEnv
  /** the peer addon's path for the daemon (packaged: Contents/Resources/native/peercred.node) */
  peerCred?: string | null
}

/** Starts the daemon and lets go of it (it is not this process's child in any way that matters). */
export async function launchDaemon(o: LaunchOptions): Promise<number> {
  if (!fs.existsSync(o.script)) throw new Error(`the session daemon is missing (${o.script})`)
  const logs = path.join(o.userData, 'logs')
  fs.mkdirSync(logs, { recursive: true, mode: 0o700 })
  const fd = fs.openSync(path.join(logs, 'daemon.log'), 'a', 0o600)
  try {
    const env = daemonEnv(o.env)
    if (o.peerCred) env.PRINCIPIA_PEERCRED = o.peerCred
    const child = spawn(o.execPath, [o.script, '--user-data', o.userData, '--version', o.version], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env,
      cwd: o.userData
    })
    const pid = await new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('spawn', () => resolve(child.pid ?? 0))
    })
    child.unref()
    return pid
  } finally {
    fs.closeSync(fd)
  }
}
