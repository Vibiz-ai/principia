import { describe, expect, it } from 'vitest'
import { heldSessions, keptIds, reattachSessions, type ReattachDeps } from '../reattach'
import type { ProcInfo, HoldInfo } from '../../../daemon/protocol'
import type { DaemonClient } from '../daemonClient'
import type { Session } from '../../../shared/types'

const client = { hello: { daemon: '1+b' } } as unknown as DaemonClient
const proc = (procId: string, sessionId: string, o: Partial<ProcInfo> = {}): ProcInfo =>
  ({ procId, sessionId, kind: 'pty', pid: 100, startedAt: `2026-12-05T00:00:0${procId.slice(-1)}Z`, meta: { role: 'pty' }, exited: null, out: { start: 0, end: 10 }, err: { start: 0, end: 0 }, in: { start: 0, end: 0 }, mark: 4, ...o }) as ProcInfo
const row = (id: string, status: Session['status'] = 'running'): Session => ({ id, status }) as Session

function deps(rows: Record<string, Session>, exitedAtAttach: Record<string, { code: number | null; signal: number | null; at: string }> = {}) {
  const log: string[] = []
  const remote = (p: ProcInfo) => ({ prime: (o: number, e: number, pid: number) => log.push(`prime ${p.procId} ${o} ${e} ${pid}`), detach: () => log.push(`detach ${p.procId}`) })
  const d: ReattachDeps = {
    attach: async (_c, p, from) => {
      log.push(`attach ${p.procId} from ${from?.out ?? '-'}`)
      return { remote: remote(p) as never, snap: { info: { exited: exitedAtAttach[p.procId] ?? p.exited }, out: { start: from?.out ?? 0, data: 'MISSED' }, err: { start: 0, data: '' }, in: { start: 0, data: '' } } }
    },
    discard: async (_c, p) => void log.push(`discard ${p.procId}`),
    unhold: (id) => void log.push(`unhold ${id}`),
    getSession: (id) => rows[id] ?? null,
    sessions: {
      reattach: (s, _pty, o) => (log.push(`reattach ${s.id} missed=${o.missed ?? ''} grant=${o.memoryGrantId ?? ''}`), s),
      finishAway: (s, exit, o) => (log.push(`finish ${s.id} ${exit.code} missed=${o.missed ?? ''}`), s)
    },
    chats: { reattach: (id, meta, p) => (log.push(`chat ${id} ${meta.state.mode} ${p?.kind ?? 'asleep'}`), {} as never) },
    reopenChannel: () => null,
    grantOf: (id) => (id === 's_a' ? 'g_1' : null),
    interrupted: (s, why) => void log.push(`interrupted ${s.id} ${why}`)
  }
  return { d, log }
}

const chatHold = (sessionId: string, mode: 'chat' | 'terminal' = 'chat'): HoldInfo =>
  ({ sessionId, meta: { kind: 'chat', v: 1, file: '/c', interactiveArgs: [], cwd: '/', env: {}, cols: 80, rows: 24, state: { mode, startedAs: mode, convId: 'c1', started: true, model: null, permissionMode: null, titled: false } }, heldAt: 'x' }) as HoldInfo

