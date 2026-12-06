/**
 * QA (feat/session-daemon, after 25a27e0): a session kept by a daemon that did not answer at start (slow, or it refused
 * the app) loses its per-session token, so `principia` inside that session fails with token_expired after the daemon
 * answers and the session is taken back.
 *
 * registerCommandLayer revokes every owned token except `h.sessions.heldIds()` (commands/wire.ts). A pending session is
 * in `h.sessionDaemon.keep` / `.pending` (host/wire.ts) but not held yet: it is taken back later by followPending. Its
 * token is revoked at boot, and the revocation is permanent: the session runs on in the daemon with a dead
 * PRINCIPIA_TOKEN for the rest of its life.
 *
 * Reproduced live on an isolated dev instance (q4/r6): shell + chat in the daemon, quit, daemon SIGSTOPped for 14 s
 * across the next start. Log: "session daemon did not answer: its sessions wait for it {sessions:2}", then "answers now"
 * and "reattach … reattached:2". cmd_tokens: both session tokens revoked_at 00:58:09.459Z (that boot). In the reattached
 * shell `principia agent-context` printed "This Principia token has ended (its session ended or it was revoked)
 * (token_expired)". The same command after a normal quit/relaunch (q4/r1) printed the session's caller.
 * Expected (spec): a session's token keeps working after reattach and still dies when the session ends.
 *
 * Fixed: the boot sweep keeps the tokens of `h.sessionDaemon.pending` too, and a pending session that ends without
 * being taken back (its daemon gone, or no longer holding it) loses its token then (onPendingEnded).
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getAppPath: () => '/nonexistent', getVersion: () => '0.0.0', getPath: () => '/nonexistent', on: () => undefined, isPackaged: false },
  dialog: {},
  shell: {},
  BrowserWindow: { getAllWindows: () => [] }
}))

import { nativeOk, makeFixture } from './fixture'
import { registerCommandLayer } from '../wire'
import type { Hive } from '../../hive'

const d = nativeOk ? describe : describe.skip

d('QA: the token of a session kept by a daemon that did not answer at start', () => {
  it('still works after the boot (the session is taken back later)', async () => {
    const f = makeFixture()
    const pending = f.tokens.mintForOwner('s_agenta')
    const gone = f.tokens.mintForOwner('s_agentb')
    const h = {
      db: f.db,
      vault: { redact: (s: string) => s },
      sessions: { heldIds: () => [] as string[] },
      // host/wire.ts: s_agenta's daemon lives but did not answer yet (pending, in keep)
      sessionDaemon: { keep: new Set(['s_agenta']), pending: new Set(['s_agenta']) },
      reaper: null,
      safe<T>(fn: () => T, fb: T): T {
        try {
          return fn()
        } catch {
          return fb
        }
      }
    } as unknown as Hive
    // only the boot's token sweep matters here; the rest of the wiring needs a real Hive
    await registerCommandLayer(h).catch(() => undefined)
    // verified on the fixture's clock (the tokens were minted on it)
    const t = f.tokens
    // a session that is not kept anywhere ended with the old app: its token dies
    expect(() => t.verify(gone.token)).toThrow(/ended/)
    // the pending one runs on in the daemon and is taken back when it answers: its token must keep working
    expect(t.verify(pending.token).id).toBe(pending.id)
  })

  it('dies once the pending session ends without being taken back; a kept session that was never pending is untouched', async () => {
    const f = makeFixture()
    const held = f.tokens.mintForOwner('s_agenta')
    const lost = f.tokens.mintForOwner('s_agentb')
    const back = f.tokens.mintForOwner('s_general')
    const ended: ((ids: string[]) => void)[] = []
    const pending = new Set(['s_agentb', 's_general'])
    const h = {
      db: f.db,
      vault: { redact: (s: string) => s },
      sessions: { heldIds: () => ['s_agenta'] },
      sessionDaemon: { keep: new Set(['s_agenta', 's_agentb', 's_general']), pending, onPendingEnded: (fn: (ids: string[]) => void) => ended.push(fn) },
      reaper: null,
      safe<T>(fn: () => T, fb: T): T {
        try {
          return fn()
        } catch {
          return fb
        }
      }
    } as unknown as Hive
    await registerCommandLayer(h).catch(() => undefined)
    const t = f.tokens
    expect(ended).toHaveLength(1)
    for (const x of [held, lost, back]) expect(t.verify(x.token).id).toBe(x.id)
    // s_general was taken back (it left pending without an end); s_agentb's daemon is gone
    pending.clear()
    ended[0]!(['s_agentb'])
    expect(() => t.verify(lost.token)).toThrow(/ended/)
    expect(t.verify(back.token).id).toBe(back.id)
    expect(t.verify(held.token).id).toBe(held.id)
  })
})
