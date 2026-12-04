/**
 * Fixer, runtime phase pass 3 (§13.3): a restore under the LaunchAgent restarts through launchd; a restore never
 * brings back a revoked phone or token, nor reopens a decided approval; the wake queue leaves task work to its task.
 */
import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { exit: vi.fn(), relaunch: vi.fn(), getVersion: () => '0.0.0' }, dialog: {}, BrowserWindow: { getAllWindows: () => [] } }))

import { appEnv, renderPlist, runsAsService, serviceLabel, SERVICE_RESTART_EXIT } from '../serve'
import { serviceRestart } from '../wire'
import { applyPendingRestore, createBackup, readSecurityState, requestRestore } from '../../db/backup'
import { openDatabase } from '../../db'
import { Store } from '../../db/store'
import { markInterruptedAtQuit, pendingWake, WakeQueue, wakeBlocked } from '../wake'

let nativeOk = true
try {
  new Database(':memory:').close()
} catch {
  nativeOk = false
}
const d = nativeOk ? describe : describe.skip

let tmp: string
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'principia-rt-fix3-'))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('a restart under the LaunchAgent goes through launchd', () => {
  it('knows when it runs as the service of its data folder (label from launchd or the plist)', () => {
    const label = serviceLabel('/tmp/qa-data')
    expect(runsAsService({ XPC_SERVICE_NAME: label }, '/tmp/qa-data')).toBe(true)
    expect(runsAsService({ HIVE_SERVICE_LABEL: label }, '/tmp/qa-data')).toBe(true)
    expect(runsAsService({ XPC_SERVICE_NAME: 'application.com.apple.Terminal.123' }, '/tmp/qa-data')).toBe(false)
    expect(runsAsService({ XPC_SERVICE_NAME: label }, '/tmp/other-data')).toBe(false)
    expect(runsAsService({}, '/tmp/qa-data')).toBe(false)
  })

  it('the plist names its label in the env; an app started from the CLI never inherits it', () => {
    const label = serviceLabel('/tmp/qa-data')
    const text = renderPlist({ label, command: { file: '/x', args: ['--headless'], packaged: true }, userData: null, logPath: '/tmp/l' })
    expect(text).toContain('<key>HIVE_SERVICE_LABEL</key>')
    expect(text).not.toContain('HIVE_USER_DATA')
    expect(appEnv({ HIVE_SERVICE_LABEL: label, XPC_SERVICE_NAME: label, PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin' })
  })

  it('the final step closes hive.db and exits non-zero, so launchd (KeepAlive SuccessfulExit false) starts it again', () => {
    const close = vi.fn()
    const exit = vi.fn()
    serviceRestart({ db: { close } as never }, exit)()
    expect(close).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(SERVICE_RESTART_EXIT)
    expect(SERVICE_RESTART_EXIT).not.toBe(0)
    // a db already closed does not keep it from exiting
    const exit2 = vi.fn()
    serviceRestart({ db: { close: () => { throw new Error('closed') } } as never }, exit2)()
    expect(exit2).toHaveBeenCalledWith(SERVICE_RESTART_EXIT)
  })
})

d('a restore never rolls back what was revoked or decided', () => {
  const file = (): string => path.join(tmp, 'hive.db')
  const at = '2026-12-04T00:00:00.000Z'

  function seed(): void {
    const db = openDatabase(file())
    db.prepare("INSERT INTO phone_devices(id, name, token_hash, created_at, expires_at) VALUES ('dev_lost', 'Lost phone', 'abc', ?, ?)").run(at, at)
    db.prepare("INSERT INTO phone_devices(id, name, token_hash, created_at, expires_at) VALUES ('dev_kept', 'Phone', 'def', ?, ?)").run(at, at)
    db.prepare("INSERT INTO phone_devices(id, name, token_hash, created_at, expires_at) VALUES ('dev_gone', 'Deleted', 'ghi', ?, ?)").run(at, at)
    db.prepare("INSERT INTO cmd_tokens(id, hash, owner_id, issued_at, expires_at) VALUES ('tok_founder', 'h1', NULL, ?, ?)").run(at, at)
    db.prepare("INSERT INTO cmd_tokens(id, hash, owner_id, issued_at, expires_at) VALUES ('tok_live', 'h2', NULL, ?, ?)").run(at, at)
    for (const id of ['ap_paid', 'ap_open', 'ap_pruned']) {
      db.prepare("INSERT INTO cmd_approvals(id, request_id, principal, caller_json, command, args_json, args_redacted, kind, summary, status, ask_id, created_at, expires_at) VALUES (?, ?, 'founder', '{}', 'pay', '{}', '{}', 'money', 's', 'pending', NULL, ?, ?)").run(id, `req_${id}`, at, '2099-01-01T00:00:00.000Z')
    }
    db.prepare("INSERT INTO secrets(name, cipher, masked, created_at, updated_at) VALUES ('LEAKED_KEY', x'00', 'sk…', ?, ?)").run(at, at)
    db.close()
  }

  it('a phone revoked (or removed) after the backup stays revoked, so it cannot act as the founder again', async () => {
    seed()
    const b = await createBackup({ userData: tmp, reason: 'manual' })
    const db = openDatabase(file())
    db.prepare("UPDATE phone_devices SET token_hash = NULL, revoked_at = ? WHERE id = 'dev_lost'").run(at)
    db.prepare("DELETE FROM phone_devices WHERE id = 'dev_gone'").run()
    db.prepare("UPDATE cmd_tokens SET revoked_at = ? WHERE id = 'tok_founder'").run(at)
    db.prepare("UPDATE cmd_approvals SET status = 'approved', decided_at = ?, decided_by = 'founder', decided_via = 'phone' WHERE id = 'ap_paid'").run(at)
    db.prepare("DELETE FROM cmd_approvals WHERE id = 'ap_pruned'").run()
    db.prepare("DELETE FROM secrets WHERE name = 'LEAKED_KEY'").run()
    db.close()
    requestRestore(tmp, b.id, 'founder/cli')
    const r = await applyPendingRestore(tmp)
    expect(r).toMatchObject({ ok: true, security: { phonesRevoked: 2, tokensRevoked: 1, approvalsClosed: 2, keysBack: ['secret:LEAKED_KEY'] } })
    const after = new Database(file(), { readonly: true })
    const phone = (id: string) => after.prepare('SELECT token_hash, revoked_at FROM phone_devices WHERE id = ?').get(id) as { token_hash: string | null; revoked_at: string | null }
    expect(phone('dev_lost')).toMatchObject({ token_hash: null, revoked_at: expect.any(String) })
    expect(phone('dev_gone')).toMatchObject({ token_hash: null, revoked_at: expect.any(String) })
    expect(phone('dev_kept')).toEqual({ token_hash: 'def', revoked_at: null })
    const tok = (id: string) => (after.prepare('SELECT revoked_at FROM cmd_tokens WHERE id = ?').get(id) as { revoked_at: string | null }).revoked_at
    expect(tok('tok_founder')).not.toBeNull()
    expect(tok('tok_live')).toBeNull()
    const ap = (id: string) => (after.prepare('SELECT status FROM cmd_approvals WHERE id = ?').get(id) as { status: string }).status
    // approved after the backup: approved again, never pending (approving it again would pay twice)
    expect(ap('ap_paid')).toBe('approved')
    // still pending now: stays pending
    expect(ap('ap_open')).toBe('pending')
    // pending in the backup, gone now: expired
    expect(ap('ap_pruned')).toBe('expired')
    after.close()
  })

  it('when the data before cannot be read, every phone and token of the restored data is signed out', () => {
    expect(readSecurityState(path.join(tmp, 'missing.db'))).toMatchObject({ activePhones: null, activeTokens: null })
  })
})

d('the wake queue leaves task work to its task', () => {
  it('a task session is not brought back (its task is retried instead, resuming the conversation once)', async () => {
    const db = openDatabase(':memory:')
    try {
      const store = new Store(db)
      for (const id of ['s_task', 's_chat']) {
        store.insertSession({ id, title: id, profileId: 'p_1', adapter: 'claude', repoId: null, cwd: '/tmp', status: 'exited', pid: null, cols: 80, rows: 24, exitCode: null, startedAt: '2026-12-01T00:00:00.000Z', endedAt: null, artifactsDir: '/tmp/a/', fromRunId: null, agentSessionId: `conv-${id}`, logPath: '/tmp/l.log' })
      }
      db.prepare("UPDATE sessions SET task_id = 'task_1' WHERE id = 's_task'").run()
      markInterruptedAtQuit(db, [{ id: 's_task', open: true }, { id: 's_chat', open: false }])
      expect(pendingWake(db, '2000-01-01').find((c) => c.id === 's_task')?.taskId).toBe('task_1')
      expect(wakeBlocked(db, 's_task')).toMatch(/task/)
      const restarted: string[] = []
      const q = new WakeQueue({ db, generalId: 'co_personal', restart: (id) => (restarted.push(id), `${id}_new`), companyPaused: () => false, setTimer: () => null, clearTimer: () => undefined })
      q.start()
      await q.drain()
      expect(restarted).toEqual(['s_chat'])
      expect(q.status().done.find((e) => e.id === 's_task')).toMatchObject({ state: 'skipped', note: expect.stringMatching(/task/) })
    } finally {
      db.close()
    }
  })
})
