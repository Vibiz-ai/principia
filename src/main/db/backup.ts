/**
 * CLI-FIRST.md §13.3: automatic, rotating backups of Principia's SQLite files, and restore.
 *
 * A backup is a folder `<userData>/backups/<id>/` holding a consistent copy of each database (SQLite's online backup,
 * so a copy taken while Principia writes is still whole) and `manifest.json`. Every copy passes `PRAGMA
 * integrity_check` before the backup counts. Hourly when something changed, before a migration and before a restore;
 * the rotation keeps the newest 24 automatic ones plus the newest of each of the last 14 days.
 *
 * Restore never swaps a database under a running app: it writes a marker (`<userData>/run/restore.json`), the app
 * restarts, and `applyPendingRestore` swaps the files at the next start, before anything opens them. The data that was
 * there is kept first as a `pre-restore` backup, so a restore can itself be undone.
 *
 * No Electron imports (tests run it on temp folders).
 */
import Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { HiveError } from '../../shared/errors'
import { DDL_CMD_REQUESTS } from './schema'

/** The databases a backup holds. passport-index.db is left out on purpose: it is an index rebuilt from the vault. */
export const BACKED_UP_DBS = ['hive.db', 'memory.db'] as const
export type BackupReason = 'hourly' | 'manual' | 'pre-migration' | 'pre-restore'

export const KEEP_HOURLY = 24
export const KEEP_DAILY = 14
/** manual, pre-migration and pre-restore backups: the newest of each kind kept beyond the rotation */
export const KEEP_PINNED = 10
export const BACKUP_INTERVAL_MS = 3600_000

export interface BackupFile {
  name: string
  bytes: number
  integrity: 'ok' | string
}
export interface BackupEntry {
  id: string
  createdAt: string
  reason: BackupReason
  files: BackupFile[]
  bytes: number
  /** what the source files looked like (mtime + size): an hourly backup is skipped when nothing changed */
  fingerprint: string
  verifiedAt: string | null
  /** the app version that wrote it */
  appVersion: string | null
  note?: string | null
}

export interface RestoreMarker {
  id: string
  requestedAt: string
  by: string
}
export interface RestoreResult {
  id: string
  ok: boolean
  at: string
  /** the pre-restore backup holding what was there before */
  previous: string | null
  error?: string
  /** finished request records (§6) carried from the replaced hive.db into the restored one */
  requestsCarried?: number
}

export const backupsDir = (userData: string): string => path.join(userData, 'backups')
const markerPath = (userData: string): string => path.join(userData, 'run', 'restore.json')
const resultPath = (userData: string): string => path.join(userData, 'run', 'restore-result.json')
const ID_RE = /^bk_\d{8}-\d{6}-[a-z0-9]{4}$/

function stamp(d: Date): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
}
export function newBackupId(now: Date): string {
  const r = randomBytes(3).toString('hex').slice(0, 4)
  return `bk_${stamp(now)}-${r}`
}
export const isBackupId = (s: unknown): s is string => typeof s === 'string' && ID_RE.test(s)

/** mtime + size of each database and its WAL: equal fingerprints mean nothing was written in between. */
export function fingerprintOf(userData: string): string {
  const parts: string[] = []
  for (const name of BACKED_UP_DBS) {
    for (const f of [name, `${name}-wal`]) {
      try {
        const st = fs.statSync(path.join(userData, f))
        parts.push(`${f}:${st.size}:${Math.floor(st.mtimeMs)}`)
      } catch {
        parts.push(`${f}:-`)
      }
    }
  }
  return parts.join('|')
}

/** `PRAGMA integrity_check` on a file, opened read-only. 'ok' or the first problem. */
export function integrityOf(file: string): string {
  let db: Database.Database | null = null
  try {
    db = new Database(file, { readonly: true, fileMustExist: true })
    const rows = db.pragma('integrity_check') as { integrity_check: string }[]
    const bad = rows.map((r) => r.integrity_check).filter((v) => v !== 'ok')
    return bad.length ? bad.slice(0, 3).join('; ') : 'ok'
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  } finally {
    try {
      db?.close()
    } catch {
      /* closed */
    }
  }
}

function writeJson(file: string, v: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}
function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

/** Every backup, newest first. Folders without a readable manifest are left out. */
export function listBackups(userData: string): BackupEntry[] {
  const dir = backupsDir(userData)
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const out: BackupEntry[] = []
  for (const n of names) {
    if (!isBackupId(n)) continue
    const m = readJson<BackupEntry>(path.join(dir, n, 'manifest.json'))
    if (m && m.id === n) out.push(m)
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1))
}