describe('reattach (CLI-FIRST.md §13.3)', () => {
  it('groups holdings by session and keeps only running rows', () => {
    const held = heldSessions([{ client, holds: [chatHold('s_b')], procs: [proc('p2', 's_a'), proc('p1', 's_a'), proc('p3', 's_b')] }])
    expect(held.map((h) => [h.sessionId, h.procs.map((p) => p.procId), !!h.hold])).toEqual([
      ['s_b', ['p3'], true],
      ['s_a', ['p1', 'p2'], false]
    ])
    expect([...keptIds(held, (id) => (id === 's_a' ? row(id) : row(id, 'exited')))]).toEqual(['s_a'])
  })

  it('a terminal comes back from its mark with its memory grant; one that ended while away is finished; a gone session’s process is stopped', async () => {
    const { d, log } = deps({ s_a: row('s_a'), s_e: row('s_e'), s_x: row('s_x', 'exited') })
    const held = heldSessions([{ client, holds: [], procs: [proc('p1', 's_a', { pid: 41 }), proc('p2', 's_e', { exited: { code: 2, signal: null, at: 'x' } as never }), proc('p3', 's_gone'), proc('p4', 's_x')] }])
    const r = await reattachSessions(held, d)
    expect(r).toEqual({ reattached: ['s_a'], finished: ['s_e'], interrupted: [], discarded: 2 })
    expect(log).toEqual([
      'attach p1 from 4',
      'reattach s_a missed=MISSED grant=g_1',
      'prime p1 10 0 41',
      'attach p2 from 4',
      'discard p2',
      'finish s_e 2 missed=MISSED',
      'discard p3',
      'discard p4'
    ])
  })

  it('a chat comes back with its stream-json process, or asleep; a terminal-mode chat that ended is finished', async () => {
    const { d, log } = deps({ s_c: row('s_c'), s_s: row('s_s'), s_t: row('s_t') })
    const held = heldSessions([
      {
        client,
        holds: [chatHold('s_c'), chatHold('s_s'), chatHold('s_t', 'terminal')],
        procs: [proc('p1', 's_c', { kind: 'pipe', meta: { role: 'chat' } }), proc('p2', 's_t', { exited: { code: 0, signal: null } as never })]
      }
    ])
    const r = await reattachSessions(held, d)
    expect(r.reattached.sort()).toEqual(['s_c', 's_s'])
    expect(r.finished).toEqual(['s_t'])
    expect(log).toContain('chat s_c chat chat')
    expect(log).toContain('chat s_s chat asleep')
    expect(log).toContain('unhold s_t')
  })

  it('QA: a process that exited after the list (the attach snapshot says so) ends its session; never reattached as running', async () => {
    const at = '2026-12-06T00:00:00Z'
    const { d, log } = deps({ s_a: row('s_a'), s_c: row('s_c'), s_t: row('s_t') }, { p1: { code: 7, signal: null, at }, p2: { code: 0, signal: null, at }, p3: { code: 1, signal: null, at } })
    const held = heldSessions([
      {
        client,
        holds: [chatHold('s_c'), chatHold('s_t', 'terminal')],
        procs: [proc('p1', 's_a', { pid: 41 }), proc('p2', 's_c', { kind: 'pipe', meta: { role: 'chat' } }), proc('p3', 's_t', { meta: { role: 'term' } })]
      }
    ])
    const r = await reattachSessions(held, d)
    // a terminal and a terminal-mode chat end (exit code, last output); a chat's CLI that ended leaves the chat asleep
    expect(r.finished.sort()).toEqual(['s_a', 's_t'])
    expect(r.reattached).toEqual(['s_c'])
    expect(log).toContain('finish s_a 7 missed=MISSED')
    expect(log).toContain('finish s_t 1 missed=MISSED')
    expect(log).toContain('chat s_c chat asleep')
    expect(log).toContain('unhold s_t')
    // released in the daemon, never primed as running
    for (const p of ['p1', 'p2', 'p3']) expect(log).toContain(`discard ${p}`)
    expect(log.filter((l) => l.startsWith('prime'))).toEqual([])
  })

  it('a session it cannot take back is interrupted (the wake queue resumes it)', async () => {
    const { d, log } = deps({ s_a: row('s_a') })
    d.attach = async () => {
      throw new Error('gone')
    }
    const r = await reattachSessions(heldSessions([{ client, holds: [], procs: [proc('p1', 's_a')] }]), d)
    expect(r.interrupted).toEqual(['s_a'])
    expect(log).toEqual(['discard p1', 'interrupted s_a Error: gone'])
  })
})
