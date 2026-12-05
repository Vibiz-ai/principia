/** CLI-FIRST.md §13.3 acceptance 3: interrupted sessions come back 2 at a time, 5 s apart, open ones first; pause stops it. */
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DB } from '../../db'
import { Store } from '../../db/store'
import { dropPendingWake, markInterruptedAtQuit, pendingWake, supersedeWake, WakeQueue, wakeBlocked, wakeOrder, type WakeCandidate } from '../wake'

let nativeOk = true
try {
  new Database(':memory:').close()
} catch {
  nativeOk = false
}
const d = nativeOk ? describe : describe.skip

const GENERAL = 'co_personal'
let db: DB
let store: Store
beforeEach(() => {
  db = openDatabase(':memory:')
  store = new Store(db)
})
afterEach(() => db.close())

function session(id: string, o: { status?: 'running' | 'exited'; companyId?: string | null; startedAt?: string } = {}): void {
  store.insertSession({ id, title: `T ${id}`, profileId: 'p_1', adapter: 'claude', repoId: null, cwd: '/tmp', status: o.status ?? 'running', pid: null, cols: 80, rows: 24, exitCode: null, startedAt: o.startedAt ?? '2026-12-01T00:00:00.000Z', endedAt: null, artifactsDir: '/tmp/a/', fromRunId: null, agentSessionId: null, ...(o.companyId ? { companyId: o.companyId } : {}), logPath: '/tmp/l.log' })
}

/** A fake clock: timers fire when the test advances time. */
function clock(start: number) {
  let t = start
  const timers: { at: number; fn: () => void }[] = []
  return {
    now: () => t,
    setTimer: (fn: () => void, ms: number) => {
      const x = { at: t + ms, fn }
      timers.push(x)
      return x
    },
    clearTimer: (x: unknown) => {
      const i = timers.indexOf(x as never)
      if (i >= 0) timers.splice(i, 1)
    },
    async advance(ms: number) {
      const end = t + ms
      for (;;) {
        timers.sort((a, b) => a.at - b.at)
        const next = timers[0]
        if (!next || next.at > end) break
        timers.shift()
        t = next.at
        next.fn()
        for (let i = 0; i < 5; i++) await Promise.resolve()
      }
      t = end
    }
  }
}