export function getBackup(userData: string, id: string): BackupEntry | null {
  if (!isBackupId(id)) return null
  const m = readJson<BackupEntry>(path.join(backupsDir(userData), id, 'manifest.json'))
  return m && m.id === id ? m : null
}

export interface CreateBackupOptions {
  userData: string
  reason: BackupReason
  /** an open connection to a database (hive.db while the app runs): it is copied through that connection */
  open?: Partial<Record<(typeof BACKED_UP_DBS)[number], Database.Database>>
  now?: () => Date
  appVersion?: string | null
  note?: string | null
}

/**
 * Takes one backup: each database that exists is copied with SQLite's online backup, then checked. A copy that fails
 * its check fails the whole backup (the folder is removed): a backup that cannot be restored is worse than none.
 */
export async function createBackup(o: CreateBackupOptions): Promise<BackupEntry> {
  const now = (o.now ?? (() => new Date()))()
  const id = newBackupId(now)
  const dir = path.join(backupsDir(o.userData), id)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const fingerprint = fingerprintOf(o.userData)
  const files: BackupFile[] = []
  try {
    for (const name of BACKED_UP_DBS) {
      const src = path.join(o.userData, name)
      const dest = path.join(dir, name)
      const conn = o.open?.[name]
      if (conn) await conn.backup(dest)
      else {
        if (!fs.existsSync(src)) continue
        const db = new Database(src, { readonly: true, fileMustExist: true })
        try {
          await db.backup(dest)
        } finally {
          db.close()
        }
      }
      fs.chmodSync(dest, 0o600)
      const integrity = integrityOf(dest)
      if (integrity !== 'ok') throw new HiveError('internal', `The backup of ${name} failed its check: ${integrity}`)
      files.push({ name, bytes: fs.statSync(dest).size, integrity })
    }
    if (!files.length) throw new HiveError('not_found', 'There is no database to back up yet')
    const entry: BackupEntry = {
      id,
      createdAt: now.toISOString(),
      reason: o.reason,
      files,
      bytes: files.reduce((s, f) => s + f.bytes, 0),
      fingerprint,
      verifiedAt: now.toISOString(),
      appVersion: o.appVersion ?? null,
      ...(o.note ? { note: o.note } : {})
    }
    writeJson(path.join(dir, 'manifest.json'), entry)
    return entry
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw e
  }
}

/** Checks every copy of a backup again; the manifest records when. */
export function verifyBackup(userData: string, id: string, now: Date = new Date()): { id: string; ok: boolean; files: BackupFile[] } {
  const b = getBackup(userData, id)
  if (!b) throw new HiveError('not_found', `No backup ${id}`)
  const dir = path.join(backupsDir(userData), id)
  const files = b.files.map((f) => {
    const p = path.join(dir, f.name)
    const integrity = fs.existsSync(p) ? integrityOf(p) : 'missing'
    return { name: f.name, bytes: fs.existsSync(p) ? fs.statSync(p).size : 0, integrity }
  })
  const ok = files.length > 0 && files.every((f) => f.integrity === 'ok')
  if (ok) writeJson(path.join(dir, 'manifest.json'), { ...b, verifiedAt: now.toISOString() })
  return { id, ok, files }
}

const dayOf = (iso: string): string => iso.slice(0, 10)

/**
 * The rotation (pure): automatic (hourly) backups keep the newest 24 plus the newest of each of the last 14 days;
 * manual, pre-migration and pre-restore ones keep the newest 10 of each kind. Returns the ids to delete.
 */
export function rotation(entries: readonly Pick<BackupEntry, 'id' | 'createdAt' | 'reason'>[]): string[] {
  const sorted = [...entries].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  const keep = new Set<string>()
  const hourly = sorted.filter((e) => e.reason === 'hourly')
  for (const e of hourly.slice(0, KEEP_HOURLY)) keep.add(e.id)
  const days = new Set<string>()
  for (const e of hourly) {
    const d = dayOf(e.createdAt)
    if (days.has(d)) continue
    if (days.size >= KEEP_DAILY) break
    days.add(d)
    keep.add(e.id)
  }
  for (const reason of ['manual', 'pre-migration', 'pre-restore'] as const) {
    for (const e of sorted.filter((x) => x.reason === reason).slice(0, KEEP_PINNED)) keep.add(e.id)
  }
  return sorted.filter((e) => !keep.has(e.id)).map((e) => e.id)
}

/** Deletes what the rotation lets go; returns the ids removed. */
export function pruneBackups(userData: string): string[] {
  const drop = rotation(listBackups(userData))
  for (const id of drop) fs.rmSync(path.join(backupsDir(userData), id), { recursive: true, force: true })
  return drop
}

