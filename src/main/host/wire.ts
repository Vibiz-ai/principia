/**
 * CLI-FIRST.md §13.3 wire: the session daemon in a running Principia. At start it connects to this data folder's
 * daemon (an older build is retired and kept, a fresh one is started for new sessions), works out which sessions the
 * daemon still holds (`keep`: boot recovery, tokens, memory grants and live dirs leave them alone), and once the
 * session manager and the chat hub exist takes them back. Failure here = every session runs in-app, as before.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Id, Session, Settings } from '../../shared/types'
import { DaemonHost } from './daemonHost'
import { daemonScriptPath, launchDaemon, scriptBuildOf } from './launch'
import { heldSessions, keptIds, reattachSessions, type HeldSession, type ReattachDeps, type ReattachResult } from './reattach'
import type { ProcessHost } from './processHost'
import { DAEMON_PROTO } from '../../daemon/protocol'

type Log = { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void }

export interface SessionDaemonWiring {
  host: DaemonHost
  /** what the daemons held at start, by session */
  held: HeldSession[]
  /** the sessions taken back at start (their rows were running), and those of a daemon that lives but did not answer */
  keep: Set<Id>
  /** sessions of a daemon that lives but did not answer at start: kept as they are until it does (or is gone) */
  pending: Set<Id>
  /**
   * A pending session that ends without being taken back (its daemon is gone, no longer holds it, or it ended while
   * the app was away): it leaves `pending`, and its token dies (commands/wire.ts). One taken back stays alive.
   */
  onPendingEnded(fn: (ids: Id[]) => void): void
  /** takes the pending sessions back once their daemon answers (call after the boot reattach) */
  followPending(d: Omit<ReattachDeps, 'attach' | 'discard' | 'unhold'> & { onTaken?(r: ReattachResult): void }): void
  /** a quit leaves the held sessions running (Settings › "Keep agents running when Principia quits") */
  keepOnQuit(): boolean
  reattach(d: Omit<ReattachDeps, 'attach' | 'discard' | 'unhold'>): Promise<ReattachResult>
  /** `principia daemon status`: the daemon's part */
  status(): Promise<Record<string, unknown>>
}

/** The peer addon the daemon loads (packaged: Contents/Resources/native; dev: the repo's build). */
export function peerCredPath(mainDir: string, resourcesPath: string | undefined, appPath: string): string | null {
  const c = [path.join(resourcesPath ?? '', 'native', 'peercred.node'), path.join(mainDir, '..', '..', 'native', 'peercred', 'build', 'Release', 'peercred.node'), path.join(appPath, 'native', 'peercred', 'build', 'Release', 'peercred.node')]
  return c.find((p) => fs.existsSync(p)) ?? null
}

/**
 * A pending daemon answered (or is gone) for `ids`: every one of them leaves `pending`. Returns those that ended without
 * being taken back (not in `reattached`): finished while the app was away, no longer held, or lost with the daemon.
 */
export function settlePending(pending: Set<Id>, ids: readonly Id[], reattached: readonly Id[]): Id[] {
  const back = new Set(reattached)
  const ended: Id[] = []
  for (const id of ids) if (pending.delete(id) && !back.has(id)) ended.push(id)
  return ended
}

