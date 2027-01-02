/**
 * Messages you sent that the transcript does not show yet: drawn at once (optimistic), then dropped when the same
 * text arrives as one of your messages in the transcript.
 */
import type { TranscriptItem } from '@principia/protocol'

export interface Outgoing {
  localId: string
  text: string
  /** ms when it was sent */
  at: number
  status: 'sending' | 'queued' | 'sent' | 'failed'
  error?: string
  /** the task a new chat was started with */
  first?: true
}

/** an accepted message the transcript never shows (some CLIs) stops waiting after this */
export const SENT_TTL_MS = 3 * 60_000
/** transcript items are cut at 8,000 characters: compare less than that */
const COMPARE = 4000
const norm = (t: string) => t.replace(/\s+/g, ' ').trim()

/**
 * The outgoing messages still to draw: each one matched to a later user item of the transcript is gone. Messages
 * queued during one turn go in together, as one item: each takes its own part of that item's text.
 */
export function pendingOutgoing(out: Outgoing[], items: TranscriptItem[], now: number): Outgoing[] {
  const left = new Map<number, string>()
  const rest = (i: TranscriptItem) => left.get(i.seq) ?? norm(i.text)
  return out.filter((o) => {
    if (o.status === 'failed' || o.status === 'sending') return true
    const want = norm(o.text).slice(0, COMPARE)
    const hit = items.find((i) => i.role === 'user' && Date.parse(i.at) >= o.at - 60_000 && rest(i).includes(want))
    if (hit) {
      left.set(hit.seq, rest(hit).replace(want, () => ''))
      return false
    }
    return o.status === 'queued' || now - o.at < SENT_TTL_MS
  })
}

/**
 * Kept outside the screens: a message is still there when its chat is left and opened again, and a new chat opens
 * with the task it was started with (the agent needs seconds to write it down itself).
 */
const boxes = new Map<string, Outgoing[]>()
const watchers = new Set<() => void>()
const NONE: Outgoing[] = []

export const outbox = {
  get: (agentId: string): Outgoing[] => boxes.get(agentId) ?? NONE,
  set(agentId: string, next: (o: Outgoing[]) => Outgoing[]): void {
    const list = next(outbox.get(agentId))
    if (list.length) boxes.set(agentId, list)
    else boxes.delete(agentId)
    for (const fn of watchers) fn()
  },
  clear(): void {
    boxes.clear()
    for (const fn of watchers) fn()
  },
  watch(fn: () => void): () => void {
    watchers.add(fn)
    return () => void watchers.delete(fn)
  },
}

export const localId = (): string => `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
