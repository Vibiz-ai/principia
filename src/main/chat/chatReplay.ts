/**
 * CLI-FIRST.md §13.3: taking back a chat whose `claude -p` kept running in the session daemon while Principia was
 * away. Claude's transcript has every finished message; the daemon's ring has the process's stdout (2 MB) and what the
 * app wrote to its stdin. From both this works out what the chat must show and do now, without showing a message twice:
 *   - the lines of the turn still running (after the last `result`), minus messages the transcript already has;
 *   - which permission / question / plan requests were already answered (their answers are on stdin);
 *   - the `initialize` answer (commands, models, the CLI version) for the chat's menus;
 *   - an unfinished last line (the rest of it is still to come on stdout).
 * Pure.
 */

export interface ChatReplayPlan {
  /** stdout lines to run through the chat, in order */
  lines: Record<string, unknown>[]
  /** the unfinished last line (seed for the stream parser) */
  partial: string
  /** the body of the CLI's answer to our `initialize` */
  init: Record<string, unknown> | null
  /** CLI requests (can_use_tool) already answered from Principia: request id -> allowed or not */
  answered: Map<string, 'allow' | 'deny'>
  /** a turn was running when the ring ends */
  inTurn: boolean
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

function parseLines(text: string, dropFirst: boolean): { lines: Record<string, unknown>[]; partial: string } {
  const parts = text.split('\n')
  const partial = parts.pop() ?? ''
  if (dropFirst) parts.shift()
  const lines: Record<string, unknown>[] = []
  for (const l of parts) {
    if (!l.trim()) continue
    try {
      const v = JSON.parse(l) as unknown
      if (v && typeof v === 'object' && !Array.isArray(v)) lines.push(v as Record<string, unknown>)
    } catch {
      /* not a JSON line: the CLI prints only JSON in this mode */
    }
  }
  return { lines, partial }
}

function userText(o: Record<string, unknown>): string {
  const c = obj(o.message).content
  if (typeof c === 'string') return c.trim()
  return (Array.isArray(c) ? c : [])
    .map(obj)
    .filter((b) => b.type === 'text')
    .map((b) => str(b.text) ?? '')
    .join('\n')
    .trim()
}

export function planChatReplay(o: { out: string; input: string; truncated: boolean; transcript: unknown[] }): ChatReplayPlan {
  const { lines: outLines, partial } = parseLines(o.out, o.truncated)
  const { lines: inLines } = parseLines(o.input, o.truncated)

  // our requests (stdin) and our answers to the CLI's
  let initId: string | null = null
  const answered = new Map<string, 'allow' | 'deny'>()
  for (const l of inLines) {
    if (l.type === 'control_request' && obj(l.request).subtype === 'initialize') initId = str(l.request_id) ?? initId
    if (l.type === 'control_response') {
      const r = obj(l.response)
      const rid = str(r.request_id)
      if (!rid) continue
      const behavior = str(obj(r.response).behavior)
      answered.set(rid, r.subtype === 'error' || behavior === 'deny' ? 'deny' : 'allow')
    }
  }
  let init: Record<string, unknown> | null = null
  for (const l of outLines) {
    if (l.type !== 'control_response') continue
    const r = obj(l.response)
    if (initId && str(r.request_id) === initId && r.subtype !== 'error') init = obj(r.response)
  }

  // the running turn: what came after the last result
  let last = -1
  for (let i = 0; i < outLines.length; i++) if (outLines[i]!.type === 'result') last = i
  const tail = outLines.slice(last + 1)

  // what the transcript already has: Claude writes an assistant message one content block per record, so a message
  // that is still streaming has its first blocks there and the rest only on stdout
  const blocks = new Map<string, number>()
  const known = new Set<string>()
  const userTexts = new Set<string>()
  for (const raw of o.transcript) {
    const r = obj(raw)
    const mid = str(obj(r.message).id)
    if (r.type === 'assistant' && mid) {
      const n = Array.isArray(obj(r.message).content) ? (obj(r.message).content as unknown[]).length : 1
      blocks.set(mid, (blocks.get(mid) ?? 0) + n)
    }
    const uuid = str(r.uuid)
    if (uuid) known.add(`u:${uuid}`)
    if (r.type === 'user') {
      const t = userText(r)
      if (t) userTexts.add(t)
    }
  }

  const lines: Record<string, unknown>[] = []
  const seen = new Map<string, number>()
  let cur: string | null = null
  let inTurn = false
  for (const l of tail) {
    const type = str(l.type)
    if (type === 'control_response') continue // answers to an earlier run's requests
    if (type === 'stream_event') {
      const ev = obj(l.event)
      if (ev.type === 'message_start') cur = str(obj(ev.message).id)
      const mid = str(l.api_message_id) ?? cur
      inTurn = true
      const idx = typeof ev.index === 'number' ? ev.index : null
      // a content block the transcript already has
      if (mid && idx !== null && String(ev.type).startsWith('content_block') && idx < (blocks.get(mid) ?? 0)) continue
    } else if (type === 'assistant') {
      inTurn = true
      const mid = str(obj(l.message).id)
      if (mid) {
        const n = seen.get(mid) ?? 0
        seen.set(mid, n + 1)
        if (n < (blocks.get(mid) ?? 0)) continue
      }
    } else if (type === 'user') {
      inTurn = true
      const uuid = str(l.uuid)
      if (uuid && known.has(`u:${uuid}`)) continue
      const content = obj(l.message).content
      const isResult = Array.isArray(content) && content.some((b) => obj(b).type === 'tool_result')
      if (!isResult) {
        const t = userText(l)
        if (t && userTexts.has(t)) continue
      }
    } else if (type === 'control_request') {
      inTurn = true
    }
    lines.push(l)
  }
  return { lines, partial, init, answered, inTurn }
}
