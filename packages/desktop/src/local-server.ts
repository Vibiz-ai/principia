/**
 * "This Mac": the Mac app can run its own principiad and session daemon, as the user, so agents run on the MacBook
 * instead of (or as well as) the VM. Off by default; the owner turns it on in Connections → Servers.
 *
 * Runtime: Electron's own Node (process.execPath with ELECTRON_RUN_AS_NODE=1). Electron 39 carries Node 22 with
 * node:sqlite, and node-pty 1.1 is an N-API addon, so the same prebuilt pty.node loads in it without a rebuild.
 * PRINCIPIA_DESKTOP_NODE=/path/to/node uses another Node instead (it must be 22.13+).
 *
 * Layout (~/Library/Application Support/Principia 2/server): the database and agents' files, run/ (0700: the
 * sockets and the owner token), bin/principia (a CLI shim), principiad.log and daemon.log.
 *
 * Lifetime: principiad is the app's child and stops when the app quits. The session daemon is started detached and
 * holds the agents' terminals: on quit it keeps running while agents are still running (principiad re-attaches them
 * at the next start, like after a restart on the VM) and is stopped when nothing runs.
 *
 * Everything with side effects comes in through `LocalServerDeps`, so the logic is tested with fakes.
 */
import { generateKeyPairSync } from 'node:crypto'
import { join } from 'node:path'

export const DEFAULT_LOCAL_PORT = 7433
/** macOS caps a unix socket path at 104 bytes (sun_path), NUL included */
export const MAX_SOCKET_PATH = 103
const LONGEST_SOCKET_NAME = 'daemon-v2-retired-4194304.sock'

export type LocalStatus = 'off' | 'starting' | 'running' | 'stopping' | 'error'

/** What the renderer sees (never the token: that has its own call). */
export interface LocalServerState {
  enabled: boolean
  status: LocalStatus
  /** http://127.0.0.1:<port> once running */
  url: string | null
  port: number | null
  error: string | null
  logFile: string
  cliShim: string
  /** the device id the app paired as */
  deviceId: string | null
}

export interface LocalPaths {
  dataDir: string
  runDir: string
  binDir: string
  cliShim: string
  logFile: string
  daemonLogFile: string
  pidFile: string
}

/**
 * Where the local server keeps things, under the app's own folder. When the sockets' path would be too long for
 * macOS (a long user name), the run dir moves to /tmp/principia-2-<uid> (still 0700 and checked by principiad).
 */
export function localPaths(userData: string, uid: number): LocalPaths {
  const dataDir = join(userData, 'server')
  let runDir = join(dataDir, 'run')
  if (join(runDir, LONGEST_SOCKET_NAME).length > MAX_SOCKET_PATH) runDir = `/tmp/principia-2-${uid}`
  const binDir = join(dataDir, 'bin')
  return {
    dataDir,
    runDir,
    binDir,
    cliShim: join(binDir, 'principia'),
    logFile: join(dataDir, 'principiad.log'),
    daemonLogFile: join(dataDir, 'daemon.log'),
    pidFile: join(runDir, 'principiad.pid'),
  }
}

