/** CLI-FIRST.md §13.3 acceptance 1: backups are whole databases, rotate 24 + 14, and restore swaps at the next start. */
import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyPendingRestore,
  BackupScheduler,
  backupBeforeMigration,
  backupsDir,
  createBackup,
  getBackup,
  integrityOf,
  KEEP_DAILY,
  KEEP_HOURLY,
  lastRestore,
  listBackups,
  pendingRestore,
  requestRestore,
  rotation,
  verifyBackup
} from '../backup'
import { openDatabase } from '../index'

let nativeOk = true
try {
  new Database(':memory:').close()
} catch {
  nativeOk = false
}
const d = nativeOk ? describe : describe.skip

let tmp: string
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'principia-backup-'))
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

function seed(file: string, rows: string[]): Database.Database {
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)')
  for (const r of rows) db.prepare('INSERT INTO t (v) VALUES (?)').run(r)
  return db
}
const rowsOf = (file: string): string[] => {
  const db = new Database(file, { readonly: true })
  try {
    return (db.prepare('SELECT v FROM t ORDER BY rowid').all() as { v: string }[]).map((r) => r.v)
  } finally {
    db.close()
  }
}

d('backups', () => {
  it('copies every database while it is open and written to, and each copy passes integrity_check', async () => {
    const hive = seed(path.join(tmp, 'hive.db'), ['a', 'b'])
    seed(path.join(tmp, 'memory.db'), ['m']).close()
    const b = await createBackup({ userData: tmp, reason: 'manual', open: { 'hive.db': hive }, appVersion: '9.9.9' })
    hive.prepare('INSERT INTO t (v) VALUES (?)').run('after')
    expect(b.files.map((f) => f.name).sort()).toEqual(['hive.db', 'memory.db'])
    for (const f of b.files) {
      expect(f.integrity).toBe('ok')
      expect(integrityOf(path.join(backupsDir(tmp), b.id, f.name))).toBe('ok')
    }
    // the copy holds what was there when it was taken (WAL included), not what came after
    expect(rowsOf(path.join(backupsDir(tmp), b.id, 'hive.db'))).toEqual(['a', 'b'])
    expect(listBackups(tmp).map((x) => x.id)).toEqual([b.id])
    expect(verifyBackup(tmp, b.id).ok).toBe(true)
    expect((fs.statSync(path.join(backupsDir(tmp), b.id, 'hive.db')).mode & 0o777).toString(8)).toBe('600')
    hive.close()
  })

  it('fails a backup whose copy is damaged, and verify finds a copy damaged later', async () => {
    seed(path.join(tmp, 'hive.db'), ['x']).close()
    const b = await createBackup({ userData: tmp, reason: 'manual' })
    const copy = path.join(backupsDir(tmp), b.id, 'hive.db')
    const buf = fs.readFileSync(copy)
    buf.fill(7, 100, 4000)
    fs.writeFileSync(copy, buf)
    const v = verifyBackup(tmp, b.id)
    expect(v.ok).toBe(false)
    expect(() => requestRestore(tmp, b.id, 'founder/cli')).toThrow(/failed its check/)
    expect(pendingRestore(tmp)).toBeNull()
  })

  it('rotation keeps the newest 24 hourly plus the newest of each of the last 14 days, and every manual one up to 10', () => {
    const entries: { id: string; createdAt: string; reason: 'hourly' | 'manual' }[] = []
    // 40 days of hourly backups, 6 a day
    for (let day = 0; day < 40; day++) {
      for (let h = 0; h < 6; h++) {
        const at = new Date(Date.UTC(2026, 10, 30) - day * 86400_000 + h * 3600_000)
        entries.push({ id: `h_${day}_${h}`, createdAt: at.toISOString(), reason: 'hourly' })
      }
    }
    for (let i = 0; i < 12; i++) entries.push({ id: `m_${i}`, createdAt: new Date(Date.UTC(2026, 9, 1) + i * 1000).toISOString(), reason: 'manual' })
    const drop = new Set(rotation(entries))
    const kept = entries.filter((e) => !drop.has(e.id))
    const hourly = kept.filter((e) => e.reason === 'hourly')
    const days = new Set(hourly.map((e) => e.createdAt.slice(0, 10)))
    expect(days.size).toBe(KEEP_DAILY)
    // the newest 24 are 4 days (6 a day); the other 10 days keep one each
    expect(hourly.length).toBe(KEEP_HOURLY + (KEEP_DAILY - 4))
    expect(kept.filter((e) => e.reason === 'manual').map((e) => e.id).sort()).toEqual(['m_10', 'm_11', 'm_2', 'm_3', 'm_4', 'm_5', 'm_6', 'm_7', 'm_8', 'm_9'])
    // each kept day keeps its newest
    expect(kept.some((e) => e.id === 'h_13_5')).toBe(true)
    expect(kept.some((e) => e.id === 'h_13_4')).toBe(false)
    expect(kept.some((e) => e.id.startsWith('h_14_'))).toBe(false)
  })

  it('the hourly check backs up only when something changed', async () => {
    const hive = seed(path.join(tmp, 'hive.db'), ['a'])
    let t = Date.UTC(2026, 11, 1, 10)
    const s = new BackupScheduler({ userData: tmp, open: () => ({ 'hive.db': hive }), now: () => new Date((t += 1000)) })
    expect(await s.tick()).not.toBeNull()
    expect(await s.tick()).toBeNull()
    await new Promise((r) => setTimeout(r, 20))
    hive.prepare('INSERT INTO t (v) VALUES (?)').run('b')
    const third = await s.tick()
    expect(s.lastError).toBeNull()
    expect(third).not.toBeNull()
    expect(listBackups(tmp)).toHaveLength(2)
    hive.close()
  })

  it('restore swaps at the next start, keeps what was there as a pre-restore backup, and runs once', async () => {
    const hive = seed(path.join(tmp, 'hive.db'), ['old'])
    seed(path.join(tmp, 'memory.db'), ['mem-old']).close()
    const b = await createBackup({ userData: tmp, reason: 'manual', open: { 'hive.db': hive } })
    hive.prepare('INSERT INTO t (v) VALUES (?)').run('new')
    hive.close()
    const m = new Database(path.join(tmp, 'memory.db'))
    m.prepare('INSERT INTO t (v) VALUES (?)').run('mem-new')
    m.close()

    requestRestore(tmp, b.id, 'founder/cli')
    expect(pendingRestore(tmp)?.id).toBe(b.id)
    // nothing changes before the next start
    expect(rowsOf(path.join(tmp, 'hive.db'))).toEqual(['old', 'new'])

    const r = await applyPendingRestore(tmp)
    expect(r?.ok).toBe(true)
    expect(rowsOf(path.join(tmp, 'hive.db'))).toEqual(['old'])
    expect(rowsOf(path.join(tmp, 'memory.db'))).toEqual(['mem-old'])
    // the previous data is a backup of its own (a restore can be undone)
    const prev = getBackup(tmp, r!.previous!)!
    expect(prev.reason).toBe('pre-restore')
    expect(rowsOf(path.join(backupsDir(tmp), prev.id, 'hive.db'))).toEqual(['old', 'new'])
    expect(rowsOf(path.join(backupsDir(tmp), prev.id, 'memory.db'))).toEqual(['mem-old', 'mem-new'])
    expect(lastRestore(tmp)?.ok).toBe(true)
    // the marker is gone: the next start does nothing
    expect(pendingRestore(tmp)).toBeNull()
    expect(await applyPendingRestore(tmp)).toBeNull()
  })

  it('a restore that cannot be done leaves the data alone and does not ask again', async () => {
    seed(path.join(tmp, 'hive.db'), ['keep']).close()
    const b = await createBackup({ userData: tmp, reason: 'manual' })
    requestRestore(tmp, b.id, 'founder/cli')
    fs.rmSync(path.join(backupsDir(tmp), b.id), { recursive: true })
    const r = await applyPendingRestore(tmp)
    expect(r?.ok).toBe(false)
    expect(rowsOf(path.join(tmp, 'hive.db'))).toEqual(['keep'])
    expect(pendingRestore(tmp)).toBeNull()
  })

  it('takes a hive.db copy before a migration, and the app opens the restored copy', () => {
    const file = path.join(tmp, 'hive.db')
    const db = openDatabase(file)
    const b = backupBeforeMigration(db, tmp, 1)
    db.close()
    expect(b.reason).toBe('pre-migration')
    const copy = openDatabase(path.join(backupsDir(tmp), b.id, 'hive.db'))
    expect(copy.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toBeTruthy()
    copy.close()
  })
})
