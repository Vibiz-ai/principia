/**
 * QA of the Foundation (CLI-FIRST.md §13.1), bugs found driving the built app over the socket.
 * Each `it.fails` states the behavior the design asks for and FAILS today, so the suite stays green while the bug is
 * open. When a bug is fixed its `it.fails` starts failing: turn it into a plain `it`.
 */
import { describe, expect, it } from 'vitest'
import type { Caller } from '../../../shared/commands/types'
import { currentCall } from '../context'
import { Reaper, type ProcessTable, type ProcRow } from '../../engine/reaper'
import { makePeerCheck } from '../peer'
import type { TokenInfo } from '../tokens'
import { AGENT_A, CO_A, CO_B, GENERAL, makeFixture, nativeOk, row, taskInput } from './fixture'

const d = nativeOk ? describe : describe.skip
const as = (caller: Caller, depth?: number) => ({ kind: 'caller' as const, caller, ...(depth !== undefined ? { depth } : {}) })

d('QA: Foundation bugs (each it.fails = an open bug)', () => {
  // Live repro: an Acme agent ran `forum thread {messageId: <Beta msg>}`, `forum edit`, `forum react`,
  // `forum channel update`, `forum to-task` and all ran in Beta, as Beta's owner. fmsg_/fch_/fmb_ ids are not resolved.
  it.fails('§4: a business agent cannot read or edit another business\'s Forum message (fmsg_ ids resolve to their business)', async () => {
    const f = makeFixture()
    row(f.db, 'forum_messages', { id: 'fmsg_beta1', company_id: CO_B, channel_id: 'fch_beta', author_id: 'fmb_founder_b', kind: 'text', text: 'Beta only' })
    for (const [command, args] of [
      [['forum', 'thread'], { messageId: 'fmsg_beta1' }],
      [['forum', 'edit'], { messageId: 'fmsg_beta1', text: 'edited by Acme' }],
      [['forum', 'react'], { messageId: 'fmsg_beta1', emoji: 'x' }]
    ] as const) {
      const r = await f.layer.call({ v: 1, command, args }, as(AGENT_A))
      expect(r.ok).toBe(false)
    }
    expect(f.calls).toEqual([])
  })

  // Live repro: an Acme agent ran `chat history list` (217 of the founder's Claude conversations from every folder on
  // the Mac) and `chat history show <id>` (133 KB transcript of a conversation in /Users/<founder>).
  it.fails('§4: a business agent never reads past conversations outside its business (history:get)', async () => {
    const f = makeFixture()
    const r = await f.layer.call({ v: 1, command: ['chat', 'history', 'show'], args: { id: '421a1455-c62d-4d7c-9827-9bf58890783d' } }, as(AGENT_A))
    expect(r.ok).toBe(false)
    expect(f.calls.filter((c) => c.channel === 'history:get')).toEqual([])
  })

  // Live repro: General ran `task create … --request-id qa_gen_0002` (done), then `request show qa_gen_0002` → not_found.
  it.fails('§6: General can read its own request with `request show`', async () => {
    const f = makeFixture()
    const c = await f.layer.call({ v: 1, command: ['task', 'create'], args: { task: taskInput('From General', { companyId: CO_A }) }, requestId: 'req_general_1' }, as(GENERAL))
    expect(c.ok).toBe(true)
    const r = await f.layer.call({ v: 1, command: ['request', 'show'], args: { id: 'req_general_1' } }, as(GENERAL))
    expect(r).toMatchObject({ ok: true, result: { status: 'done' } })
  })

  // Live repro: Acme agent `status` returned activeByCompany / nextFireByCompany / last24hByCompany keyed by every
  // business id (Beta's and General's included).
  it.fails('§4: `status` (scope any) shows a business agent nothing about other businesses', async () => {
    const f = makeFixture({ handlers: { 'app:status': () => ({ runningSessions: 2, activeByCompany: { [CO_A]: { running: 1 }, [CO_B]: { running: 1 } } }) } })
    const r = await f.layer.call({ v: 1, command: ['status'] }, as(AGENT_A))
    expect(JSON.stringify(r)).not.toContain(CO_B)
  })

  // Live repro: depth-1 agent over the spend cap → money approval → Approve on the Mac → the new session's token had
  // depth 1 (cmd_depth 0), not 2. An approved call runs at depth 0, so approvals reset the depth limit.
  it.fails('§5/§8.2: an approved call runs at the caller\'s own depth, not 0', async () => {
    const f = makeFixture()
    let depth: number | undefined
    f.handlers.set('taskWork:remove', () => {
      depth = currentCall()?.depth
      return 'ok'
    })
    const r = await f.layer.call({ v: 1, command: ['task', 'work', 'remove'], args: { id: 'task_other' }, requestId: 'req_depth_1' }, as(AGENT_A, 2))
    const id = r.ok && r.status === 'waiting_for_you' ? r.approval.id : ''
    await f.approvals.decide(id, 'approve', 'ui')
    expect(depth).toBe(2)
  })

  // Live: walking `activity list --limit 7` with each cursor gave 63 rows, 55 unique: every call (the activity list
  // itself) adds an audit row at the top, so offset cursors repeat rows.
  it.fails('§8.1: walking `activity list` with cursors returns each row once', async () => {
    const f = makeFixture()
    for (let i = 0; i < 12; i++) await f.layer.call({ v: 1, command: ['task', 'list'] }, as(AGENT_A))
    const seen: string[] = []
    let cursor: string | undefined
    for (let n = 0; n < 20; n++) {
      const r = await f.layer.call({ v: 1, command: ['activity', 'list'], limit: 5, ...(cursor ? { cursor } : {}) }, as(AGENT_A))
      if (!r.ok || !('result' in r)) throw new Error('activity list failed')
      seen.push(...(r.result as { id: string }[]).map((e) => e.id))
      cursor = r.meta.nextCursor ?? undefined
      if (!cursor) break
    }
    expect(new Set(seen).size).toBe(seen.length)
  })

  // Live: `forum read --limit 200` and `chat history list --limit 500` return the handler's own first page (60 / 100)
  // with no nextCursor; the design says native pagers get the limit passed through.
  it.fails('§8.1: a native list (forum read) gets --limit passed through to its handler', async () => {
    const f = makeFixture()
    row(f.db, 'forum_channels', { id: 'fch_acme', company_id: CO_A, kind: 'public', name: 'general' })
    await f.layer.call({ v: 1, command: ['forum', 'read'], args: { channelId: 'fch_acme' }, limit: 150 }, as(AGENT_A))
    const req = f.calls.find((c) => c.channel === 'forum:messages')?.req as { limit?: number } | undefined
    expect(req?.limit).toBe(150)
  })
})

