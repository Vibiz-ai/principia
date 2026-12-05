/**
 * CLI-FIRST.md §13.3: the runtime's commands. `backup list|create|verify|restore`, `serve restore
 * status|pause|resume` (the wake queue of interrupted sessions) and `daemon status`. Founder only (the registry says
 * so; dispatch has checked it). `serve` itself and `serve service …` run in the CLI (src/cli/serve.ts): they start or
 * install the app, so they cannot go through it.
 */
import { HiveError } from '../../../shared/errors'
import { callerLabel } from '../../../shared/commands/types'
import type { BackupEntry, RestoreMarker, RestoreResult } from '../../db/backup'
import { isBackupId } from '../../db/backup'
import type { WakeStatus } from '../../runtime/wake'
import type { Composite } from '../dispatch'

export interface RuntimeHost {
  backups: {
    list(): { backups: BackupEntry[]; pendingRestore: RestoreMarker | null; lastRestore: RestoreResult | null; lastError: string | null }
    get(id: string): BackupEntry | null
    create(note?: string | null): Promise<BackupEntry>
    verify(id: string): { id: string; ok: boolean; files: { name: string; bytes: number; integrity: string }[] }
    restore(id: string, by: string): Record<string, unknown>
    cancelRestore(): { canceled: boolean }
  }
  wake: { status(): WakeStatus; pause(): WakeStatus; resume(): WakeStatus }
  daemon(): Record<string, unknown> | Promise<Record<string, unknown>>
  headless(): boolean
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const missing = (): HiveError => new HiveError('not_implemented', 'The runtime (backups, session wake-up) is not available in this Principia')

function backupId(v: unknown, host: RuntimeHost): string {
  const id = str(v)
  if (!id) throw new HiveError('bad_request', 'A backup id is required (principia backup list)')
  if (!isBackupId(id) || !host.backups.get(id)) throw new HiveError('not_found', `No backup ${id}`)
  return id
}

/** A backup's line for people and agents (no paths: they are under the founder's data folder). */
function view(b: BackupEntry): Record<string, unknown> {
  return { id: b.id, createdAt: b.createdAt, reason: b.reason, bytes: b.bytes, files: b.files.map((f) => f.name), verifiedAt: b.verifiedAt, appVersion: b.appVersion, ...(b.note ? { note: b.note } : {}) }
}

export function makeRuntimeComposites(get: () => RuntimeHost | null): Record<string, Composite> {
  const host = (): RuntimeHost => {
    const h = get()
    if (!h) throw missing()
    return h
  }
  return {
    'backup.list': () => {
      const l = host().backups.list()
      return { items: l.backups.map(view), pendingRestore: l.pendingRestore, lastRestore: l.lastRestore, lastError: l.lastError }
    },
    'backup.create': async (args) => view(await host().backups.create(str(args.note) ?? null)),
    'backup.verify': (args) => {
      const h = host()
      const v = h.backups.verify(backupId(args.id, h))
      // a backup that fails its check is an error (exit 1), so `backup verify <id> && …` stops there
      if (!v.ok) throw new HiveError('conflict', `Backup ${v.id} failed its check: ${v.files.map((f) => `${f.name} ${f.integrity}`).join(', ') || 'it holds no database'}`)
      return v
    },
    'backup.restore': (args, ctx) => {
      const h = host()
      return h.backups.restore(backupId(args.id, h), callerLabel(ctx.caller))
    },
    'serve.restore.status': () => host().wake.status(),
    'serve.restore.pause': () => host().wake.pause(),
    'serve.restore.resume': () => host().wake.resume(),
    'daemon.status': () => host().daemon()
  }
}
