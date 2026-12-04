/**
 * CLI-FIRST.md §14 + FORUM.md agent identity: who a forum:* call acts as. The window (and the founder's CLI and phone)
 * act as the business's owner. Anyone else reaching the Forum through the command layer acts as its own agent seat
 * (the company agent of its session or run); an agent never posts, edits, reacts or changes a channel as the founder.
 * Without a seat it may read (as the business, never marking the founder's unread) but not write.
 */
import { HiveError } from '../../shared/errors'
import type { Caller } from '../../shared/commands/types'
import type { ForumMember } from '../../shared/forum'

export interface ForumActorDeps {
  /** the business's owner seat (the founder) */
  owner(companyId: string): ForumMember
  memberForAgent(agentId: string): ForumMember | null
  /** company_agents id of a session / run, if it runs as one */
  agentOfSession(sessionId: string): string | null
  agentOfRun(runId: string): string | null
}

export interface ForumActor {
  memberId: string
  /** the founder's own seat (the window, the founder's CLI or phone) */
  founder: boolean
}

export function forumActor(caller: Caller | null, companyId: string, mode: 'read' | 'write', d: ForumActorDeps): ForumActor {
  if (!caller || caller.kind === 'founder') return { memberId: d.owner(companyId).id, founder: true }
  const seat = seatOf(caller, companyId, d)
  if (seat) return { memberId: seat.id, founder: false }
  if (mode === 'read') return { memberId: d.owner(companyId).id, founder: false }
  throw new HiveError('forbidden', 'This agent has no seat in the Forum, so it cannot write there; the Forum never takes the founder\'s name')
}

function seatOf(c: Caller, companyId: string, d: ForumActorDeps): ForumMember | null {
  if (c.kind === 'founder' || c.kind === 'general') return null
  const ids: (string | null | undefined)[] = [
    c.kind === 'agent' ? c.agentId : null,
    c.sessionId ? d.agentOfSession(c.sessionId) : null,
    c.runId ? d.agentOfRun(c.runId) : null
  ]
  for (const id of ids) {
    if (!id) continue
    const m = d.memberForAgent(id)
    if (m && m.companyId === companyId && m.status === 'active' && m.kind === 'agent') return m
  }
  return null
}