// Live repro (built app): from a plain Terminal outside Principia,
//   HIVE_SPAWN_ID=<Acme session id> HIVE_USER_DATA=<userData> PRINCIPIA_TOKEN=<leaked Acme token> <client> task list
// was accepted as the Acme agent. The peer check trusts env tags, which any same-uid process can set.
describe('QA: peer check vs forged env (§3.3)', () => {
  const UD = '/tmp/ud'
  const ps = (rows: Partial<ProcRow>[]): ProcRow[] => rows.map((r) => ({ pid: 0, ppid: 1, pgid: 0, etimeMs: 1000, command: 'x', env: null, ...r }) as ProcRow)
  const rows = ps([
    { pid: 100, ppid: 1, pgid: 100, command: 'Principia' },
    { pid: 200, ppid: 100, pgid: 200, command: 'zsh', env: ` HIVE_SPAWN_ID=s_a HIVE_USER_DATA=${UD} ` },
    // a stray terminal process outside every Principia tree that set the two env vars itself
    { pid: 500, ppid: 1, pgid: 500, command: 'node client', env: ` HIVE_SPAWN_ID=s_a HIVE_USER_DATA=${UD} ` }
  ])
  const table: ProcessTable = { snapshot: async () => rows, snapshotSync: () => rows, signal: () => true, cwds: async () => new Map() }
  const reaper = new Reaper({ userData: UD, table, selfPid: 100, selfSpawnId: null, sampleMs: 0 })
  reaper.register('s_a', 200)
  const check = makePeerCheck({ belongsTo: (o, p) => reaper.belongsTo(o, p), underAnyOwner: (p) => reaper.underAnyOwner(p) })
  const tok: TokenInfo = { id: 'tok_1', ownerId: 's_a', caller: AGENT_A, depth: 1, parentId: null, personId: 'founder', expiresAt: '' }

  it.fails('a process outside the owner\'s tree is refused even when it sets HIVE_SPAWN_ID / HIVE_USER_DATA itself', async () => {
    await expect(check(tok, 500)).rejects.toThrow(/only inside the session/)
  })
})
