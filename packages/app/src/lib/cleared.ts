/**
 * Chats marked done leave the list at once, before the server answers. A mark is kept until the server's own list
 * agrees, so the row never blinks back in between.
 */
import { chatStatus } from '@principia/link/status'
import type { Agent, InboxItem } from '@principia/protocol'

export const canClear = (a: Parameters<typeof chatStatus>[0]): boolean => chatStatus(a) !== 'working' && a.state !== 'needs_permission'

export function hideMarked<A extends { id: string; clearedAt: string | null }, I extends Pick<InboxItem, 'id' | 'agentId'>>(marks: ReadonlySet<string>, agents: A[], inbox: I[], searching: boolean) {
  return {
    // a search finds everything, done or not
    agents: searching ? agents : agents.filter((a) => !a.clearedAt && !marks.has(a.id)),
    inbox: inbox.filter((i) => !marks.has(i.id) && !(i.agentId && marks.has(i.agentId))),
  }
}

/** The marks the server's list does not show yet. */
export function stillMarked(marks: ReadonlySet<string>, agents: Array<{ id: string; clearedAt: string | null }>, inbox: Array<{ id: string }>): Set<string> {
  const shown = new Set([...agents.filter((a) => !a.clearedAt).map((a) => a.id), ...inbox.map((i) => i.id)])
  return new Set([...marks].filter((id) => shown.has(id)))
}
