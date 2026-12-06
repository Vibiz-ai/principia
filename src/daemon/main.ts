/**
 * Entry of out/main/session-daemon.js (CLI-FIRST.md §13.3). Started by the app (src/main/host/launch.ts) as
 * `ELECTRON_RUN_AS_NODE=1 <Principia> session-daemon.js --user-data <dir> --version <v>`, detached: its own session
 * and process group, no terminal, stdio to <userData>/logs/daemon.log. It is never the app's child in any way that
 * matters: quitting, crashing or updating the app leaves it and every session it holds running.
 *
 * Everything it needs is loaded at start (node-pty, the peer addon): an update that replaces the app bundle under a
 * running daemon cannot break it later.
 */
import fs from 'node:fs'
import path from 'node:path'
import { nodePtyPath } from './ptyPath'
import { spawn as nodeSpawn } from 'node:child_process'
import { DaemonServer, type DaemonPty } from './server'
import { daemonInfoPath, daemonSessionsPath, daemonSocketPath, DAEMON_PROTO } from './protocol'
import { makeDaemonPeerCheck, type PeerCredLike } from './peer'
import { systemProcessTable } from '../main/engine/reaper'

function arg(name: string): string | null {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : null
}

const LOG_CAP = 5 * 1024 * 1024

function makeLog(file: string): { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void } {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_CAP) fs.renameSync(file, `${file}.1`)
  } catch {
    /* best effort */
  }
  const line = (level: string, m: string, meta?: Record<string, unknown>): void => {
    try {
      fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${m}${meta ? ` ${JSON.stringify(meta)}` : ''}\n`, { mode: 0o600 })
    } catch {
      /* disk full: keep running */
    }
  }
  return { info: (m, meta) => line('info', m, meta), warn: (m, meta) => line('warn', m, meta) }
}

function loadNodePty(scriptDir: string): unknown {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(nodePtyPath(scriptDir))
}


function loadPeerCred(): PeerCredLike | null {
  const candidates = [
    process.env.PRINCIPIA_PEERCRED ?? '',
    path.join(process.resourcesPath ?? '', 'native', 'peercred.node'),
    path.join(__dirname, '..', '..', 'native', 'peercred', 'build', 'Release', 'peercred.node')
  ].filter(Boolean)
  for (const p of candidates) {
    try {
      const m = require(p) as { peer?: (fd: number) => { pid: number; uid: number } | null }
      if (typeof m.peer === 'function') return { peer: (fd) => m.peer!(fd) }
    } catch {
      /* next */
    }
  }
  return null
}

/** mtime+size of this script: an app whose daemon script differs hands over to a fresh daemon. */
export function scriptBuild(file: string): string {
  try {
    const st = fs.statSync(file)
    return `${Math.floor(st.mtimeMs).toString(36)}.${st.size.toString(36)}`
  } catch {
    return 'unknown'
  }
}

async function main(): Promise<void> {
  const userData = arg('--user-data')
  const version = arg('--version') ?? '0.0.0'
  if (!userData || !path.isAbsolute(userData)) {
    process.stderr.write('session-daemon: --user-data <absolute dir> is required\n')
    process.exit(2)
  }
  const log = makeLog(path.join(userData, 'logs', 'daemon.log'))
  // a terminal or a parent going away never stops the daemon; SIGTERM stops it and what it holds
  process.on('SIGHUP', () => undefined)
  process.on('SIGPIPE', () => undefined)
  const pty = loadNodePty(__dirname) as { spawn(file: string, args: string[], opts: Record<string, unknown>): DaemonPty }
  const peerCred = loadPeerCred()
  const socketPath = daemonSocketPath(userData)
  // eslint-disable-next-line prefer-const
  let server: DaemonServer
  const peer = makeDaemonPeerCheck({
    peerCred,
    table: systemProcessTable,
    userData,
    selfPid: process.pid,
    execPath: process.execPath,
    uid: process.getuid?.() ?? -1,
    heldPids: () => server.status().procs.filter((p) => p.live).map((p) => p.pid),
    log
  })
  server = new DaemonServer({
    userData,
    version,
    build: scriptBuild(__filename),
    socketPath,
    sessionsFile: daemonSessionsPath(userData, process.pid),
    spawnPty: (file, args, opts) => pty.spawn(file, args, opts),
    // own process group: a signal to the group reaches the CLI and its MCP children together
    spawnPipe: (file, args, opts) => nodeSpawn(file, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true }),
    peer,
    log,
    exit: (code) => {
      try {
        const info = daemonInfoPath(userData)
        const cur = JSON.parse(fs.readFileSync(info, 'utf8')) as { pid?: number }
        if (cur.pid === process.pid) fs.rmSync(info, { force: true })
      } catch {
        /* not ours or gone */
      }
      log.info('daemon: exit', { code })
      process.exit(code)
    }
  })
  process.on('SIGTERM', () => void server.close({ kill: true, why: 'SIGTERM' }))
  process.on('SIGINT', () => void server.close({ kill: true, why: 'SIGINT' }))
  process.on('uncaughtException', (e) => log.warn('daemon: uncaught', { e: String(e && (e as Error).stack ? (e as Error).stack : e) }))
  try {
    await server.listen()
  } catch (e) {
    log.warn('daemon: not starting', { e: String(e) })
    process.exit(3)
  }
  fs.writeFileSync(daemonInfoPath(userData), JSON.stringify({ pid: process.pid, version, build: scriptBuild(__filename), proto: DAEMON_PROTO, startedAt: server.startedAt, socket: socketPath }), { mode: 0o600 })
  if (!peerCred) log.warn('daemon: native/peercred not found; any process of this user that reaches the 0600 socket is served')
}

void main()
