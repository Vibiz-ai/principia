/**
 * The replies being written, next to the transcript: each one shows until its finished text is a transcript item, so
 * the text never blinks out or shows twice, whichever of the two arrives first.
 */
import type { LiveMessage, TranscriptItem } from '@principia/protocol'

/** Claude's own notice a minute after a turn ended: it waits for the next message, it does not ask anything. */
export function isIdleNotice(detail: string | null | undefined): boolean {
  return /^Claude (Code )?is waiting for your input\.?$/i.test(detail?.trim() ?? '')
}

/** What a chat's row says next to its state: nothing for the idle notice, the state already says it. */
export const stateNote = (a: { stateDetail: string | null; report: string | null }): string => (isIdleNotice(a.stateDetail) ? null : a.stateDetail) ?? a.report ?? ''

const KEEP = 6
/** transcript items are cut at 8,000 characters: compare less than that */
const COMPARE = 4000
const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, COMPARE)

export function mergeLive(list: LiveMessage[], m: LiveMessage): LiveMessage[] {
  const i = list.findIndex((x) => x.messageId === m.messageId)
  if (i < 0) return [...list, m].slice(-KEEP)
  const next = [...list]
  next[i] = m
  return next
}

/** What to draw after the transcript: replies it does not have yet, gone once a later message was sent to the agent. */
export function visibleLive(list: LiveMessage[], items: TranscriptItem[]): LiveMessage[] {
  return list.filter((l) => {
    const text = norm(l.text)
    if (!text) return false
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!
      if (it.seq <= l.afterSeq) break
      if (it.role === 'user') return false
      if (it.role !== 'assistant') continue
      const said = norm(it.text)
      // the same reply, whole, can arrive before the last piece of the live one
      if (said.startsWith(text)) return false
    }
    return true
  })
}
