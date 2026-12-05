/**
 * CLI-FIRST.md §13.3 wire: the runtime parts of a running Principia. Hourly backups of hive.db and memory.db, the wake
 * queue that brings interrupted sessions back, and what the `backup`, `serve restore` and `daemon` commands read.
 * Failure here leaves Principia working as before (no backups, sessions not brought back).
 */
import { app } from 'electron'
import { PERSONAL_COMPANY_ID } from '../../shared/company'
import type { Id } from '../../shared/types'
import type { Hive } from '../hive'
import { emit } from '../ipc'
import { log } from '../log'
import {
  BackupScheduler,
  cancelRestore,
  getBackup,
  lastRestore,
  listBackups,
  pendingRestore,
  requestRestore,
  verifyBackup,
  type BackupEntry,
  type RestoreResult
} from '../db/backup'
import { runsAsService, SERVICE_RESTART_EXIT } from './serve'
import { dropPendingWake, markInterruptedAtQuit, WakeQueue, type WakeStatus } from './wake'
import type { RuntimeHost } from '../commands/composite/runtime'

export interface RuntimeWiring {
  backups: BackupScheduler
  wake: WakeQueue
  host: RuntimeHost
  /** before the sessions are stopped at quit: they come back at the next start */
  markQuit(): number
  close(): void
}

/** How long after replying to `backup restore` the app restarts (the reply must reach the CLI first). */
const RESTART_AFTER_MS = 600

/** The final step of a quit that launchd should follow with a fresh start: close hive.db, then exit non-zero. */
export function serviceRestart(h: Pick<Hive, 'db'>, exit: (code: number) => void = (c) => app.exit(c)): () => void {
  return () => {
    log.info('restarting through launchd', { code: SERVICE_RESTART_EXIT })
    try {
      h.db.close()
    } catch {
      /* already closed */
    }
    exit(SERVICE_RESTART_EXIT)
  }
}