/** Folders a Mac keeps CLIs in, added after the login shell's PATH (Homebrew, ~/.local/bin for Claude Code, npm). */
export function extraPathDirs(home: string): string[] {
  return [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.bun', 'bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
}

export function mergePath(...parts: Array<string | null | undefined | string[]>): string {
  const out: string[] = []
  for (const p of parts) {
    if (!p) continue
    for (const d of Array.isArray(p) ? p : p.split(':')) if (d && !out.includes(d)) out.push(d)
  }
  return out.join(':')
}

const MARK = '__PRINCIPIA_PATH__'

/** The text between the markers (a login shell's rc files may print anything around it); null if absent. */
export function parseMarkedPath(stdout: string): string | null {
  const a = stdout.indexOf(MARK)
  const b = a < 0 ? -1 : stdout.indexOf(MARK, a + MARK.length)
  if (a < 0 || b < 0) return null
  const p = stdout.slice(a + MARK.length, b).trim()
  return p || null
}

export type RunFn = (file: string, args: string[], timeoutMs: number) => Promise<string>

/**
 * The PATH agents get. An app opened from Finder has launchd's minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin), so
 * claude, codex and gh would not be found: ask the owner's login shell once (`zsh -ilc`), then add the usual
 * folders. If the shell fails or hangs (5 s), the usual folders still make it work.
 */
export async function resolveLoginPath(o: { shell: string | undefined; home: string; current: string | undefined; run: RunFn }): Promise<{ path: string; fromShell: boolean }> {
  const shell = o.shell && o.shell.startsWith('/') ? o.shell : '/bin/zsh'
  let fromShell: string | null = null
  try {
    fromShell = parseMarkedPath(await o.run(shell, ['-ilc', `printf '%s%s%s' '${MARK}' "$PATH" '${MARK}'`], 5000))
  } catch {
    fromShell = null
  }
  return { path: mergePath(fromShell, extraPathDirs(o.home), o.current), fromShell: fromShell !== null }
}

/** The first executable `name` on `path`, or null. */
export function findOnPath(name: string, path: string, isExecutable: (file: string) => boolean): string | null {
  for (const dir of path.split(':')) {
    if (!dir) continue
    const f = join(dir, name)
    if (isExecutable(f)) return f
  }
  return null
}

/** The preferred port if free, else the next free one of `tries`; throws when none is free. */
export async function pickPort(preferred: number, isFree: (port: number) => Promise<boolean>, tries = 20): Promise<number> {
  for (let p = preferred; p < preferred + tries && p <= 65535; p++) if (await isFree(p)) return p
  throw new Error(`no free port in ${preferred}-${preferred + tries - 1} on 127.0.0.1`)
}

/** How a bundled script runs: Electron's Node (ELECTRON_RUN_AS_NODE) unless another Node is named. */
export function nodeRuntime(execPath: string, override: string | undefined): { file: string; env: Record<string, string> } {
  if (override) return { file: override, env: {} }
  return { file: execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }
}

/** POSIX shell single-quoting. */
export function shq(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

export interface EnvInput {
  paths: LocalPaths
  port: number
  path: string
  webDir: string | null
  /** where node-pty is (Resources/server/modules): the daemon loads it through NODE_PATH */
  nodePath: string
  runtimeEnv: Record<string, string>
  base: NodeJS.ProcessEnv
  bins: { claude: string | null; codex: string | null; gh: string | null; vibiz: string | null }
  serverName: string
}

/**
 * principiad's (and the daemon's) environment: built from scratch, never the app's whole env (no relay URL, so
 * this server stays on the Mac; nothing Electron-specific leaks to agents). Agents get PATH, HOME and the rest from
 * here (principiad copies a fixed list into each agent's env).
 */
export function serverEnv(i: EnvInput): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', '__CF_USER_TEXT_ENCODING']) {
    const v = i.base[k]
    if (v) env[k] = v
  }
  if (!env.LANG) env.LANG = 'en_US.UTF-8'
  Object.assign(env, i.runtimeEnv, {
    PATH: i.path,
    NODE_PATH: i.nodePath,
    PRINCIPIA_DATA_DIR: i.paths.dataDir,
    PRINCIPIA_RUN_DIR: i.paths.runDir,
    PRINCIPIA_PORT: String(i.port),
    PRINCIPIA_SERVER_NAME: i.serverName,
    // Claude Code runs hook commands through a shell: the shim's path has a space ("Principia 2")
    PRINCIPIA_HOOK_BIN: i.paths.cliShim,
    // the app's page (app://principia) calls /v1/cmd cross-origin
    PRINCIPIA_CORS_ORIGINS: 'app://principia',
    // worktree ports well away from the VM's defaults and from the app's own port
    PRINCIPIA_PORT_FIRST: '42000',
    PRINCIPIA_PORT_LAST: '42999',
    // a laptop's disk runs fuller than a VM's: refuse new agents only when it is nearly out of space (VM: 90%)
    PRINCIPIA_DISK_MAX_PCT: '99',
  })
  if (i.webDir) env.PRINCIPIA_WEB_DIR = i.webDir
  if (i.bins.claude) env.PRINCIPIA_CLAUDE_BIN = i.bins.claude
  if (i.bins.codex) env.PRINCIPIA_CODEX_BIN = i.bins.codex
  if (i.bins.gh) env.PRINCIPIA_GH_BIN = i.bins.gh
  if (i.bins.vibiz) env.PRINCIPIA_VIBIZ_BIN = i.bins.vibiz
  // a budget/permission default the owner set for the app wins over principiad's own defaults
  for (const k of ['PRINCIPIA_PERMISSION_MODE', 'PRINCIPIA_DAILY_BUDGET_USD', 'PRINCIPIA_DISK_MAX_PCT', 'ANTHROPIC_API_KEY']) {
    const v = i.base[k]
    if (v) env[k] = v
  }
  return env
}

