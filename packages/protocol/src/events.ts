/**
 * Events principiad publishes on WS /v1/stream (and over the relay tunnel). Every event has a server-wide monotonic
 * `seq`; a client that reconnects subscribes with `since: <last seq>` and gets what it missed (the server keeps the
 * last 10,000 events or 24 hours, whichever is less; older: `resync` tells the client to refetch lists).
 * Events carry ids and small state, never secrets, never transcript text (clients call agent.read for that).
 */
import { z } from 'zod'
import { AccountInfo, Agent, Approval, Device, InboxItem, Later, LoginSession, PeerMessage, QueueState, Routine, Run, Share } from './entities.ts'
import { Connector } from './connectors.ts'
import { AgentId, DeviceId, Timestamp } from './ids.ts'

export const EventBody = z.discriminatedUnion('type', [
  z.object({ type: z.literal('agent.created'), agent: Agent }),
  /** any field of an agent changed (state, report, limits); carries the whole agent */
  z.object({ type: z.literal('agent.updated'), agent: Agent }),
  /** new transcript items exist up to lastSeq (fetch with agent.read) */
  z.object({ type: z.literal('agent.transcript'), agentId: AgentId, lastSeq: z.number().int().min(0) }),
  z.object({ type: z.literal('run.updated'), run: Run }),
  /** a message for later was created, sent, failed or canceled (owner only) */
  z.object({ type: z.literal('later.updated'), later: Later }),
  z.object({ type: z.literal('routine.updated'), routine: Routine }),
  z.object({ type: z.literal('routine.deleted'), routineId: z.string() }),
  z.object({ type: z.literal('approval.created'), approval: Approval }),
  z.object({ type: z.literal('approval.updated'), approval: Approval }),
  z.object({ type: z.literal('inbox.created'), item: InboxItem }),
  z.object({ type: z.literal('inbox.updated'), item: InboxItem }),
  z.object({ type: z.literal('queue.updated'), queue: QueueState }),
  z.object({ type: z.literal('device.updated'), device: Device }),
  z.object({ type: z.literal('peer.updated'), message: PeerMessage }),
  z.object({ type: z.literal('share.updated'), share: Share }),
  /** who writes to an agent's terminal now (one writer per terminal; others view) */
  /** a login on the server moved (link shown, done, failed) */
  z.object({ type: z.literal('account.login'), login: LoginSession }),
  z.object({ type: z.literal('account.updated'), account: AccountInfo }),
  /** an app was connected, signed out of, removed (connector null) or its sign-in moved */
  z.object({ type: z.literal('connector.updated'), slug: z.string(), connector: Connector.nullable() }),
  z.object({ type: z.literal('terminal.writer'), agentId: AgentId, writer: z.string().nullable(), deviceId: DeviceId.nullable() }),
])
export type EventBody = z.infer<typeof EventBody>
export type EventType = EventBody['type']

export const PrincipiaEvent = z.object({
  seq: z.number().int().min(1),
  at: Timestamp,
  body: EventBody,
})
export type PrincipiaEvent = z.infer<typeof PrincipiaEvent>

/** Event-type topics a client may subscribe to; '*' = all. Prefix match on the type ('agent' = agent.*). */
export const EventTopic = z.string().regex(/^(\*|[a-z]+(\.[a-z]+)?)$/)

export function topicMatches(topic: string, type: string): boolean {
  return topic === '*' || topic === type || type.startsWith(`${topic}.`)
}
