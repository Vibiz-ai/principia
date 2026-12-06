/**
 * QA (feat/session-daemon, after 628a082): a pending session that the daemon no longer holds when it finally answers
 * is marked interrupted (and resumed as a copy) but its old token never dies.
 *
 * followPending (host/wire.ts) ends with `pendingEnded(settlePending(pending, ids, r.reattached))`. The inner
 * settlePending already deletes every id from `pending` and returns the ones not taken back; pendingEnded then calls
 * settlePending(pending, gone, []) a second time, whose `pending.delete(id)` is false for all of them (already deleted),
 * so it returns [] and the onPendingEnded callbacks (commands/wire.ts: tokens.revokeOwner) never run on the answer path.
 * Only the "daemon gone" path (onLost) revokes. A session that ends there through `finishAway` still loses its token
 * via the reaper; one that is only marked interrupted (no longer held, or the take-back threw) keeps a live token for a
 * session that is over (the docstring and 628a082 say it dies "then").
 *
 * Fixed: each answer settles its ids once (wire.ts reportEnded) and what it did not take back is reported ended.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Session } from '../../../shared/types'

const fake = vi.hoisted(() => ({ take: null as null | ((h: unknown, ids: string[]) => Promise<void>) }))

vi.mock('../daemonHost', () => ({
  DaemonHost: class {
    onLost(): void {}
    async start(): Promise<never> {
      throw new Error('did not answer')
    }
    abandonStart(): unknown[] {
      return []
    }
    pendingSessions(): Set<string> {
      return new Set(['s_gone'])
    }
    watchPending(take: (h: unknown, ids: string[]) => Promise<void>): void {
      fake.take = take
    }
  }
}))

import { startSessionDaemon } from '../wire'
import { InAppHost } from '../processHost'
import type { PtyLike } from '../../sessions'

describe('QA: a pending session the daemon no longer holds when it answers', () => {
  it('is reported ended (its token dies), not only marked interrupted', async () => {
    const inApp = new InAppHost(() => ({ pid: 1, onData: () => null, onExit: () => null, write: () => undefined, resize: () => undefined, kill: () => undefined }) as PtyLike)
    const sd = await startSessionDaemon({
      userData: '/nonexistent-qa',
      mainDir: '/nonexistent-qa',
      version: '1.0.0',
      execPath: process.execPath,
      peerCred: null,
      settings: () => ({ sessionHost: 'daemon', keepAgentsRunning: true }),
      inApp,
      rowOf: () => ({ status: 'running' }),
      log: { info: () => undefined, warn: () => undefined },
      capMs: 200
    })
    expect([...sd.pending]).toEqual(['s_gone'])
    const ended: string[][] = []
    sd.onPendingEnded((ids) => ended.push(ids))
    const interrupted: string[] = []
    const row = { id: 's_gone', status: 'running' } as Session
    sd.followPending({ getSession: () => row, sessions: { reattach: (s) => s, finishAway: (s) => s }, chats: null, reopenChannel: () => null, grantOf: () => null, interrupted: (s) => void interrupted.push(s.id) })
    // the daemon answers, holding nothing for s_gone (its exit was kept past retention)
    await fake.take!({ client: {}, holds: [], procs: [] }, ['s_gone'])
    expect(interrupted).toEqual(['s_gone'])
    expect(sd.pending.size).toBe(0)
    expect(ended).toEqual([['s_gone']])
  })
})