/** The `principia` CLI shim: the bundled CLI on the same runtime, pointed at this server's run dir. */
export function cliShimScript(o: { runtimeFile: string; runtimeEnv: Record<string, string>; cliScript: string; runDir: string }): string {
  const envs = Object.entries(o.runtimeEnv)
    .map(([k, v]) => `${k}=${shq(v)} `)
    .join('')
  return [
    '#!/bin/sh',
    '# principia CLI for the Principia 2 app\'s own server ("This Mac"). Written by the app at every start.',
    `PRINCIPIA_RUN_DIR="\${PRINCIPIA_RUN_DIR:-${o.runDir.replace(/(["\\$`])/g, '\\$1')}}"`,
    'export PRINCIPIA_RUN_DIR',
    `${envs}exec ${shq(o.runtimeFile)} ${shq(o.cliScript)} "$@"`,
    '',
  ].join('\n')
}

// ---- the app's own device token --------------------------------------------------------------------------------

export interface TokenRecord {
  token: string
  deviceId: string
  /** the server it belongs to (a new data dir is a new server: pair again) */
  serverId: string | null
}

export type CmdCall = (cmd: string, args: Record<string, unknown>) => Promise<{ ok: boolean; result?: unknown; error?: { code: string; message: string } }>

/** Raw 32-byte public keys (base64url), as a device's keys look; the app never signs, so the secrets are dropped. */
export function deviceKeys(): { signPublicKey: string; boxPublicKey: string } {
  const raw = (k: ReturnType<typeof generateKeyPairSync>['publicKey']) => (k.export({ format: 'jwk' }) as { x: string }).x
  return { signPublicKey: raw(generateKeyPairSync('ed25519').publicKey), boxPublicKey: raw(generateKeyPairSync('x25519').publicKey) }
}

/**
 * The app pairs with its own server like any device, once: `device.pair.start` over the 0600 unix socket with the
 * owner token principiad wrote next to it, then `device.pair.complete` over HTTP. The token is kept in the
 * Keychain-encrypted store; a stored one that still works (status answers) is reused.
 */
export async function ensureDeviceToken(o: {
  stored: TokenRecord | null
  /** HTTP /v1/cmd with a bearer token */
  http: (token: string | null) => CmdCall
  /** the unix socket with the owner token */
  owner: CmdCall
  name: string
  keys?: () => { signPublicKey: string; boxPublicKey: string }
}): Promise<TokenRecord> {
  const status = async (token: string) => o.http(token)('status', {})
  if (o.stored) {
    const r = await status(o.stored.token)
    const sid = (r.result as { serverId?: string } | undefined)?.serverId ?? null
    if (r.ok && (o.stored.serverId === null || sid === o.stored.serverId)) return { ...o.stored, serverId: sid }
    if (!r.ok && r.error?.code !== 'unauthorized' && r.error?.code !== 'revoked') throw new Error(`the local server did not answer status: ${r.error?.message ?? 'unknown error'}`)
  }
  const start = await o.owner('device.pair.start', { name: o.name })
  if (!start.ok) throw new Error(`could not start pairing on the local server: ${start.error?.message ?? 'unknown error'}`)
  const { pairingId, qr } = start.result as { pairingId: string; qr: { secret: string; serverId: string } }
  const done = await o.http(null)('device.pair.complete', { pairingId, secret: qr.secret, name: o.name, platform: 'web', ...(o.keys ?? deviceKeys)() })
  if (!done.ok) throw new Error(`could not pair the app with the local server: ${done.error?.message ?? 'unknown error'}`)
  const r = done.result as { token: string; device: { id: string } }
  return { token: r.token, deviceId: r.device.id, serverId: qr.serverId }
}
