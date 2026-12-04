/**
 * End-to-end QA pass 5 of the whole feat/cli-first branch, after 01cd48b (agent task create keyed, whole command
 * cards, terminal wait timeout, trust is an allow-list). Found driving a built, isolated instance (temp
 * HIVE_USER_DATA, HIVE_DEV_FOUNDER_CLI=1, fake claude / codex / xcrun / open / osascript first on PATH, a QA login
 * shell, HIVE_DEV_OPEN_URL_LOG) with the real `principia` CLI from shell sessions in "Acme Inc", "Beta" and General,
 * from the founder's terminal and from the window's command door. All four pass-4 bugs are fixed live. Open bugs are
 * `it.fails`: a fix turns each one green (then drop the `.fails`).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { byPath } from '../../../shared/commands/registry'
import type { CompanyTaskInput } from '../../../shared/company'
import { guardAgentArgs } from '../guards'
import { AGENT_A, GENERAL, nativeOk, SLACK_A } from './fixture'
import { openDatabase, type DB } from '../../db'
import { Store } from '../../db/store'
import { CompanyStore } from '../../company'

const d = nativeOk ? describe : describe.skip
const spec = byPath('task create')!

describe('§14 a new task from an agent, General or a Slack run never starts done, canceled or in work', () => {
  // live (passes): `principia task create x --status done|canceled` from the Acme shell and from General
  // (--business acme) answer forbidden; triage, backlog and todo file the task with source agent.
  for (const [who, caller] of [['an agent', AGENT_A], ['General', GENERAL], ['a Slack run', SLACK_A]] as const) {
    for (const status of ['done', 'canceled', 'in_review', 'in_progress']) {
      it(`${who} cannot file a task as ${status}`, () => {
        const req = spec.expand!({ title: 'x', status, companyId: 'co_a' })
        expect(() => guardAgentArgs(spec, caller, req, 'r_1')).toThrow(/founder|starts on the board/)
      })
    }
  }
})

d('§14 an agent-filed task keyed by the caller', () => {
  let root: string
  let db: DB
  let c: CompanyStore
  let companyId: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa5-task-'))
    db = openDatabase(path.join(root, 'hive.db'))
    c = new CompanyStore(new Store(db), { companiesRoot: path.join(root, 'companies') })
    companyId = c.create({ name: 'Acme Inc' }).id
  })
  afterEach(() => {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const full = (title: string, sourceUrl: string | null): Record<string, unknown> => ({
    task: { title, description: '', companyId, repoId: null, status: 'todo', priority: 0, source: 'manual', sourceUrl, externalId: null, assigneeProfileId: null, parentId: null, dependencyIds: [] }
  })

  it('two calls under different request ids file two tasks', () => {
    const a = guardAgentArgs(spec, AGENT_A, full('first', null), 'r_a') as { task: CompanyTaskInput }
    const b = guardAgentArgs(spec, AGENT_A, full('second', null), 'r_b') as { task: CompanyTaskInput }
    expect(c.createTask(a.task).id).not.toBe(c.createTask(b.task).id)
  })

  // live (minor): from the Acme shell, `task create --task '{"title":"u1",...,"sourceUrl":"https://x.test/1"}'` filed
  // AI-7; a second call `{"title":"u2-should-be-new",...,"sourceUrl":"https://x.test/1"}` under a new request id
  // answered ok with AI-7 "u1" and filed nothing. CompanyStore.sourceKey prefers sourceUrl over the externalId the
  // guard pins, so two different agent tasks that cite the same link collapse into the first, and the agent is told
  // its new task exists. Possible fix: key an agent task by its externalId (keep sourceUrl as a plain link).
  it.fails('two agent tasks that cite the same link are two tasks', () => {
    const a = guardAgentArgs(spec, AGENT_A, full('u1', 'https://x.test/1'), 'r_u1') as { task: CompanyTaskInput }
    const b = guardAgentArgs(spec, AGENT_A, full('u2', 'https://x.test/1'), 'r_u2') as { task: CompanyTaskInput }
    const t1 = c.createTask(a.task)
    const t2 = c.createTask(b.task)
    expect(t2.id).not.toBe(t1.id)
    expect(t2.title).toBe('u2')
  })
})