d('sessions come back after a restart or a crash', () => {
  it('a crash marks running rows interrupted; a quit marks the live ones with whether they were open', () => {
    session('s_a')
    session('s_b')
    session('s_old', { status: 'exited' })
    expect(store.recoverSessions().sort()).toEqual(['s_a', 's_b'])
    const since = '2000-01-01'
    expect(pendingWake(db, since).map((c) => [c.id, c.reason]).sort()).toEqual([['s_a', 'crash'], ['s_b', 'crash']])
    session('s_c', { status: 'exited' })
    markInterruptedAtQuit(db, [{ id: 's_c', open: true }])
    expect(pendingWake(db, since).find((c) => c.id === 's_c')).toMatchObject({ reason: 'quit', open: true })
    expect(dropPendingWake(db, 'restored')).toBe(3)
    expect(pendingWake(db, since)).toEqual([])
  })

  it('CLI-FIRST.md §13.3: sessions the session daemon still holds are not interrupted at boot', () => {
    session('s_kept')
    session('s_lost')
    expect(store.recoverSessions(new Set(['s_kept']))).toEqual(['s_lost'])
    expect(store.getSession('s_kept')!.status).toBe('running')
    expect(pendingWake(db, '2000-01-01').map((c) => c.id)).toEqual(['s_lost'])
    store.setSessionHost('s_kept', 'daemon')
    expect(store.sessionHost('s_kept')).toBe('daemon')
    expect(store.sessionHost('s_lost')).toBeNull()
  })

  it('CLI-FIRST.md §13.3: the daemon going away while the app runs queues its sessions, still 2 at a time, 5 s apart', async () => {
    const now = Date.parse('2026-12-04T10:00:00Z')
    const ck = clock(now)
    const restarted: { id: string; at: number }[] = []
    const q = new WakeQueue({ db, generalId: GENERAL, restart: (id) => (restarted.push({ id, at: ck.now() }), `${id}_new`), remove: () => undefined, companyPaused: () => false, now: ck.now, setTimer: ck.setTimer, clearTimer: ck.clearTimer })
    q.more() // before start: nothing
    q.start()
    await ck.advance(0)
    expect(restarted).toEqual([])
    for (const id of ['s_1', 's_2', 's_3']) session(id, { companyId: 'co_x' })
    store.markSessionsInterrupted(['s_1', 's_2', 's_3'], new Date(now))
    q.more()
    await ck.advance(0)
    expect(restarted).toHaveLength(2)
    await ck.advance(5000)
    expect(restarted).toHaveLength(3)
    expect(restarted[2]!.at - restarted[0]!.at).toBeGreaterThanOrEqual(5000)
    q.more() // nothing new: nothing twice
    await ck.advance(10_000)
    expect(restarted).toHaveLength(3)
    // a quit: nothing more comes back in this run, even if the daemon goes away during it
    q.stop()
    session('s_4', { companyId: 'co_x' })
    store.markSessionsInterrupted(['s_4'], new Date(now))
    q.more()
    await ck.advance(10_000)
    expect(restarted).toHaveLength(3)
  })

  it('orders open panes, then General, then the newest', () => {
    const c = (id: string, o: Partial<WakeCandidate>): WakeCandidate => ({ id, title: id, companyId: 'co_x', adapter: 'claude', startedAt: '2026-12-01', interruptedAt: '2026-12-01T01:00:00Z', reason: 'crash', open: false, ...o })
    const order = wakeOrder([c('old', { interruptedAt: '2026-12-01T00:00:00Z' }), c('new', {}), c('gen', { companyId: GENERAL }), c('open', { open: true })], GENERAL)
    expect(order.map((x) => x.id)).toEqual(['open', 'gen', 'new', 'old'])
  })

  it('brings them back 2 at a time, 5 s apart, skips paused businesses, and pause stops it', async () => {
    const now = Date.parse('2026-12-04T10:00:00Z')
    for (const id of ['s_1', 's_2', 's_3', 's_4', 's_5', 's_6']) session(id, { companyId: id === 's_4' ? 'co_paused' : 'co_x' })
    store.recoverSessions()
    db.prepare("UPDATE sessions SET interrupted_at = ?").run(new Date(now - 60_000).toISOString())
    const ck = clock(now)
    const restarted: { id: string; at: number }[] = []
    const removed: string[] = []
    const q = new WakeQueue({
      db,
      generalId: GENERAL,
      restart: (id) => {
        restarted.push({ id, at: ck.now() })
        return `${id}_new`
      },
      remove: (id) => removed.push(id),
      companyPaused: (c) => c === 'co_paused',
      now: ck.now,
      setTimer: ck.setTimer,
      clearTimer: ck.clearTimer
    })
    q.start()
    await ck.advance(0)
    expect(restarted).toHaveLength(2)
    await ck.advance(4999)
    expect(restarted).toHaveLength(2)
    await ck.advance(1)
    // s_4's business is paused: skipped, and its batch takes the next one
    expect(restarted).toHaveLength(4)
    expect(restarted.map((r) => r.id)).not.toContain('s_4')
    // pause: nothing more, and it holds across a new queue (a restart)
    q.pause()
    await ck.advance(20_000)
    expect(restarted).toHaveLength(4)
    const q2 = new WakeQueue({ db, generalId: GENERAL, restart: () => 'x', companyPaused: () => false, now: ck.now, setTimer: ck.setTimer, clearTimer: ck.clearTimer })
    expect(q2.paused()).toBe(true)
    q.resume()
    await ck.advance(0)
    expect(restarted).toHaveLength(5)
    // batches are >= 5 s apart
    const times = [...new Set(restarted.map((r) => r.at))]
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(5000)
    expect(removed).toEqual(restarted.map((r) => r.id))
    const st = q.status()
    expect(st.pending).toEqual([])
    expect(st.done.find((e) => e.id === 's_4')).toMatchObject({ state: 'skipped' })
    expect(st.done.filter((e) => e.state === 'resumed')).toHaveLength(5)
  })

  it('a session whose restart fails is marked failed and the rest go on', async () => {
    session('s_ok')
    session('s_bad')
    store.recoverSessions()
    const q = new WakeQueue({ db, generalId: GENERAL, restart: (id) => {
      if (id === 's_bad') throw new Error('Repository not found')
      return 's_new'
    }, companyPaused: () => false })
    q.start()
    await q.drain()
    const st = q.status()
    expect(st.done.find((e) => e.id === 's_bad')).toMatchObject({ state: 'failed', note: 'Repository not found' })
    expect(st.done.find((e) => e.id === 's_ok')).toMatchObject({ state: 'resumed', resumedAs: 's_new' })
    expect(pendingWake(db, '2000-01-01')).toEqual([])
  })

  it('leaves alone sessions interrupted more than a day ago', () => {
    session('s_a')
    store.recoverSessions()
    db.prepare("UPDATE sessions SET interrupted_at = '2020-01-01T00:00:00Z'").run()
    let n = 0
    const q = new WakeQueue({ db, generalId: GENERAL, restart: () => String(n++), companyPaused: () => false })
    q.start()
    expect(q.status().pending).toEqual([])
  })

  it('never restarts a session again after `chat restart` or a handoff brought it back while it waited', async () => {
    for (const id of ['s_1', 's_2', 's_3', 's_4']) session(id, { status: 'exited' })
    db.prepare("UPDATE sessions SET agent_session_id = 'conv_' || id").run()
    markInterruptedAtQuit(db, ['s_1', 's_2', 's_3', 's_4'].map((id) => ({ id, open: false })))
    const restarted: string[] = []
    const q = new WakeQueue({ db, generalId: GENERAL, restart: (id) => (restarted.push(id), `${id}_new`), companyPaused: () => false, batch: 1, setTimer: () => null, clearTimer: () => undefined })
    q.start()
    await q.step()
    expect(restarted).toHaveLength(1)
    const waiting = q.status().pending.map((p) => p.id)
    // `principia chat restart <id>` (sessions:restart) on one still waiting: the handler supersedes its row
    const byHand = waiting[0]!
    expect(supersedeWake(db, byHand, `${byHand}_hand`)).toBe(1)
    // another one's conversation is already open in a live session (a restart that did not go through the handler)
    const other = waiting[1]!
    session('s_live')
    db.prepare("UPDATE sessions SET agent_session_id = ? WHERE id = 's_live'").run(`conv_${other}`)
    expect(wakeBlocked(db, other)).toMatch(/already open in s_live/)
    await q.drain()
    expect(restarted).not.toContain(byHand)
    expect(restarted).not.toContain(other)
    expect(new Set(restarted).size).toBe(restarted.length)
    expect(q.status().done.filter((e) => e.state === 'skipped').map((e) => e.id).sort()).toEqual([byHand, other].sort())
    // the hand restart's record stays on the row
    expect(db.prepare('SELECT wake_state, resumed_as FROM sessions WHERE id = ?').get(byHand)).toEqual({ wake_state: 'skipped', resumed_as: `${byHand}_hand` })
  })
})
