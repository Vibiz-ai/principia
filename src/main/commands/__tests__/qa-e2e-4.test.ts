/**
 * End-to-end QA pass 4 of the whole feat/cli-first branch, after c655ad1 (founder-token writes wait for a tap; task
 * create rules; partial business names; whole cards) and 258c234 (§11 gaps). Found driving a built, isolated instance
 * (temp HIVE_USER_DATA, HIVE_DEV_FOUNDER_CLI=1, fake claude / codex / xcrun / open first on PATH, a QA login shell) with
 * the real `principia` CLI from shell sessions in "Acme Inc", "Beta" and General, from the founder's terminal and from
 * the window's command door. Open bugs are `it.fails`: a fix turns each one green (then drop the `.fails`).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { byPath } from '../../../shared/commands/registry'
import type { CallEnvelope } from '../../../shared/commands/types'
import type { CompanyTaskInput } from '../../../shared/company'
import type { AgentNode, Ask } from '../../../shared/live'
import { timeoutFor } from '../../../cli/run'
import { guardAgentArgs } from '../guards'
import { cardDetail } from '../approvals'
import { AGENT_A, GENERAL, nativeOk, SLACK_A } from './fixture'
import { openDatabase, type DB } from '../../db'
import { Store } from '../../db/store'
import { LiveStore } from '../../db/liveStore'
import { CompanyStore } from '../../company'

const d = nativeOk ? describe : describe.skip

d('§14 task create from an agent, General or a Slack run against the real board', () => {
  // live (major, a regression of c655ad1): in an Acme shell session `principia task create "plain from agent"` and in
  // General's shell `principia task create "from general" --business acme` both answer
  //   {"code":"bad_request","message":"Imported tasks need a source URL or external ID"}
  // and no task is filed; every --status (todo, triage, backlog) fails the same way. Before c655ad1 the same calls
  // filed the task. Cause: guards.ts pins `source: 'agent'` but leaves sourceUrl / externalId null, and
  // CompanyStore.sourceKey (company/index.ts:345-347) treats every non-manual source as an import that needs one. The
  // layer tests (fixer-e2e-3) mock tasks:create, so they never meet the real store.
  let root: string
  let db: DB
  let c: CompanyStore
  let companyId: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa4-task-'))
    db = openDatabase(path.join(root, 'hive.db'))
    const store = new Store(db)
    c = new CompanyStore(store, { companiesRoot: path.join(root, 'companies') })
    companyId = c.create({ name: 'Acme Inc' }).id
  })
  afterEach(() => {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const spec = byPath('task create')!
  const shortForm = (): Record<string, unknown> => spec.expand!({ title: 'Fix the footer', brief: 'It overlaps', companyId })

  it('the founder\'s short form files a task (control)', () => {
    const req = guardAgentArgs(spec, { kind: 'founder', via: 'ui', personId: 'founder' }, shortForm()) as { task: CompanyTaskInput }
    expect(c.createTask(req.task).title).toBe('Fix the footer')
  })
  for (const [who, caller] of [['an agent', AGENT_A], ['General', GENERAL], ['a Slack run', SLACK_A]] as const) {
    it(`${who}'s short form files a task in todo with source agent`, () => {
      const req = guardAgentArgs(spec, caller, shortForm()) as { task: CompanyTaskInput }
      const t = c.createTask(req.task)
      expect(t.status).toBe('todo')
      expect(t.source).toBe('agent')
      expect(t.externalId).toMatch(/^[^:]+:[0-9a-f]{16}$/)
      // a request cannot name another chat's prefix
      const forged = guardAgentArgs(spec, caller, { ...shortForm(), task: { ...(shortForm().task as object), externalId: 's_other:x' } }) as { task: CompanyTaskInput }
      expect(forged.task.externalId).not.toBe('s_other:x')
      // a retry under the same request id keys the same task (§6: the args hash and the board's source key match)
      const a = guardAgentArgs(spec, caller, shortForm(), 'r_same_request_1') as { task: CompanyTaskInput }
      const b = guardAgentArgs(spec, caller, shortForm(), 'r_same_request_1') as { task: CompanyTaskInput }
      expect(a.task.externalId).toBe(b.task.externalId)
      expect(c.createTask(a.task).id).toBe(c.createTask(b.task).id)
    })
  }
})

d('§5 a full-content or terminal card shows the whole request on the Mac and the phone', () => {
  // live (major, the promised "whole cards" fix): from the founder's paired terminal
  //   principia task create "long brief from founder terminal" --brief "<9000 C> END-OF-BRIEF" --business acme --wait 0
  // made a terminal card; `approval show` has all 9355 characters (fixed), but the card itself, the Ask that
  // Needs you (AskCard.tsx `ask.detail`) and the phone (remote/views.ts `i.detail`) render, has a 300-character detail
  // ending in "…" (`ask list` shows detail length 300). cardDetail builds the whole body (approvals.ts), then
  // LiveStore.insertAsk stores `this.red(a.detail, 300)` (db/liveStore.ts:576), so the founder taps Approve on a part
  // of a money / post / email / terminal request. Same for slack draft decide's pinned text (up to 3000 chars).
  let db: DB
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa4-ask-'))
    db = openDatabase(path.join(root, 'hive.db'))
  })
  afterEach(() => {
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  it('the Ask keeps the whole card body of a public post', () => {
    const live = new LiveStore(db)
    const post = `${'A'.repeat(2500)} END-OF-POST`
    const detail = cardDetail({ kind: 'public_post', argsRedacted: JSON.stringify({ id: 'sd_1', decision: 'send', text: post }) })
    expect(detail).toContain('END-OF-POST')
    const ts = new Date().toISOString()
    const root = live.insertAgent({ id: 'ag_qa4root00', kind: 'session', parentId: null, rootId: 'ag_qa4root00', sessionId: null, runId: null, stepId: null, provider: 'shell', repoId: null, cwd: '/tmp', title: 'Terminal', agentType: null, externalId: null, toolUseId: null, model: null, depth: 0, background: false, attribution: 'exact', status: 'working', needs: null, seen: false, activity: null, lastTool: null, toolCount: 0, memReads: 0, filesTouched: [], tokensIn: null, tokensOut: null, costUsd: null, modelUsage: null, report: null, startedAt: ts, updatedAt: ts, endedAt: null } as AgentNode)
    const ask: Ask = {
      id: 'ask_qa4full00',
      agentId: root.id,
      rootId: root.id,
      sessionId: null,
      runId: null,
      stepId: null,
      provider: 'shell',
      kind: 'command',
      channel: 'cli',
      title: 'An agent in Acme wants to send or discard a draft reply',
      detail,
      toolName: null,
      toolInput: null,
      question: 'principia slack draft decide',
      options: [
        { id: 'approve', label: 'Approve', kind: 'allow' },
        { id: 'deny', label: 'Deny', kind: 'deny' }
      ],
      status: 'open',
      answer: null,
      answeredVia: null,
      createdAt: new Date().toISOString(),
      answeredAt: null,
      expiresAt: null,
      cmdApprovalId: 'ap_qa4full00'
    } as Ask
    const saved = live.insertAsk({ ...ask, gateId: null })
    expect(saved.detail).toContain('END-OF-POST')
  })
})

describe('§11 terminal wait from the CLI', () => {
  // live (major, a new command of 258c234): `principia terminal wait s_<beta shell> --for idle` from the founder's
  // terminal printed, after 60 s, "principia: Principia is not reachable (Principia did not answer in 60s)." The
  // command's default wait is 600 s (max 3300, exit 7 when it runs out), but timeoutFor (cli/run.ts:79) sizes the
  // socket wait only for `wait`, `chat result` and a few others: every `terminal wait` longer than 60 s is reported as
  // Principia being down, never as met or wait_timeout.
  it('the CLI waits as long as the command may (default 600 s, --timeout up to 3300 s)', () => {
    const spec = byPath('terminal wait')!
    const env = (args: Record<string, unknown>): CallEnvelope => ({ v: 1, command: spec.path, args }) as CallEnvelope
    expect(timeoutFor(spec, env({ id: 's_x', for: 'exit' }))).toBeGreaterThan(600_000)
    expect(timeoutFor(spec, env({ id: 's_x', for: 'idle', timeout: 1200 }))).toBeGreaterThan(1_200_000)
  })
})