export async function startSessionDaemon(o: {
  userData: string
  mainDir: string
  version: string
  execPath: string
  peerCred: string | null
  settings(): Pick<Settings, 'sessionHost' | 'keepAgentsRunning'>
  inApp: ProcessHost
  rowOf(id: Id): Pick<Session, 'status'> | null
  log: Log
  /** the whole start (connect, retire, launch) gives up after this; the app then runs sessions in-app */
  capMs?: number
}): Promise<SessionDaemonWiring> {
  const script = daemonScriptPath(o.mainDir)
  const host = new DaemonHost({
    userData: o.userData,
    appVersion: o.version,
    build: () => scriptBuildOf(script),
    launch: async () => {
      const pid = await launchDaemon({ execPath: o.execPath, script, userData: o.userData, version: o.version, env: process.env, peerCred: o.peerCred })
      o.log.info('session daemon started', { pid })
      return pid
    },
    useForNew: () => o.settings().sessionHost !== 'in-app',
    inApp: o.inApp,
    log: o.log
  })
  let held: HeldSession[] = []
  try {
    let timer: NodeJS.Timeout | null = null
    const cap = new Promise<never>((_r, rej) => {
      timer = setTimeout(() => rej(new Error('the session daemon did not answer in time')), o.capMs ?? 10_000)
    })
    try {
      held = heldSessions(await Promise.race([host.start(), cap]))
    } finally {
      if (timer) clearTimeout(timer)
    }
  } catch (e) {
    // a daemon that lives is still waited for (watchPending): its sessions are never given up here
    host.abandonStart()
    o.log.warn('session daemon unavailable: new sessions run in-app', { e: String(e) })
  }
  const keep = keptIds(held, o.rowOf)
  if (held.length) o.log.info('session daemon holds sessions', { held: held.length, keep: keep.size })
  // §13.3.2: a daemon that lives but did not answer (slow, or it refused this app): its sessions are neither recovered
  // nor resumed as copies; they are taken back when it answers, and come back (interrupted) only if it is gone
  const pending = new Set([...host.pendingSessions()].filter((id) => !keep.has(id) && o.rowOf(id)?.status === 'running'))
  for (const id of pending) keep.add(id)
  if (pending.size) o.log.warn('session daemon did not answer: its sessions wait for it', { sessions: pending.size })
  const endedCbs: ((ids: Id[]) => void)[] = []
  // `gone` = ids already settled (out of `pending`) that ended without being taken back: their tokens die
  const reportEnded = (gone: readonly Id[]): void => {
    if (!gone.length) return
    for (const cb of endedCbs) {
      try {
        cb([...gone])
      } catch {
        /* never block the others */
      }
    }
  }
  // a pending daemon found gone: its sessions come back as copies (index.ts onLost); the kept ones are over
  host.onLost((ids) => reportEnded(settlePending(pending, ids, [])))
  const reattachDeps = (d: Omit<ReattachDeps, 'attach' | 'discard' | 'unhold'>): ReattachDeps => ({
    ...d,
    attach: (c, p, from) => host.attach(c, p, from),
    discard: (c, p) => host.discard(c, p),
    unhold: (id) => host.unhold(id)
  })
  return {
    host,
    held,
    keep,
    keepOnQuit: () => o.settings().keepAgentsRunning !== false,
    pending,
    onPendingEnded: (fn) => void endedCbs.push(fn),
    reattach: (d) => reattachSessions(held, reattachDeps(d)),
    followPending: (d) =>
      host.watchPending(async (h, ids) => {
        const r = await reattachSessions(heldSessions([h]), reattachDeps(d))
        // what it no longer holds (an exit kept past its retention): cannot come back as it was
        const seen = new Set([...r.reattached, ...r.finished, ...r.interrupted])
        for (const id of ids) {
          if (seen.has(id) || !pending.has(id)) continue
          const row = d.getSession(id)
          if (row?.status === 'running') {
            d.interrupted(row, 'the session daemon no longer holds it')
            r.interrupted.push(id)
          }
        }
        // settled once: what it did not take back is over (finished, interrupted, no longer held), its token dies
        reportEnded(settlePending(pending, ids, r.reattached))
        d.onTaken?.(r)
      }),
    status: async () => {
      const st = await host.status()
      const d = st.daemon
      return {
        host: st.connected ? ('daemon' as const) : ('in-app' as const),
        daemon: d ? { pid: d.pid, version: d.version, proto: DAEMON_PROTO, startedAt: d.startedAt, sessions: [...new Set(d.procs.filter((p) => p.live).map((p) => p.sessionId))].length, processes: d.procs.filter((p) => p.live).length, holds: d.holds } : null,
        retired: st.others.map((x) => ({ pid: x.pid, version: x.version, processes: x.procs.filter((p) => p.live).length })),
        newSessions: o.settings().sessionHost !== 'in-app' ? 'daemon' : 'in-app',
        keepOnQuit: o.settings().keepAgentsRunning !== false,
        ...(st.lastError ? { lastError: st.lastError } : {})
      }
    }
  }
}
