/**
 * Backups: SQLite's online backup API copies the live database (WAL and all) into a scratch file, which is checked
 * (integrity_check) and then encrypted (AES-256-GCM) into the backup dir. A restore drill decrypts a backup into a
 * scratch dir, opens it, checks it and deletes the scratch. The key lives in <dataDir>/backup.key (0600); keep a copy
 * of it off the server, or backups cannot be restored.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite'
import { type Backup, newId, PrincipiaError } from '@principia/protocol'
import type { Core } from './core.ts'
import type { Inbox } from './inbox.ts'
import { toBackup } from './rows.ts'
import { iso, sha256Hex } from './util.ts'

const MAGIC = Buffer.from('PRNCBK1\n')
const DAY = 86_400_000

export interface DrillCheck {
  name: string
  ok: boolean
  detail: string
}

export class Backups {
  private readonly core: Core
  private readonly inbox: Inbox
  private running: Promise<Backup> | null = null

  constructor(core: Core, inbox: Inbox) {
    this.core = core
    this.inbox = inbox
  }

  private key(): Buffer {
    const path = join(this.core.config.dataDir, 'backup.key')
    if (!existsSync(path)) {
      mkdirSync(this.core.config.dataDir, { recursive: true })
      writeFileSync(path, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' })
    }
    const k = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64')
    if (k.length !== 32) throw new PrincipiaError('internal', 'backup.key must hold 32 bytes (base64)')
    return k
  }

  list(limit: number): Backup[] {
    return this.core.db.all('SELECT * FROM backups ORDER BY id DESC LIMIT :limit', { limit }).map(toBackup)
  }

  get(id: string): Backup {
    const r = this.core.db.get('SELECT * FROM backups WHERE id = :id', { id })
    if (!r) throw new PrincipiaError('not_found', `no backup ${id}`)
    return toBackup(r)
  }

  /** one backup at a time; a second call while one runs waits for it */
  run(kind: Backup['kind']): Promise<Backup> {
    if (!this.running) this.running = this.doRun(kind).finally(() => (this.running = null))
    return this.running
  }

  private async doRun(kind: Backup['kind']): Promise<Backup> {
    const { db, clock, config } = this.core
    mkdirSync(config.backupDir, { recursive: true, mode: 0o700 })
    const id = newId('backup', clock.now())
    const scratch = mkdtempSync(join(tmpdir(), 'principia-backup-'))
    try {
      const plain = join(scratch, 'state.db')
      await sqliteBackup(db.raw, plain)
      const check = checkDb(plain)
      if (!check.every((c) => c.ok)) throw new PrincipiaError('internal', `backup copy failed its check: ${check.map((c) => c.detail).join('; ')}`)
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', this.key(), iv)
      const body = Buffer.concat([cipher.update(readFileSync(plain)), cipher.final()])
      const out = Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body])
      const location = join(config.backupDir, `${id}.db.enc`)
      writeFileSync(location, out, { mode: 0o600 })
      db.run(`INSERT INTO backups(id, at, location, size_bytes, sha256, kind) VALUES (:id, :at, :location, :size, :sha, :kind)`, {
        id,
        at: iso(clock.now()),
        location,
        size: out.length,
        sha: sha256Hex(out),
        kind,
      })
      this.prune()
      this.core.log.info('backup made', { backupId: id, bytes: out.length })
      return this.get(id)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }

  private prune(): void {
    const keep = this.core.config.backupKeepDaily
    const old = this.core.db.all<{ id: string; location: string }>(`SELECT id, location FROM backups WHERE kind = 'daily' ORDER BY id DESC LIMIT -1 OFFSET :keep`, { keep })
    for (const b of old) {
      if (existsSync(b.location)) unlinkSync(b.location)
      this.core.db.run('DELETE FROM backups WHERE id = :id', { id: b.id })
    }
  }

  /** decrypt into a scratch dir, open, check, delete the scratch */
  drill(backupId: string | undefined): { backup: Backup; ok: boolean; checks: DrillCheck[] } {
    const b = backupId ? this.get(backupId) : this.list(1)[0]
    if (!b) throw new PrincipiaError('not_found', 'there is no backup yet', { hint: 'run backup.run first' })
    const checks: DrillCheck[] = []
    const scratch = mkdtempSync(join(tmpdir(), 'principia-drill-'))
    try {
      if (!existsSync(b.location)) {
        checks.push({ name: 'file', ok: false, detail: `missing: ${b.location}` })
      } else {
        const raw = readFileSync(b.location)
        const shaOk = sha256Hex(raw) === b.sha256
        checks.push({ name: 'sha256', ok: shaOk, detail: shaOk ? 'matches' : 'differs from the recorded hash' })
        try {
          if (!raw.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not a principia backup')
          const iv = raw.subarray(MAGIC.length, MAGIC.length + 12)
          const tag = raw.subarray(MAGIC.length + 12, MAGIC.length + 28)
          const d = createDecipheriv('aes-256-gcm', this.key(), iv)
          d.setAuthTag(tag)
          const plain = Buffer.concat([d.update(raw.subarray(MAGIC.length + 28)), d.final()])
          const path = join(scratch, 'restore.db')
          writeFileSync(path, plain, { mode: 0o600 })
          checks.push({ name: 'decrypt', ok: true, detail: `${plain.length} bytes` })
          checks.push(...checkDb(path))
        } catch (e) {
          checks.push({ name: 'decrypt', ok: false, detail: e instanceof Error ? e.message : String(e) })
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
    const ok = checks.length > 0 && checks.every((c) => c.ok)
    if (ok) this.core.db.run('UPDATE backups SET verified_at = :now WHERE id = :id', { id: b.id, now: iso(this.core.clock.now()) })
    this.core.db.setMeta('lastDrillAt', iso(this.core.clock.now()))
    if (!ok) this.inbox.create({ kind: 'backup_failed', title: 'Backup restore drill failed', body: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('\n') })
    return { backup: this.get(b.id), ok, checks }
  }

  lastBackupAt(): string | null {
    return this.core.db.get<{ at: string }>('SELECT at FROM backups ORDER BY id DESC LIMIT 1')?.at ?? null
  }

  /** daily backup, monthly drill */
  async tick(now: number): Promise<void> {
    const last = this.lastBackupAt()
    if (!last || now - Date.parse(last) >= DAY) {
      try {
        await this.run('daily')
      } catch (e) {
        this.core.log.error('daily backup failed', { error: e })
        if (!this.inbox.hasOpen('backup_failed')) this.inbox.create({ kind: 'backup_failed', title: 'Daily backup failed', body: e instanceof Error ? e.message : String(e) })
      }
    }
    const lastDrill = this.core.db.meta('lastDrillAt')
    if (this.lastBackupAt() && (!lastDrill || now - Date.parse(lastDrill) >= 30 * DAY)) {
      try {
        this.drill(undefined)
      } catch (e) {
        this.core.log.error('restore drill failed', { error: e })
      }
    }
  }
}

/** opens a database file read-only and checks it is a sound Principia database */
export function checkDb(path: string): DrillCheck[] {
  const checks: DrillCheck[] = []
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const ic = String((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check)
    checks.push({ name: 'integrity_check', ok: ic === 'ok', detail: ic })
    const v = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
    checks.push({ name: 'schema', ok: v >= 1, detail: `schema version ${v}` })
    const tables = ['projects', 'agents', 'routines', 'runs', 'inbox', 'audit']
    const counts = tables.map((t) => `${t}=${Number((db!.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n)}`)
    checks.push({ name: 'tables', ok: true, detail: counts.join(' ') })
  } catch (e) {
    checks.push({ name: 'open', ok: false, detail: e instanceof Error ? e.message : String(e) })
  } finally {
    db?.close()
  }
  return checks
}

export const fileSize = (p: string): number => statSync(p).size