export function wireRuntime(h: Hive, o: { headless: boolean; restored: RestoreResult | null; startedAt: number }): RuntimeWiring {
  const userData = h.paths.userData
  const backups = new BackupScheduler({ userData, open: () => ({ 'hive.db': h.db }), appVersion: app.getVersion(), log })
  const wake = new WakeQueue({
    db: h.db,
    generalId: PERSONAL_COMPANY_ID,
    restart: (id: Id) => {
      const s = h.sessions.restart(id)
      h.statusChanged()
      // the window puts it where the interrupted one was (renderer upsertSession)
      emit('session:updated', { ...s, resumedFrom: id })
      return s.id
    },
    remove: (id) => h.sessions.remove(id),
    companyPaused: (companyId) => {
      if (!companyId) return false
      try {
        return !!h.company.passport(companyId).pausedAt
      } catch {
        return false
      }
    },
    log
  })
  if (o.restored?.ok) {
    // the rows are the backup's: what was running then is not what was running before the restore
    const n = dropPendingWake(h.db, 'restored from a backup')
    if (n) log.info('wake: not bringing back sessions from the restored backup', { count: n })
  } else if (h.settings().resumeSessions === false) {
    dropPendingWake(h.db, 'turned off in Settings')
  } else {
    // after the engine, dispatcher and window are up (index.ts calls wireRuntime last)
    wake.start()
  }
  if (process.env.HIVE_NO_BACKUPS !== '1') backups.start()

  let restartTimer: NodeJS.Timeout | null = null
  const host: RuntimeHost = {
    backups: {
      list: () => ({ backups: listBackups(userData), pendingRestore: pendingRestore(userData), lastRestore: lastRestore(userData), lastError: backups.lastError }),
      get: (id) => getBackup(userData, id),
      create: (note) => backups.take('manual', note ?? null),
      verify: (id) => verifyBackup(userData, id),
      restore: (id, by) => {
        const marker = requestRestore(userData, id, by)
        // the reply first, then the restart into the restored data (the swap happens before anything opens it)
        if (restartTimer) clearTimeout(restartTimer)
        restartTimer = setTimeout(() => {
          log.info('backup: restarting to restore', { id })
          h.forceQuit = true
          // under the LaunchAgent a relaunched process dies with the job and exit 0 is never restarted: exit non-zero
          // and launchd starts Principia again (it applies the restore before opening anything)
          const service = runsAsService(process.env, userData)
          if (!service) app.relaunch()
          const finish = service ? serviceRestart(h) : undefined
          void h.requestQuit(finish).catch((e: unknown) => log.error('restore: quit failed', { e: String(e) }))
        }, RESTART_AFTER_MS)
        return { restoring: marker.id, requestedAt: marker.requestedAt, restartsInMs: RESTART_AFTER_MS, note: 'Principia restarts now; what is there now is kept as a pre-restore backup. Phones and tokens revoked since the backup stay revoked and approvals decided since stay decided; keys removed since come back (`principia backup list` shows them under lastRestore.security.keysBack).' }
      },
      cancelRestore: () => {
        if (restartTimer) clearTimeout(restartTimer)
        restartTimer = null
        return { canceled: cancelRestore(userData) }
      }
    },
    wake: {
      status: (): WakeStatus => wake.status(),
      pause: () => wake.pause(),
      resume: () => wake.resume()
    },
    daemon: async () => {
      // CLI-FIRST.md §13.3: the session daemon holds the sessions' processes (they outlive a quit, a crash, an update)
      const sd = h.sessionDaemon ? await h.sessionDaemon.status().catch((e: unknown) => ({ host: 'in-app' as const, lastError: String(e) })) : null
      const held = new Set(h.safe(() => h.sessions.heldIds(), [] as string[]))
      const live = h.sessions.liveIds().map((id) => {
        const s = h.store.getSession(id)
        return { id, title: s?.title ?? id, adapter: s?.adapter ?? null, pid: s?.pid ?? null, companyId: s?.companyId ?? null, location: s?.location ?? 'mac', host: held.has(id) ? ('daemon' as const) : ('in-app' as const) }
      })
      const newest: BackupEntry | undefined = listBackups(userData)[0]
      const d = sd && 'daemon' in sd ? (sd.daemon as { pid: number; version: string } | null) : null
      return {
        host: d ? ('daemon' as const) : ('in-app' as const),
        // the daemon's own pid and version when it holds the sessions, else this app's
        pid: d?.pid ?? process.pid,
        version: d?.version ?? app.getVersion(),
        sessions: live.filter((x) => x.host === (d ? 'daemon' : 'in-app')).length,
        app: { pid: process.pid, version: app.getVersion() },
        ...(sd ? { sessionDaemon: sd } : {}),
        survives: d
          ? { appQuit: h.settings().keepAgentsRunning !== false ? ('reattached' as const) : ('resumed' as const), appCrash: 'reattached' as const, update: 'reattached' as const, daemonCrash: 'resumed' as const }
          : { appRestart: 'resumed' as const, crash: 'resumed' as const },
        headless: o.headless,
        upSince: new Date(o.startedAt).toISOString(),
        live,
        wake: wake.status(),
        backups: { newest: newest ? { id: newest.id, createdAt: newest.createdAt, reason: newest.reason } : null, lastError: backups.lastError }
      }
    },
    headless: () => o.headless
  }

  return {
    backups,
    wake,
    host,
    markQuit: () => {
      if (h.settings().resumeSessions === false) return 0
      // CLI-FIRST.md §13.3: the ones the session daemon keeps running are taken back, not brought back
      const kept = new Set(h.safe(() => h.sessions.keeping(), [] as string[]))
      const ids = h.sessions
        .liveIds()
        .filter((id) => !kept.has(id))
        .map((id) => ({ id, open: h.safe(() => h.sessionVisible(id), false) }))
      return ids.length ? markInterruptedAtQuit(h.db, ids) : 0
    },
    close: () => {
      // a quit: nothing is brought back while the sessions stop (what was marked comes back at the next start)
      wake.stop()
      backups.stop()
      if (restartTimer) clearTimeout(restartTimer)
    }
  }
}
