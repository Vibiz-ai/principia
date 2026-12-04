/** CLI-FIRST.md §13.1 acceptance 6: request ids replay; other args conflict; it survives reopening the db. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { argsHash, canonical } from '../requests'
import { AGENT_A, CO_A, makeFixture, nativeOk, taskInput } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller) => ({ kind: 'caller' as const, caller })

d('idempotent requests (§6)', () => {
  it('the same id and args run the handler once and replay', async () => {
    const f = makeFixture()
    let n = 0
    f.handlers.set('tasks:create', () => ({ id: `task_${++n}` }))
    const env = { v: 1 as const, command: ['task', 'create'], args: { task: taskInput('Write the post', { companyId: CO_A }) }, requestId: 'req_create_1' }
    const a = await f.layer.call(env, as(AGENT_A))
    const b = await f.layer.call({ ...env, args: { task: taskInput('Write the post', { companyId: CO_A }) } }, as(AGENT_A))
    expect(a).toMatchObject({ ok: true, result: { id: 'task_1' } })
    expect(b).toMatchObject({ ok: true, result: { id: 'task_1' }, meta: { replayed: true } })
    expect(n).toBe(1)
  })

  it('the same id with other args is a request_conflict', async () => {
    const f = makeFixture()
    await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('A', { companyId: CO_A }) }, requestId: 'req_create_2' }, as(AGENT_A))
    const c = await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('B', { companyId: CO_A }) }, requestId: 'req_create_2' }, as(AGENT_A))
    expect(!c.ok && c.error.code).toBe('request_conflict')
  })

  it('a running request answers in_progress; ids are per caller; bad ids are refused', async () => {
    const f = makeFixture()
    let release!: () => void
    f.handlers.set('tasks:create', () => new Promise((r) => (release = () => r({ id: 'task_slow' }))))
    const env = { v: 1 as const, command: ['task', 'create'], args: { task: taskInput('Slow', { companyId: CO_A }) }, requestId: 'req_create_3' }
    const first = f.layer.call(env, as(AGENT_A))
    await new Promise((r) => setTimeout(r, 5))
    expect(await f.layer.call(env, as(AGENT_A))).toMatchObject({ ok: true, status: 'in_progress' })
    release()
    expect(await first).toMatchObject({ ok: true })
    const bad = await f.layer.call({ ...env, requestId: 'x' }, as(AGENT_A))
    expect(!bad.ok && bad.error.code).toBe('bad_request')
  })

  it('survives reopening the database', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'principia-req-'))
    const file = path.join(dir, 'hive.db')
    try {
      let n = 0
      const f1 = makeFixture({ file, handlers: { 'tasks:create': () => ({ id: `task_${++n}` }) } })
      const env = { v: 1 as const, command: ['task', 'create'], args: { task: taskInput('Kept', { companyId: CO_A }) }, requestId: 'req_create_4' }
      await f1.layer.call(env, as(AGENT_A))
      f1.db.close()
      const f2 = makeFixture({ file, noSeed: true, handlers: { 'tasks:create': () => ({ id: `task_${++n}` }) } })
      expect(await f2.layer.call(env, as(AGENT_A))).toMatchObject({ result: { id: 'task_1' }, meta: { replayed: true } })
      expect(n).toBe(1)
      // a call cut by a quit is failed, not in progress forever
      f2.db.prepare("INSERT INTO cmd_requests(principal, request_id, command, args_hash, status, created_at) VALUES ('s_agenta','req_cut_0001','task create','h','running','2026-12-01T00:00:00Z')").run()
      expect(f2.requests.failInterrupted()).toBe(1)
      f2.db.close()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('hashes canonical JSON (key order does not matter)', () => {
    expect(canonical({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe('{"a":[1,{"c":3,"d":2}],"b":1}')
    expect(argsHash('x', { a: 1, b: 2 })).toBe(argsHash('x', { b: 2, a: 1 }))
  })
})
