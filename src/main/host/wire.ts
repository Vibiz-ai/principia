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
  /** the sessions taken back at start (their rows were running) */
  keep: Set<Id>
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
    o.log.warn('session daemon unavailable: sessions run in-app', { e: String(e) })
  }
  const keep = keptIds(held, o.rowOf)
  if (held.length) o.log.info('session daemon holds sessions', { held: held.length, keep: keep.size })
  return {
    host,
    held,
    keep,
    keepOnQuit: () => o.settings().keepAgentsRunning !== false,
    reattach: (d) =>
      reattachSessions(held, {
        ...d,
        attach: (c, p, from) => host.attach(c, p, from),
        discard: (c, p) => host.discard(c, p),
        unhold: (id) => host.unhold(id)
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
