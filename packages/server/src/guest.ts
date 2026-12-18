/**
 * What a guest (a Watch / Work-here share link) may see of its one agent: its name, state and conversation. Not its
 * project, worktree, parent, model, CLI session, process, origin, limits or spend. Transcript text and terminal
 * bytes are shown with project secrets masked (Redactor.mask), as for every viewer who is not the owner.
 */
import { AgentLimits, type Agent, type EventBody } from '@principia/protocol'

/** the server's default limits, not this agent's: a guest does not see those */
const DEFAULT_LIMITS = AgentLimits.parse({})

export function guestAgentView(a: Agent): Agent {
  return {
    ...a,
    worktreeId: null,
    parentId: null,
    model: null,
    sessionId: null,
    procId: null,
    origin: { kind: 'owner', deviceId: null },
    limits: DEFAULT_LIMITS,
    costUsdToday: 0,
  }
}

/** An event as a guest connection receives it (only events about its agent reach it at all). */
export function guestEventBody(b: EventBody): EventBody {
  if (b.type === 'agent.created' || b.type === 'agent.updated') return { ...b, agent: guestAgentView(b.agent) }
  if (b.type === 'terminal.writer') return { ...b, writer: null, deviceId: null }
  return b
}
