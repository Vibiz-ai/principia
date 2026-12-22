/** The chat list's Pinned section: pinned chats on top (most recently pinned first), not repeated below. */
export function splitPinned<T extends { id: string; pinnedAt: string | null }>(agents: T[]): { pinned: T[]; rest: T[] } {
  const pinned = agents.filter((a) => a.pinnedAt).sort((a, b) => b.pinnedAt!.localeCompare(a.pinnedAt!))
  return { pinned, rest: agents.filter((a) => !a.pinnedAt) }
}
