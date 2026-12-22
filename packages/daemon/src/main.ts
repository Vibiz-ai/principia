#!/usr/bin/env node
/**
 * The session daemon process: `principia-daemon [--run-dir <dir>]` (default $PRINCIPIA_RUN_DIR or /run/principia).
 * Runs under its own systemd unit (systemd/principia-daemon@.service), never as principiad's child: principiad
 * crashing, restarting or upgrading leaves it and every PTY it holds running. Logs go to stderr (the journal) and
 * never carry an environment, a write or output.
 *
 * At start it reaps what dead daemons left running (sessions.ts), finds out whether memory caps work (memcap.ts),
 * then listens. SIGTERM/SIGINT end it and every process it holds; an upgrade uses `retire` instead.
 */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { detectMemoryCap } from './memcap.ts'
import { loadNodePty } from './pty.ts'
import { reapOrphans } from './sessions.ts'
import { DaemonServer, type DaemonLog } from './server.ts'
import { DaemonClient, daemonSocketPath, defaultRunDir } from './client.ts'

function arg(name: string): string | null {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : null
}

const log: DaemonLog = {
  info: (m, meta) => process.stderr.write(`${new Date().toISOString()} info ${m}${meta ? ` ${JSON.stringify(meta)}` : ''}\n`),
  warn: (m, meta) => process.stderr.write(`${new Date().toISOString()} warn ${m}${meta ? ` ${JSON.stringify(meta)}` : ''}\n`),
}

/**
 * `principia-daemon --retire-current`: the handover step before a new daemon starts (its unit's ExecStartPre). The
 * running daemon, if any, moves its socket aside and keeps its agents until they end; principiad keeps talking to
 * it for those and spawns new agents on the new daemon. Exits 0 when there was nothing to retire.
 */
async function retireCurrent(runDir: string): Promise<void> {
  let c: DaemonClient
  try {
    c = await DaemonClient.connect(daemonSocketPath(runDir), { client: 'principia-daemon --retire-current', role: 'server', timeoutMs: 3000 })
  } catch {
    log.info('daemon: nothing to retire')
    return
  }
  try {
    const r = await c.request('retire', {})
    log.info('daemon: retired the running daemon', { pid: c.hello.pid, procs: r.procs })
  } finally {
    c.close()
  }
}

async function main(): Promise<void> {
  const runDir = arg('--run-dir') ?? defaultRunDir()
  if (process.argv.includes('--retire-current')) return retireCurrent(runDir)
  const version = (createRequire(import.meta.url)('../package.json') as { version: string }).version
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
  // a terminal or a parent going away never stops the daemon
  process.on('SIGHUP', () => undefined)
  process.on('SIGPIPE', () => undefined)
  const spawnPty = loadNodePty()
  const env = process.env
  const memoryCap = await detectMemoryCap(
    env.PRINCIPIA_SYSTEMD_RUN ? { tools: { systemdRun: env.PRINCIPIA_SYSTEMD_RUN, systemctl: env.PRINCIPIA_SYSTEMCTL ?? 'systemctl' } } : {},
  )
  if (!memoryCap.available) log.warn('daemon: memory caps are off, agents run uncapped', { why: memoryCap.reason })
  const reaped = await reapOrphans(runDir, { selfPid: process.pid, memoryCap, log })
  if (reaped.length) log.info('daemon: orphans', { reaped: reaped.map((r) => ({ procId: r.procId, killed: r.killed })) })
  const server = new DaemonServer({ runDir, version, spawnPty, memoryCap, log })
  process.on('SIGTERM', () => void server.close({ kill: true, why: 'SIGTERM' }))
  process.on('SIGINT', () => void server.close({ kill: true, why: 'SIGINT' }))
  process.on('uncaughtException', (e) => log.warn('daemon: uncaught', { e: String(e instanceof Error ? e.stack : e) }))
  process.on('unhandledRejection', (e) => log.warn('daemon: unhandled rejection', { e: String(e instanceof Error ? e.stack : e) }))
  try {
    await server.listen()
  } catch (e) {
    log.warn('daemon: not starting', { e: String(e) })
    process.exit(3)
  }
}

void main().catch((e: unknown) => {
  log.warn('daemon: failed to start', { e: String(e instanceof Error ? e.message : e) })
  process.exit(1)
})
