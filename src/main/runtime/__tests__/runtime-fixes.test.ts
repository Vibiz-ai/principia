/** Fixer, runtime phase (§13.3): serve.log stays bounded; headless logs only to main.log; a restore keeps request records. */
import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { capServeLog, serveLogPath } from '../serve'
import { closeLog, initLog, log, setLogConsole } from '../../log'
import { applyPendingRestore, carryRequestRecords, createBackup, readRequestRecords, requestRestore } from '../../db/backup'
import { openDatabase } from '../../db'

let nativeOk = true
try {
  new Database(':memory:').close()
} catch {
  nativeOk = false
}

let tmp: string
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'principia-rt-fix-'))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('serve.log is bounded', () => {
  it('moves an oversized serve.log to serve.log.1 and empties it in place, so an open append handle keeps working', () => {
    const file = serveLogPath(tmp)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'x'.repeat(2000))
    const fd = fs.openSync(file, 'a')
    expect(capServeLog(file, 4000)).toBe(false)
    expect(capServeLog(file, 1000)).toBe(true)
    expect(fs.readFileSync(`${file}.1`, 'utf8')).toHaveLength(2000)
    fs.writeSync(fd, 'after\n')
    fs.closeSync(fd)
    expect(fs.readFileSync(file, 'utf8')).toBe('after\n')
    expect(capServeLog(path.join(tmp, 'missing.log'), 1)).toBe(false)
  })

  it('headless: log lines go to main.log only, not to stdout/stderr (which is serve.log)', () => {
    const main = path.join(tmp, 'main.log')
    initLog(main)
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      setLogConsole(false)
      log.error('headless error line')
      log.info('headless info line')
      expect(err).not.toHaveBeenCalled()
      expect(out).not.toHaveBeenCalled()
      setLogConsole(true)
      log.error('windowed error line')
      expect(err).toHaveBeenCalledTimes(1)
    } finally {
      setLogConsole(true)
      err.mockRestore()
      out.mockRestore()
      closeLog()
    }
    return new Promise<void>((r) => setTimeout(r, 50)).then(() => {
      const text = fs.readFileSync(main, 'utf8')
      expect(text).toContain('headless error line')
      expect(text).toContain('headless info line')
    })
  })
})

const d = nativeOk ? describe : describe.skip
d('a restore keeps the request records (§6)', () => {
  const rec = (id: string, status: string): void => {
    const db = new Database(path.join(tmp, 'hive.db'))
    db.prepare("INSERT INTO cmd_requests(principal, request_id, command, args_hash, status, outcome_json, created_at) VALUES ('founder', ?, 'backup.restore', 'h', ?, '{\"ok\":true}', '2026-12-04T00:00:00Z')").run(id, status)
    db.close()
  }

  it('carries finished records of the replaced hive.db into the restored one; a waiting one is not carried', async () => {
    openDatabase(path.join(tmp, 'hive.db')).close()
    const b = await createBackup({ userData: tmp, reason: 'manual' })
    rec('req_after_backup_1', 'done')
    rec('req_waiting_00001', 'waiting')
    requestRestore(tmp, b.id, 'founder/cli')
    const r = await applyPendingRestore(tmp)
    expect(r).toMatchObject({ ok: true, requestsCarried: 1 })
    expect(readRequestRecords(path.join(tmp, 'hive.db')).map((x) => x.request_id)).toEqual(['req_after_backup_1'])
  })

  it('creates the table in a restored hive.db from before the command layer', () => {
    const file = path.join(tmp, 'old.db')
    new Database(file).close()
    expect(carryRequestRecords(file, [{ principal: 'founder', request_id: 'req_x_0000001', command: 'backup.restore', args_hash: 'h', status: 'done', outcome_json: null, created_at: 'now', unknown_col: 1 }])).toBe(1)
    expect(readRequestRecords(file)).toHaveLength(1)
  })
})
