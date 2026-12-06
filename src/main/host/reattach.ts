/**
 * CLI-FIRST.md §13.3: at start, the sessions the session daemon kept running while Principia was away are taken back:
 * the same session row, token, memory grant and live dir, the terminal's scrollback (its log plus what it printed
 * since), a chat's items (its transcript plus the turn still running) and its open requests. A session whose process
 * ended while the app was away is ended normally (not "interrupted"); a process whose session is gone (removed,
 * restored from a backup) is stopped. Only the sessions it cannot take back are left to the wake queue.
 * No Electron imports.
 */
import type { Id, Session } from '../../shared/types'
import type { LiveChannel } from '../../shared/engine'
import type { ExitInfo, HoldInfo, ProcInfo } from '../../daemon/protocol'
import type { PtyLike } from '../sessions'
import type { ChatHoldMeta } from '../chat/chatHub'
import { isChatHoldMeta } from '../chat/chatHub'
import type { ChatAttach } from '../chat/chatSession'
import type { DaemonClient } from './daemonClient'
import type { DaemonHoldings } from './daemonHost'
import type { RemoteChild, RemotePty } from './remote'

/** Per session, what a daemon holds for it. */
export interface HeldSession {
  sessionId: Id
  client: DaemonClient
  hold: HoldInfo | null
  procs: ProcInfo[]
}

/** Groups what every daemon holds by session (a session's processes all live in one daemon). */
export function heldSessions(holdings: readonly DaemonHoldings[]): HeldSession[] {
  const out = new Map<Id, HeldSession>()
  for (const h of holdings) {
    const of = (id: Id): HeldSession => {
      let s = out.get(id)
      if (!s) out.set(id, (s = { sessionId: id, client: h.client, hold: null, procs: [] }))
      return s
    }
    for (const hold of h.holds) of(hold.sessionId).hold = hold
    for (const p of h.procs) of(p.sessionId).procs.push(p)
  }
  for (const s of out.values()) s.procs.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0))
  return [...out.values()]
}

/** The ids that are taken back (their rows are 'running'): boot recovery, live and memory sweeps and tokens leave them. */
export function keptIds(held: readonly HeldSession[], rowOf: (id: Id) => Pick<Session, 'status'> | null): Set<Id> {
  return new Set(held.filter((h) => rowOf(h.sessionId)?.status === 'running').map((h) => h.sessionId))
}

export interface ReattachDeps {
  attach(
    client: DaemonClient,
    proc: ProcInfo,
    from?: { out?: number; err?: number; in?: number }
  ): Promise<{ remote: RemotePty | RemoteChild; snap: { info?: { exited: ExitInfo | null }; out: { start: number; data: string }; err: { start: number; data: string }; in: { start: number; data: string } } }>
  discard(client: DaemonClient, proc: ProcInfo): Promise<void>
  unhold(sessionId: Id): void
  getSession(id: Id): Session | null
  sessions: {
    reattach(s: Session, pty: PtyLike, o: { missed?: string; logAt?: number | null; channel?: LiveChannel | null; memoryGrantId?: Id | null }): Session
    finishAway(s: Session, exit: { code: number | null; signal: number | null }, o: { missed?: string; logAt?: number | null; exitedPid?: number | null; exitedAt?: string | null; memoryGrantId?: Id | null }): Session
  }
  chats: { reattach(sessionId: Id, meta: ChatHoldMeta, proc: ChatAttach['proc']): PtyLike } | null
  /** the session's live dir, kept as it is (its hooks write there) */
  reopenChannel(s: Session): LiveChannel | null
  grantOf(sessionId: Id): Id | null
  /** a session that could not be taken back: interrupted (the wake queue brings it back) */
  interrupted(s: Session, why: string): void
  log?: { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void }
}

export interface ReattachResult {
  reattached: Id[]
  finished: Id[]
  interrupted: Id[]
  discarded: number
}

export async function reattachSessions(held: readonly HeldSession[], d: ReattachDeps): Promise<ReattachResult> {
  const res: ReattachResult = { reattached: [], finished: [], interrupted: [], discarded: 0 }
  for (const h of held) {
    const row = d.getSession(h.sessionId)
    if (!row || row.status !== 'running') {
      // its session is gone (removed, a restored backup, ended by hand): nothing takes the process back
      for (const p of h.procs) {
        await d.discard(h.client, p)
        res.discarded++
      }
      if (h.hold) d.unhold(h.sessionId)
      continue
    }
    try {
      const outcome = await takeBack(row, h, d)
      res[outcome].push(row.id)
    } catch (e) {
      d.log?.warn('reattach: could not take a session back', { sessionId: row.id, e: String(e) })
      for (const p of h.procs) if (!p.exited) await d.discard(h.client, p)
      d.interrupted(row, String(e))
      res.interrupted.push(row.id)
    }
  }
  if (res.reattached.length || res.finished.length || res.discarded) d.log?.info('reattach: sessions taken back from the daemon', { reattached: res.reattached.length, finished: res.finished.length, interrupted: res.interrupted.length, discarded: res.discarded })
  return res
}

