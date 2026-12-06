/**
 * CLI-FIRST.md §13.3 + §3.3: who may talk to the session daemon. Its socket is 0600 in a 0700 folder (same user only)
 * and it hands out what every session runs with (its env, its keys, its token), so on top of that only Principia's own
 * app process may connect: the kernel says which process is on the other end (native/peercred), and the daemon refuses
 *   - another user;
 *   - anything inside the trees it holds (a descendant of the daemon, a process tagged as a session of this data
 *     folder, or one on a held terminal: an agent never reaches its own daemon);
 *   - anything detached from every terminal whose topmost ancestor launchd adopted and does not start itself (a
 *     session's process that double-forked + setsid out of its tree, as the reaper's escapedOwner for the founder);
 *   - anything that is not Principia's executable running as the app (a script run with ELECTRON_RUN_AS_NODE, any
 *     non-empty value: Electron runs `=0` as node too).
 * Residual, as §3.3.1 states for the founder's token: a process of the founder's user that has the OS start a fresh
 * Principia for it cannot be told apart by the kernel; the single-instance lock keeps a second app off this data folder.
 * No Electron imports.
 */
import fs from 'node:fs'
import type net from 'node:net'
import { BUNDLED_INTERPRETER_RE, hasTty, LAUNCHD_STARTED_RE, ownedByUserData, runsAsNode, spawnIdOf, type ProcessTable } from '../main/engine/reaper'

export interface PeerCredLike {
  peer(fd: number): { pid: number; uid: number } | null
}

export interface DaemonPeerOptions {
  peerCred: PeerCredLike | null
  table: ProcessTable
  userData: string
  selfPid: number
  /** the executable the app runs (the daemon runs the same one as node) */
  execPath: string
  uid: number
  /** pids of the processes the daemon holds (their terminals are sessions') */
  heldPids(): number[]
  log?: { warn(m: string, meta?: Record<string, unknown>): void }
}

function real(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

export function fdOf(sock: net.Socket): number | null {
  const fd = (sock as unknown as { _handle?: { fd?: number } })._handle?.fd
  return typeof fd === 'number' && fd >= 0 ? fd : null
}

/** Why `pid` may not use the daemon, or null. Pure over the process table (tests use a fake). */
export async function refuseReason(pid: number, o: Omit<DaemonPeerOptions, 'peerCred' | 'uid' | 'log'>): Promise<string | null> {
  const rows = await o.table.snapshot(true)
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  const me = byPid.get(pid)
  if (!me) return 'the calling process could not be found'
  const chain: number[] = []
  for (let p: number | undefined = pid; p && p > 1 && chain.length < 64 && !chain.includes(p); p = byPid.get(p)?.ppid) chain.push(p)
  if (chain.includes(o.selfPid)) return 'it runs inside a session the daemon holds'
  for (const p of chain) {
    const env = byPid.get(p)?.env ?? null
    if (spawnIdOf(env) && ownedByUserData(env, o.userData)) return 'it runs inside a Principia session'
  }
  const held = o.heldPids().filter((x) => x > 1)
  const ttys = o.table.ttys ? await o.table.ttys([...new Set([...chain, ...held])]) : null
  const own = ttys?.get(pid)
  if (hasTty(own) && held.some((h) => ttys?.get(h) === own)) return `its terminal (${own}) is a Principia session's`
  // Electron runs its binary as node for any non-empty ELECTRON_RUN_AS_NODE (`=0` too)
  if (runsAsNode(me.env)) return 'it is a script, not the Principia app'
  const exe = o.table.exePath ? await o.table.exePath(pid) : null
  if (exe && real(exe) !== real(o.execPath)) return 'it is not the Principia app'
  // a session's process that left the tree (double fork + setsid, launchd adopted it, tag and terminal dropped):
  // nothing in its ancestry has a terminal and its topmost ancestor is not something launchd starts itself. The app
  // itself passes: launchd starts it (a .app's executable), or a terminal or an app (Claude, Finder) is above it.
  if (ttys && !chain.some((p) => hasTty(ttys.get(p)))) {
    const top = byPid.get(chain[chain.length - 1] ?? -1)
    if (top && top.ppid <= 1) {
      const topExe = (top.pid === pid ? exe : o.table.exePath ? await o.table.exePath(top.pid) : null) ?? top.command
      if (!LAUNCHD_STARTED_RE.test(topExe) || BUNDLED_INTERPRETER_RE.test(topExe) || runsAsNode(top.env)) return 'it runs detached, from a process launchd adopted (as a session that forked away would)'
    }
  }
  return null
}

export function makeDaemonPeerCheck(o: DaemonPeerOptions): (sock: net.Socket) => Promise<string | null> {
  let warned = false
  return async (sock) => {
    if (!o.peerCred) {
      if (!warned) o.log?.warn('daemon: peer check unavailable (native/peercred not built); the socket is the user\'s own (0600)')
      warned = true
      return null
    }
    const fd = fdOf(sock)
    const cred = fd === null ? null : o.peerCred.peer(fd)
    if (!cred || !(cred.pid > 0)) return 'could not tell which process is calling'
    if (cred.uid !== o.uid) return 'another user'
    return refuseReason(cred.pid, o)
  }
}