// ---------- restore ----------

/** Asks for a restore at the next start (after checking the backup is whole). */
export function requestRestore(userData: string, id: string, by: string, now: Date = new Date()): RestoreMarker {
  const v = verifyBackup(userData, id, now)
  if (!v.ok) throw new HiveError('conflict', `Backup ${id} failed its check: ${v.files.map((f) => `${f.name} ${f.integrity}`).join(', ')}`)
  const m: RestoreMarker = { id, requestedAt: now.toISOString(), by }
  writeJson(markerPath(userData), m)
  return m
}
export const pendingRestore = (userData: string): RestoreMarker | null => readJson<RestoreMarker>(markerPath(userData))
export function cancelRestore(userData: string): boolean {
  try {
    fs.rmSync(markerPath(userData))
    return true
  } catch {
    return false
  }
}
export const lastRestore = (userData: string): RestoreResult | null => readJson<RestoreResult>(resultPath(userData))

/** A finished request record (§6 idempotency): the restore keeps these, so a retry replays instead of running again. */
type RequestRecord = Record<string, unknown>
const FINISHED = "('done','failed','denied','expired')"

/** The finished cmd_requests rows of a hive.db (none when it has no such table or cannot be read). */
export function readRequestRecords(file: string): RequestRecord[] {
  if (!fs.existsSync(file)) return []
  let db: Database.Database | null = null
  try {
    db = new Database(file, { readonly: true, fileMustExist: true })
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cmd_requests'").get()
    if (!has) return []
    return db.prepare(`SELECT * FROM cmd_requests WHERE status IN ${FINISHED}`).all() as RequestRecord[]
  } catch {
    return []
  } finally {
    try {
      db?.close()
    } catch {
      /* closed */
    }
  }
}

/**
 * Writes request records into a (just restored) hive.db: the newer record wins over the backup's. Without this the
 * restore's own record (and every call made after the backup was taken) would be rolled back with the data, and a
 * `--retry-request` of the restore would restore, restart and roll back a second time.
 */
