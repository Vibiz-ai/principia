// Copied from packages/app/src/lib (same logic as the phone); keep the two in step.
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
