/**
 * The replies being written, next to the transcript: each one shows until its finished text is a transcript item, so
 * the text never blinks out or shows twice, whichever of the two arrives first.
 */
import type { Agent, LiveMessage, TranscriptItem } from '@principia/protocol'

/** Claude's own notice a minute after a turn ended: it waits for the next message, it does not ask anything. */
export function isIdleNotice(detail: string | null | undefined): boolean {
  return /^Claude (Code )?is waiting for your input\.?$/i.test(detail?.trim() ?? '')
}

/** What a chat's row says next to its state: nothing for the idle notice, the state already says it. */
export const stateNote = (a: { stateDetail: string | null; report: string | null }): string => (isIdleNotice(a.stateDetail) ? null : a.stateDetail) ?? a.report ?? ''

/** Why a chat stopped before it was done, in words, and what to do; null when there is nothing to explain. */
export function whyStopped(a: Pick<Agent, 'state' | 'stateReason' | 'stateDetail' | 'limits'>): string | null {
  if (a.state !== 'failed' && a.state !== 'interrupted') return null
  switch (a.stateReason) {
    case 'stopped':
    case 'reported':
      return null
    case 'memory_cap':
      return `It ran out of memory: it used more than its ${Math.round(a.limits.memoryMaxMb / 1024)} GB, so the VM stopped it. Its files are still there. Resume it, and tell it to run heavy things one at a time.`
    case 'stuck':
      return `It gave no sign of life for ${a.limits.stuckAfterMin * 2} minutes, so it was stopped. Resume it to go on.`
    case 'wall_time':
      return `It worked for more than ${a.limits.wallTimeMin} minutes, its limit, so it was stopped. Resume it to go on.`
    case 'reboot':
      return 'The VM restarted while it was working. Resume it to go on.'
    case 'usage_limit':
      return 'The usage limit of the Claude or Codex account was reached.'
    case 'login_expired':
      return 'The Claude or Codex login on the VM has expired.'
    default:
      return `It stopped unexpectedly${a.stateDetail ? `: ${a.stateDetail}` : ''}. Resume it to go on.`
  }
}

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
