/**
 * FORUM.md §9: the forum:* channels. The viewer is always the company's owner (one human on this Mac, §0.9); every
 * rule is checked again by ForumStore / ForumService (policy.ts), and every id is resolved to its own company, never
 * one the renderer names.
 */
import { HiveError } from '../../shared/errors'
import { takesAnswer } from '../../shared/forum'
import type { Hive } from '../hive'
import { handle } from '../ipc'
import type { ForumService } from '../forum/service'
import { currentCall } from '../commands/context'
import { forumActor, type ForumActor } from '../forum/actor'

export function registerForumHandlers(h: Hive): void {
  const svc = (): ForumService => {
    const s = h.forum
    if (!s) throw new HiveError('not_implemented', 'The Forum is not available in this Principia')
    s.assertEnabled()
    return s
  }
  /** the owner of the company a row belongs to (founder-only channels: decide, answer, invites) */
  const meOf = (companyId: string) => svc().me(companyId).id
  /**
   * CLI-FIRST.md §14: who this call acts as. The window is the owner; an agent through the command layer is its own
   * seat, never the founder (forum/actor.ts).
   */
  const sqlOne = (sql: string, id: string): string | null => {
    try {
      return ((h.db.prepare(sql).get(id) as { a: string | null } | undefined)?.a ?? null)
    } catch {
      return null
    }
  }
  const actorOf = (companyId: string, mode: 'read' | 'write'): ForumActor =>
    forumActor(currentCall()?.caller ?? null, companyId, mode, {
      owner: (co) => svc().me(co),
      memberForAgent: (id) => svc().store.memberForAgent(id),
      agentOfSession: (id) => sqlOne('SELECT company_agent_id AS a FROM sessions WHERE id = ?', id),
      agentOfRun: (id) => sqlOne('SELECT agent_id AS a FROM runs WHERE id = ?', id)
    })
  const writer = (companyId: string) => actorOf(companyId, 'write').memberId
  const channelCompany = (channelId: string) => svc().store.channel(channelId).companyId
  const messageCompany = (messageId: string) => svc().store.message(messageId).companyId

  handle('forum:state', ({ companyId }) => {
    const s = svc()
    // CHAT-UI.md §7.1: older conversations get a real title once (background, one call at a time)
    s.pilot?.backfill(companyId)
    return s.state(companyId)
  })
  handle('forum:messages', ({ companyId, channelId, beforeSeq, limit }) => {
    const s = svc()
    const me = actorOf(companyId, 'read').memberId
    if (channelCompany(channelId) !== companyId) throw new HiveError('not_found', 'Channel not found')
    s.store.assertCanRead(me, channelId)
    const n = limit ?? 60
    const page = s.store.messages(channelId, { beforeSeq, limit: n + 1 })
    const hasMore = page.length > n
    return { messages: hasMore ? page.slice(1) : page, hasMore }
  })
  handle('forum:thread', ({ messageId }) => {
    const s = svc()
    const companyId = messageCompany(messageId)
    const actor = actorOf(companyId, 'read')
    const me = actor.memberId
    const t = s.store.thread(messageId)
    s.store.assertCanRead(me, t.root.channelId)
    // a reader without a seat reads as the business: the founder's unread stays the founder's
    if (actor.founder || me !== meOf(companyId)) s.store.markThreadRead(me, t.root.seq)
    return t
  })
  handle('forum:post', ({ companyId, channelId, text, threadId, ask, proposal }) => {
    const s = svc()
    if (channelCompany(channelId) !== companyId) throw new HiveError('not_found', 'Channel not found')
    const actor = actorOf(companyId, 'write')
    const me = actor.memberId
    for (const id of ask?.to ?? []) if (s.store.member(id)?.companyId !== companyId) throw new HiveError('not_found', 'Member not found')
    const msg = s.store.post(me, {
      channelId, text, threadId: threadId ?? null,
      ...(ask ? { kind: 'ask' as const, ask: { status: 'open' as const, to: ask.to.filter((id) => id !== me), ...(ask.options ? { options: ask.options } : {}) } } : {}),
      ...(proposal ? { kind: 'proposal' as const, proposal: { ...proposal, status: 'open' as const } } : {})
    })
    // a reply in an open ask's thread answers it (§6): the asking agent gets the answer, no extra reply run
    let answered = false
    if (msg.threadId) {
      const root = s.store.message(msg.threadId)
      if (root.kind === 'ask' && takesAnswer(root.ask)) {
        try {
          s.answer(root.id, me, text, msg.id)
          answered = true
        } catch {
          /* not the asked person: it stays a reply */
        }
      }
    }
    // CHAT-UI.md §8: the person's next message in a conversation answers a task's one open question there when it
    // plausibly does (an option said back, or the cheap classifier says so); else, like everything else a person
    // writes, it wakes the agents it is for (§6.4). The classifier never holds up the post.
    // an agent's post is not a person's: it never answers a task's question for the founder nor wakes as one
    if (!actor.founder) return msg
    if (!answered && !proposal && !ask) void s.routeHumanPost(msg, me)
    else if (!answered && !proposal) s.humanPosted(msg)
    return msg
  })
  handle('forum:edit', ({ messageId, text }) => svc().store.edit(writer(messageCompany(messageId)), messageId, text))
  handle('forum:react', ({ messageId, emoji }) => svc().store.react(writer(messageCompany(messageId)), messageId, emoji))
  handle('forum:markRead', ({ channelId, seq }) => {
    svc().store.markRead(writer(channelCompany(channelId)), channelId, seq)
  })
  handle('forum:createChannel', ({ companyId, name, kind, purpose, memberIds }) => svc().store.createChannel(writer(companyId), { name, kind, purpose, memberIds }))
  handle('forum:startConversation', (req) => {
    const s = svc()
    if (!s.pilot) throw new HiveError('not_implemented', 'Conversations are not available in this Principia')
    s.store.sync(req.companyId)
    for (const agentId of req.agentIds ?? []) if (s.store.memberForAgent(agentId)?.companyId !== req.companyId) throw new HiveError('not_found', 'Agent not found')
    return s.pilot.start(req).channel
  })
  handle('forum:updateChannel', ({ channelId, ...patch }) => svc().store.updateChannel(writer(channelCompany(channelId)), channelId, patch))
  handle('forum:membership', (q) => {
    const s = svc()
    if (q.op === 'remove') {
      const m = s.store.mustMember(q.memberId)
      s.store.removeMember(writer(m.companyId), q.memberId)
      return
    }
    const me = writer(channelCompany(q.channelId))
    if (q.op === 'add') s.store.addMembers(me, q.channelId, q.memberIds)
    else if (q.op === 'join') s.store.join(me, q.channelId)
    else s.store.leave(me, q.channelId)
  })
  handle('forum:openDm', ({ companyId, memberIds }) => svc().store.openDm(writer(companyId), memberIds))
  handle('forum:search', ({ companyId, query, limit }) => svc().store.search(companyId, actorOf(companyId, 'read').memberId, query, limit))
  handle('forum:decide', (req) => svc().decide(req, meOf(messageCompany(req.messageId))))
  handle('forum:answer', ({ messageId, answer }) => svc().answer(messageId, meOf(messageCompany(messageId)), answer))
  handle('forum:invite', ({ companyId, ...input }) => svc().store.createInvite(meOf(companyId), input))
  handle('forum:invites', ({ companyId }) => svc().store.invites(companyId, meOf(companyId)))
  handle('forum:revokeInvite', ({ inviteId }) => {
    const s = svc()
    const row = s.store.db.prepare('SELECT company_id FROM forum_invites WHERE id=?').get(inviteId) as { company_id: string } | undefined
    if (!row) throw new HiveError('not_found', 'Invite not found')
    return s.store.revokeInvite(meOf(row.company_id), inviteId)
  })
  handle('forum:acceptInvite', (req) => svc().store.acceptInvite(req))
  handle('forum:collab', ({ companyId }) => svc().collabState(companyId))
  handle('forum:runConversation', ({ runId }) => {
    const s = h.forum
    if (!s || !s.enabled()) return null
    const run = h.db.prepare('SELECT company_id FROM runs WHERE id=?').get(runId) as { company_id: string | null } | undefined
    if (!run?.company_id) return null
    return s.runConversation(runId)
  })
  handle('forum:toTask', ({ messageId, agentId }) => svc().toTask(messageId, writer(messageCompany(messageId)), agentId ?? null))
}