async function takeBack(row: Session, h: HeldSession, d: ReattachDeps): Promise<'reattached' | 'finished' | 'interrupted'> {
  const live = h.procs.filter((p) => !p.exited)
  const ended = h.procs.filter((p) => p.exited)
  // only the newest live process is the session's (an older one would be a leftover of a mode switch)
  const cur = live[live.length - 1] ?? null
  for (const p of live.slice(0, -1)) await d.discard(h.client, p)
  const releaseEnded = async (): Promise<void> => {
    for (const p of ended) await d.discard(h.client, p)
  }
  const grant = d.grantOf(row.id)
  const meta = h.hold && isChatHoldMeta(h.hold.meta) ? h.hold.meta : null

  if (meta && d.chats) {
    if (!cur) {
      await releaseEnded()
      if (meta.state.mode === 'terminal') {
        // its terminal ended while the app was away: so did the session
        const last = ended[ended.length - 1]
        d.unhold(row.id)
        d.sessions.finishAway(row, { code: last?.exited?.code ?? null, signal: last?.exited?.signal ?? null }, { memoryGrantId: grant, exitedPid: last?.pid ?? null, exitedAt: last?.exited?.at ?? null })
        return 'finished'
      }
      // a chat between processes (asleep, or its CLI stopped while the app was away): the next message starts one
      const chat = d.chats.reattach(row.id, meta, null)
      d.sessions.reattach(row, chat, { channel: d.reopenChannel(row), memoryGrantId: grant })
      return 'reattached'
    }
    const role = cur.meta.role === 'term' ? 'term' : 'chat'
    const { remote, snap } = await d.attach(h.client, cur, role === 'term' ? { out: cur.mark } : {})
    const gone = snap.info?.exited ?? null
    if (gone) {
      // it ended after the list, before this attach (no exit event reached this app): as if it ended while away
      remote.detach()
      await d.discard(h.client, { ...cur, exited: gone })
      await releaseEnded()
      if (role === 'term') {
        d.unhold(row.id)
        d.sessions.finishAway(row, { code: gone.code, signal: gone.signal }, { missed: snap.out.data, logAt: cur.markLog ?? null, memoryGrantId: grant, exitedPid: cur.pid, exitedAt: gone.at })
        return 'finished'
      }
      const chat = d.chats.reattach(row.id, meta, null)
      d.sessions.reattach(row, chat, { channel: d.reopenChannel(row), memoryGrantId: grant })
      return 'reattached'
    }
    await releaseEnded()
    const proc: ChatAttach['proc'] =
      role === 'term' ? { kind: 'term', pty: remote as RemotePty } : { kind: 'chat', child: remote as RemoteChild, out: snap.out.data, input: snap.in.data, truncated: snap.out.start > 0 || snap.in.start > 0 }
    const chat = d.chats.reattach(row.id, { ...meta, state: { ...meta.state, mode: role === 'term' ? 'terminal' : 'chat' } }, proc)
    d.sessions.reattach(row, chat, { ...(role === 'term' ? { missed: snap.out.data, logAt: cur.markLog ?? null } : {}), channel: d.reopenChannel(row), memoryGrantId: grant })
    remote.prime(snap.out.start + snap.out.data.length, snap.err.start + snap.err.data.length, cur.pid)
    return 'reattached'
  }

  if (cur) {
    const { remote, snap } = await d.attach(h.client, cur, { out: cur.mark })
    const gone = snap.info?.exited ?? null
    if (gone) {
      // it ended after the list, before this attach: the session ends normally, its last output to the log
      remote.detach()
      await d.discard(h.client, { ...cur, exited: gone })
      await releaseEnded()
      if (h.hold) d.unhold(row.id)
      d.sessions.finishAway(row, { code: gone.code, signal: gone.signal }, { missed: snap.out.data, logAt: cur.markLog ?? null, exitedPid: cur.pid, exitedAt: gone.at, memoryGrantId: grant })
      return 'finished'
    }
    await releaseEnded()
    d.sessions.reattach(row, remote as RemotePty, { missed: snap.out.data, logAt: cur.markLog ?? null, channel: d.reopenChannel(row), memoryGrantId: grant })
    remote.prime(snap.out.start + snap.out.data.length, snap.err.start + snap.err.data.length, cur.pid)
    return 'reattached'
  }
  const last = ended[ended.length - 1]
  if (last) {
    // it ended while the app was away: its last output goes to the log, it reads as exited (not interrupted)
    const { snap } = await d.attach(h.client, last, { out: last.mark })
    await releaseEnded()
    if (h.hold) d.unhold(row.id)
    d.sessions.finishAway(row, { code: last.exited?.code ?? null, signal: last.exited?.signal ?? null }, { missed: snap.out.data, logAt: last.markLog ?? null, exitedPid: last.pid, exitedAt: last.exited?.at ?? null, memoryGrantId: grant })
    return 'finished'
  }
  // a hold with nothing to take back (not a chat's): the session cannot come back as it was
  if (h.hold) d.unhold(row.id)
  d.interrupted(row, 'the daemon held nothing for it')
  return 'interrupted'
}