export function carryRequestRecords(file: string, rows: readonly RequestRecord[]): number {
  if (!rows.length) return 0
  const db = new Database(file, { fileMustExist: true })
  try {
    db.exec(DDL_CMD_REQUESTS)
    const cols = new Set((db.prepare('PRAGMA table_info(cmd_requests)').all() as { name: string }[]).map((c) => c.name))
    let n = 0
    db.transaction(() => {
      for (const r of rows) {
        const keys = Object.keys(r).filter((k) => cols.has(k))
        n += db.prepare(`INSERT OR REPLACE INTO cmd_requests(${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => r[k])).changes
      }
    })()
    return n
  } finally {
    db.close()
  }
}

function removeDbFiles(file: string): void {
  for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) fs.rmSync(f, { force: true })
}

/**
 * Startup, before any database is opened: swaps in the backup a restore asked for. What was there is first kept as a
 * `pre-restore` backup. The marker goes whatever happens (a restore that cannot be done must not loop the app at
 * every start); the outcome is written to run/restore-result.json and returned. null = no restore was asked for.
 */
export async function applyPendingRestore(userData: string, o: { now?: () => Date; appVersion?: string | null; log?: { info(m: string, meta?: Record<string, unknown>): void; error(m: string, meta?: Record<string, unknown>): void } } = {}): Promise<RestoreResult | null> {
  const m = pendingRestore(userData)
  if (!m) return null
  cancelRestore(userData)
  const now = o.now ?? (() => new Date())
  let previous: string | null = null
  const done = (r: RestoreResult): RestoreResult => {
    try {
      writeJson(resultPath(userData), r)
    } catch {
      /* the log still has it */
    }
    if (r.ok) o.log?.info('backup: restored', { ...r })
    else o.log?.error('backup: restore failed; the data was not changed', { ...r })
    return r
  }
  try {
    const b = getBackup(userData, m.id)
    if (!b) throw new Error(`No backup ${m.id}`)
    const src = path.join(backupsDir(userData), m.id)
    for (const f of b.files) {
      const integrity = integrityOf(path.join(src, f.name))
      if (integrity !== 'ok') throw new Error(`${f.name} failed its check: ${integrity}`)
    }
    // what is there now, kept first (only databases that exist; a first start has none)
    if (BACKED_UP_DBS.some((n) => fs.existsSync(path.join(userData, n)))) {
      previous = (await createBackup({ userData, reason: 'pre-restore', now, appVersion: o.appVersion ?? null, note: `before restoring ${m.id}` })).id
    }
    // the request records of the data being replaced (the restore's own among them) outlive the swap
    const carried = readRequestRecords(path.join(userData, 'hive.db'))
    for (const f of b.files) {
      const target = path.join(userData, f.name)
      const tmp = `${target}.restore.tmp`
      fs.copyFileSync(path.join(src, f.name), tmp)
      fs.chmodSync(tmp, 0o600)
      removeDbFiles(target)
      fs.renameSync(tmp, target)
    }
    let requestsCarried = 0
    if (b.files.some((f) => f.name === 'hive.db')) {
      try {
        requestsCarried = carryRequestRecords(path.join(userData, 'hive.db'), carried)
      } catch (e) {
        o.log?.error('backup: request records were not carried into the restored data', { e: e instanceof Error ? e.message : String(e) })
      }
    }
    return done({ id: m.id, ok: true, at: now().toISOString(), previous, requestsCarried })
  } catch (e) {
    return done({ id: m.id, ok: false, at: now().toISOString(), previous, error: e instanceof Error ? e.message : String(e) })
  }
}

// ---------- the hourly loop ----------

export interface BackupSchedulerDeps {
  userData: string
  /** the app's open connections (hive.db) */
  open(): CreateBackupOptions['open']
  appVersion?: string | null
  now?: () => Date
  log?: { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void }
  intervalMs?: number
  /** the first check after start */
  firstMs?: number
}

/** Hourly: a backup when the databases changed since the newest one, then the rotation. */
export class BackupScheduler {
  private timer: NodeJS.Timeout | null = null
  private running: Promise<BackupEntry | null> | null = null
  lastError: string | null = null
  constructor(private readonly d: BackupSchedulerDeps) {}

  start(): void {
    if (this.timer) return
    const loop = (ms: number): void => {
      this.timer = setTimeout(() => {
        void this.tick().finally(() => {
          if (this.timer) loop(this.d.intervalMs ?? BACKUP_INTERVAL_MS)
        })
      }, ms)
      this.timer.unref?.()
    }
    loop(this.d.firstMs ?? 120_000)
  }
  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** One check: null when nothing changed since the newest backup (or one is already being taken). */
  tick(): Promise<BackupEntry | null> {
    if (this.running) return this.running
    const run = (async () => {
      try {
        const newest = listBackups(this.d.userData)[0]
        if (newest && newest.fingerprint === fingerprintOf(this.d.userData)) return null
        return await this.take('hourly')
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e)
        this.d.log?.warn('backup: hourly backup failed', { e: this.lastError })
        return null
      }
    })()
    // cleared after it is set (the body may finish before this line runs)
    this.running = run.finally(() => {
      if (this.running === guarded) this.running = null
    })
    const guarded = this.running
    return run
  }

  /** A backup now (manual, or before a migration/restore), then the rotation. */
  async take(reason: BackupReason, note?: string | null): Promise<BackupEntry> {
    const b = await createBackup({ userData: this.d.userData, reason, open: this.d.open(), appVersion: this.d.appVersion ?? null, ...(this.d.now ? { now: this.d.now } : {}), note: note ?? null })
    this.lastError = null
    const pruned = pruneBackups(this.d.userData)
    this.d.log?.info('backup: taken', { id: b.id, reason, bytes: b.bytes, pruned: pruned.length })
    return b
  }
}

/**
 * A backup of hive.db alone, taken synchronously (VACUUM INTO) through an open connection: before a migration, where
 * nothing may run in between. Not rotated with the hourly ones (kind pre-migration).
 */
export function backupBeforeMigration(db: Database.Database, userData: string, fromVersion: number, now: Date = new Date()): BackupEntry {
  const id = newBackupId(now)
  const dir = path.join(backupsDir(userData), id)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    const dest = path.join(dir, 'hive.db')
    db.prepare('VACUUM INTO ?').run(dest)
    fs.chmodSync(dest, 0o600)
    const integrity = integrityOf(dest)
    if (integrity !== 'ok') throw new HiveError('internal', `The backup of hive.db failed its check: ${integrity}`)
    const files = [{ name: 'hive.db', bytes: fs.statSync(dest).size, integrity }]
    const entry: BackupEntry = { id, createdAt: now.toISOString(), reason: 'pre-migration', files, bytes: files[0]!.bytes, fingerprint: fingerprintOf(userData), verifiedAt: now.toISOString(), appVersion: null, note: `schema v${fromVersion}` }
    writeJson(path.join(dir, 'manifest.json'), entry)
    return entry
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw e
  }
}
