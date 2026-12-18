/**
 * One SQLite file (node:sqlite, WAL) holds all of principiad's state. Migrations are numbered and run in order inside
 * a transaction; PRAGMA user_version records the last one applied.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { MIGRATIONS } from './schema.ts'

export type Row = Record<string, unknown>
export type Params = Record<string, SQLInputValue>

export class Db {
  readonly raw: DatabaseSync
  readonly path: string
  private depth = 0

  constructor(path: string) {
    this.path = path
    this.raw = new DatabaseSync(path)
    this.raw.exec('PRAGMA journal_mode = WAL')
    this.raw.exec('PRAGMA synchronous = NORMAL')
    this.raw.exec('PRAGMA foreign_keys = ON')
    this.raw.exec('PRAGMA busy_timeout = 5000')
    this.migrate()
  }

  get schemaVersion(): number {
    return Number((this.raw.prepare('PRAGMA user_version').get() as Row).user_version)
  }

  private migrate(): void {
    const from = this.schemaVersion
    for (let i = from; i < MIGRATIONS.length; i++) {
      this.tx(() => {
        this.raw.exec(MIGRATIONS[i]!)
        this.raw.exec(`PRAGMA user_version = ${i + 1}`)
      })
    }
  }

  get<T = Row>(sql: string, params: Params = {}): T | undefined {
    return this.raw.prepare(sql).get(params) as T | undefined
  }

  all<T = Row>(sql: string, params: Params = {}): T[] {
    return this.raw.prepare(sql).all(params) as T[]
  }

  run(sql: string, params: Params = {}): { changes: number; lastInsertRowid: number } {
    const r = this.raw.prepare(sql).run(params)
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }
  }

  /** Runs fn in a transaction (nested calls join the outer one). fn must be synchronous. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++
      try {
        return fn()
      } finally {
        this.depth--
      }
    }
    this.raw.exec('BEGIN IMMEDIATE')
    this.depth = 1
    try {
      const out = fn()
      this.raw.exec('COMMIT')
      return out
    } catch (e) {
      this.raw.exec('ROLLBACK')
      throw e
    } finally {
      this.depth = 0
    }
  }

  meta(key: string): string | null {
    const r = this.get<{ value: string }>('SELECT value FROM meta WHERE key = :key', { key })
    return r ? r.value : null
  }

  setMeta(key: string, value: string | null): void {
    if (value === null) this.run('DELETE FROM meta WHERE key = :key', { key })
    else this.run('INSERT INTO meta(key, value) VALUES (:key, :value) ON CONFLICT(key) DO UPDATE SET value = excluded.value', { key, value })
  }

  close(): void {
    if (this.raw.isOpen) this.raw.close()
  }
}
