/**
 * QA of the runtime phase (CLI-FIRST.md §13.3), found by driving the built app with the real `principia` CLI on a
 * temp HIVE_USER_DATA. Both bugs here were `it.fails` and are fixed (a restore keeps the request records; a failed
 * verify is an error), so they are plain `it` now and guard against a regression.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallResult } from '../../../shared/commands/types'
import { exitCodeOf, FOUNDER_CLI } from '../../../shared/commands/types'
import { applyPendingRestore, createBackup, getBackup, listBackups, pendingRestore, requestRestore, verifyBackup } from '../../db/backup'
import type { DB } from '../../db'
import type { RuntimeHost } from '../composite/runtime'
import { makeFixture, nativeOk, type Fixture } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = { kind: 'caller' as const, caller: FOUNDER_CLI }
const result = (r: CallResult): unknown => (r.ok && !r.status ? r.result : undefined)

let tmp: string
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'principia-qa-rt-'))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** A runtime host over the fixture's own hive.db (a file under tmp, like the app's). */
function hostFor(db: () => DB): RuntimeHost {
  return {
    backups: {
      list: () => ({ backups: listBackups(tmp), pendingRestore: pendingRestore(tmp), lastRestore: null, lastError: null }),
      get: (id) => getBackup(tmp, id),
      create: (note) => createBackup({ userData: tmp, reason: 'manual', open: { 'hive.db': db() }, note: note ?? null }),
      verify: (id) => verifyBackup(tmp, id),
      restore: (id, by) => ({ restoring: requestRestore(tmp, id, by).id }),
      cancelRestore: () => ({ canceled: false })
    },
    wake: { status: () => ({ paused: false, running: false, pending: [], done: [], batch: 2, gapMs: 5000 }), pause: () => { throw new Error('unused') }, resume: () => { throw new Error('unused') } },
    daemon: () => ({ host: 'in-app' }),
    headless: () => true
  }
}

d('QA runtime phase (§13.3): fixed bugs', () => {
  // Repro (built app): `principia backup restore <id> --yes --request-id qa-restore-0001` → the app restarts into the
  // backup; then `principia backup restore <id> --yes --retry-request qa-restore-0001` (what the CLI itself tells you
  // to run when the reply is lost: "it never runs twice") → a NEW auditId, no `replayed`, a second restart and a second
  // pre-restore backup. The request record lived in hive.db, and hive.db was just replaced by the backup's copy.
  it('a restore retried with the same request id after the restart replays instead of restoring again', async () => {
    const file = path.join(tmp, 'hive.db')
    let f: Fixture = makeFixture({ file, runtime: hostFor(() => f.db) })
    const made = await f.layer.call({ v: 1, command: ['backup', 'create'], requestId: 'req_qa_backup_1' }, as)
    const id = (result(made) as { id: string }).id
    const first = await f.layer.call({ v: 1, command: ['backup', 'restore'], args: { id }, yes: true, requestId: 'req_qa_restore_retry' }, as)
    expect(exitCodeOf(first)).toBe(0)
    // the restart: the app closes hive.db, the swap runs before anything opens it, the app opens it again
    f.db.close()
    const applied = await applyPendingRestore(tmp)
    expect(applied?.ok).toBe(true)
    f = makeFixture({ file, noSeed: true, runtime: hostFor(() => f.db) })
    try {
      const retry = await f.layer.call({ v: 1, command: ['backup', 'restore'], args: { id }, yes: true, requestId: 'req_qa_restore_retry' }, as)
      // a retry must be the first answer replayed, never a second restore (and a second restart)
      expect(retry.ok && (retry.meta as { replayed?: boolean }).replayed).toBe(true)
      expect(pendingRestore(tmp)).toBeNull()
    } finally {
      f.db.close()
    }
  })

  // Repro (built app): corrupt a backup's hive.db, then `principia backup verify <id>; echo $?` prints
  // `"ok": false … "integrity": "database disk image is malformed"` and exits 0, so `backup verify <id> && …` goes on.
  it('backup verify of a backup that fails its check exits non-zero', async () => {
    const file = path.join(tmp, 'hive.db')
    const f: Fixture = makeFixture({ file, runtime: hostFor(() => f.db) })
    try {
      const id = (result(await f.layer.call({ v: 1, command: ['backup', 'create'], requestId: 'req_qa_backup_2' }, as)) as { id: string }).id
      const copy = path.join(tmp, 'backups', id, 'hive.db')
      const fd = fs.openSync(copy, 'r+')
      fs.writeSync(fd, Buffer.alloc(4096 * 4, 0xff), 0, 4096 * 4, 4096)
      fs.closeSync(fd)
      const r = await f.layer.call({ v: 1, command: ['backup', 'verify'], args: { id } }, as)
      expect((result(r) as { ok: boolean } | undefined)?.ok ?? false).toBe(false)
      expect(exitCodeOf(r)).not.toBe(0)
    } finally {
      f.db.close()
    }
  })
})
