/**
 * CLI-FIRST.md §13.3 (the runtime phase), through dispatch: backup list/create/verify/restore, serve restore
 * status/pause/resume and daemon status are the founder's alone; restore asks for --yes; the anonymous status says only
 * that Principia runs.
 */
import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallResult } from '../../../shared/commands/types'
import { exitCodeOf, FOUNDER_CLI } from '../../../shared/commands/types'
import { byPath } from '../../../shared/commands/registry'
import { createBackup, getBackup, listBackups, pendingRestore, requestRestore, verifyBackup } from '../../db/backup'
import { openDatabase, type DB } from '../../db'
import { WakeQueue } from '../../runtime/wake'
import type { RuntimeHost } from '../composite/runtime'
import { isPublicStatus, publicStatus } from '../publicStatus'
import { AGENT_A, GENERAL, makeFixture, nativeOk } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: typeof FOUNDER_CLI) => ({ kind: 'caller' as const, caller })
const result = (r: CallResult): unknown => (r.ok && !r.status ? r.result : undefined)
const code = (r: CallResult) => (r.ok ? (r.status ?? 'ok') : r.error.code)

let tmp: string
let hive: DB
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'principia-rt-'))
  hive = openDatabase(path.join(tmp, 'hive.db'))
})
afterEach(() => {
  hive.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

function host(restarts: string[] = []): RuntimeHost {
  const wake = new WakeQueue({ db: hive, generalId: 'co_personal', restart: (id) => (restarts.push(id), `${id}_new`), companyPaused: () => false })
  return {
    backups: {
      list: () => ({ backups: listBackups(tmp), pendingRestore: pendingRestore(tmp), lastRestore: null, lastError: null }),
      get: (id) => getBackup(tmp, id),
      create: (note) => createBackup({ userData: tmp, reason: 'manual', open: { 'hive.db': hive }, note: note ?? null }),
      verify: (id) => verifyBackup(tmp, id),
      restore: (id, by) => ({ restoring: requestRestore(tmp, id, by).id }),
      cancelRestore: () => ({ canceled: false })
    },
    wake: { status: () => wake.status(), pause: () => wake.pause(), resume: () => wake.resume() },
    daemon: () => ({ host: 'in-app', live: [], wake: wake.status() }),
    headless: () => true
  }
}

d('runtime commands (§13.3)', () => {
  it('are in the registry as founder-only, restore irreversible', () => {
    for (const p of ['backup list', 'backup create', 'backup verify', 'backup restore', 'serve restore status', 'serve restore pause', 'serve restore resume', 'daemon status']) {
      const s = byPath(p)!
      expect(s, p).toBeTruthy()
      expect(s.audience, p).toBe('human')
      expect(s.scope, p).toBe('founder')
    }
    expect(byPath('backup restore')!.approval).toBe('delete')
  })

  it('backup create then list shows it; verify checks it; restore needs --yes and then marks the restore', async () => {
    const f = makeFixture({ runtime: host() })
    const made = await f.layer.call({ v: 1, command: ['backup', 'create'], args: { note: 'before import' }, requestId: 'req_backup_1' }, as(FOUNDER_CLI))
    expect(code(made)).toBe('ok')
    const id = (result(made) as { id: string }).id
    expect(id).toMatch(/^bk_/)
    const list = result(await f.layer.call({ v: 1, command: ['backup', 'list'] }, as(FOUNDER_CLI))) as { items: { id: string; note?: string; files: string[] }[] }
    expect(list.items.map((b) => b.id)).toEqual([id])
    expect(list.items[0]).toMatchObject({ note: 'before import', files: ['hive.db'] })
    expect(result(await f.layer.call({ v: 1, command: ['backup', 'verify'], args: { id } }, as(FOUNDER_CLI)))).toMatchObject({ ok: true })
    // irreversible: the founder's CLI must say --yes
    const noYes = await f.layer.call({ v: 1, command: ['backup', 'restore'], args: { id }, requestId: 'req_restore_1' }, as(FOUNDER_CLI))
    expect(code(noYes)).toBe('confirm_required')
    expect(pendingRestore(tmp)).toBeNull()
    const yes = await f.layer.call({ v: 1, command: ['backup', 'restore'], args: { id }, yes: true, requestId: 'req_restore_2' }, as(FOUNDER_CLI))
    expect(code(yes)).toBe('ok')
    expect(pendingRestore(tmp)).toMatchObject({ id, by: 'founder/cli' })
    // an unknown id is not found, not a crash
    expect(code(await f.layer.call({ v: 1, command: ['backup', 'verify'], args: { id: 'bk_nope' } }, as(FOUNDER_CLI)))).toBe('not_found')
  })

  it('agents and General cannot back up, restore or pause the wake-up', async () => {
    const f = makeFixture({ runtime: host() })
    for (const caller of [AGENT_A, GENERAL]) {
      for (const command of [['backup', 'list'], ['backup', 'create'], ['serve', 'restore', 'pause'], ['daemon', 'status']]) {
        const r = await f.layer.call({ v: 1, command, requestId: 'req_x_12345678' }, as(caller as typeof FOUNDER_CLI))
        expect(exitCodeOf(r), `${caller.kind} ${command.join(' ')}`).toBe(5)
      }
    }
  })

  it('serve restore pause / resume / status drive the wake queue', async () => {
    const f = makeFixture({ runtime: host() })
    expect(result(await f.layer.call({ v: 1, command: ['serve', 'restore', 'pause'], requestId: 'req_pause_1' }, as(FOUNDER_CLI)))).toMatchObject({ paused: true })
    expect(result(await f.layer.call({ v: 1, command: ['serve', 'restore', 'status'] }, as(FOUNDER_CLI)))).toMatchObject({ paused: true, batch: 2, gapMs: 5000 })
    expect(result(await f.layer.call({ v: 1, command: ['serve', 'restore', 'resume'], requestId: 'req_resume_1' }, as(FOUNDER_CLI)))).toMatchObject({ paused: false })
    expect(result(await f.layer.call({ v: 1, command: ['daemon', 'status'] }, as(FOUNDER_CLI)))).toMatchObject({ host: 'in-app' })
  })

  it('without a runtime the commands say not_implemented', async () => {
    const f = makeFixture()
    expect(code(await f.layer.call({ v: 1, command: ['backup', 'list'] }, as(FOUNDER_CLI)))).toBe('not_implemented')
  })

  it('the anonymous status says only that Principia runs', () => {
    expect(isPublicStatus(['status'])).toBe(true)
    expect(isPublicStatus('status')).toBe(true)
    expect(isPublicStatus(['status', 'x'])).toBe(false)
    expect(isPublicStatus(['business', 'list'])).toBe(false)
    const r = publicStatus({ appVersion: '1.2.3', headless: true, peerCheck: 'ok', pid: 42 })
    expect(r).toMatchObject({ ok: true, result: { running: true, app: '1.2.3', headless: true, pid: 42, paired: false } })
    expect(Object.keys((r as { result: object }).result).sort()).toEqual(['app', 'headless', 'hint', 'paired', 'peerCheck', 'pid', 'running', 'schemaVersion'])
  })
})

void Database
