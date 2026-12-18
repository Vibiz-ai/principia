// Copied from packages/app/src/lib (same logic as the phone); keep the two in step.
/**
 * Turns a transcript into what the chat shows (Orca / Codex style): your messages, the agent's text, and runs of tool
 * steps folded into one line ("Ran 4 steps"). A run with a failed step is marked so it can open itself.
 */
import type { TranscriptItem } from '@principia/protocol'

export type ThreadBlock =
  | { kind: 'user'; key: string; text: string; at: string }
  | { kind: 'text'; key: string; text: string; at: string }
  | { kind: 'steps'; key: string; steps: TranscriptItem[]; failed: boolean; summary: string }

const FAIL = /(^|\n)\s*(error|fatal|traceback)\b|exit code [1-9]|command failed|\bfailed\b.*\bexit/i

export function stepFailed(item: TranscriptItem): boolean {
  return item.role === 'tool_result' && FAIL.test(item.text.slice(0, 2000))
}

/** "Ran 3 commands · read 2 files" from the tool names in a run. */
export function summarize(steps: TranscriptItem[]): string {
  const counts = new Map<string, number>()
  for (const s of steps) {
    if (s.role !== 'tool_use') continue
    const name = s.toolName ?? 'tool'
    const verb = /^bash|shell|exec/i.test(name)
      ? 'command'
      : /^read|view|cat/i.test(name)
        ? 'file read'
        : /^(edit|write|multiedit|apply_patch|notebookedit)/i.test(name)
          ? 'edit'
          : /^(grep|glob|search|ls|websearch|webfetch)/i.test(name)
            ? 'search'
            : 'step'
    counts.set(verb, (counts.get(verb) ?? 0) + 1)
  }
  if (counts.size === 0) return steps.some((s) => s.role === 'system') ? 'System note' : `${steps.length} step${steps.length === 1 ? '' : 's'}`
  const order = ['edit', 'command', 'file read', 'search', 'step']
  return order
    .filter((v) => counts.has(v))
    .map((v) => {
      const n = counts.get(v)!
      const word = v === 'file read' ? (n === 1 ? 'file read' : 'files read') : n === 1 ? v : v === 'search' ? 'searches' : `${v}s`
      return `${n} ${word}`
    })
    .join(' · ')
}

export function toThread(items: TranscriptItem[]): ThreadBlock[] {
  const out: ThreadBlock[] = []
  let run: TranscriptItem[] = []
  const flush = () => {
    if (!run.length) return
    out.push({ kind: 'steps', key: `s${run[0]!.seq}`, steps: run, failed: run.some(stepFailed), summary: summarize(run) })
    run = []
  }
  for (const it of items) {
    if (it.role === 'tool_use' || it.role === 'tool_result' || it.role === 'system') {
      run.push(it)
      continue
    }
    flush()
    if (!it.text.trim()) continue
    out.push({ kind: it.role === 'user' ? 'user' : 'text', key: `m${it.seq}`, text: it.text, at: it.at })
  }
  flush()
  return out
}

/** One line for a step: the tool name and the first line of what it did. */
export function stepLine(s: TranscriptItem): string {
  const first = s.text.split('\n').find((l) => l.trim()) ?? ''
  const head = s.role === 'tool_use' ? (s.toolName ?? 'tool') : s.role === 'tool_result' ? '→' : 'note'
  return `${head} ${first}`.slice(0, 160)
}
