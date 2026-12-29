/**
 * Turns a transcript into what the chat shows (Orca / Codex style): your messages, the agent's text, and runs of tool
 * steps folded into one line ("4 commands"). What Claude Code itself writes into the conversation as the user (task
 * notifications, reports of other agents, reminders, the summary of an earlier part, a skill's text) is not something
 * you said: it folds into the steps too.
 */
import type { TranscriptItem } from '@principia/protocol'

export type ThreadBlock =
  | { kind: 'user'; key: string; text: string; at: string }
  | { kind: 'text'; key: string; text: string; at: string }
  | { kind: 'steps'; key: string; steps: TranscriptItem[]; failed: boolean; summary: string }

/** Claude Code's own messages, by how they start. Long ones are cut by the server, so an end tag may be missing. */
const NOTES: { label: string; re: RegExp; body?: (m: RegExpExecArray) => string }[] = [
  {
    label: 'Agent report',
    re: /^(?:Another Claude session sent a message:\s*)?<agent-message\b[^>]*>([\s\S]*?)(?:<\/agent-message>[\s\S]*|$)/,
    body: (m) => m[1]!.replace(/^\s*\[Subagent hand-back\][^\n]*\n/, '').replace(/^ {2}/gm, ''),
  },
  { label: 'Task', re: /^<task-notification>([\s\S]*?)(?:<\/task-notification>|$)/, body: (m) => /<summary>([\s\S]*?)<\/summary>/.exec(m[1]!)?.[1] ?? m[1]! },
  { label: 'Summary', re: /^This session is being continued from a previous conversation[\s\S]*$/ },
  { label: 'Skill', re: /^Base directory for this skill: (\S+)[\s\S]*$/, body: (m) => `${m[1]!.split('/').pop()}\n${m[0]}` },
  { label: 'Output', re: /^<(local-command-stdout|local-command-stderr|bash-stdout|bash-stderr)>([\s\S]*?)(?:<\/\1>|$)/, body: (m) => m[2]! },
  { label: 'Note', re: /^<local-command-caveat>[\s\S]*?(?:<\/local-command-caveat>|$)/ },
  { label: 'Note', re: /^\[SYSTEM NOTIFICATION[\s\S]*$/ },
  { label: 'Stopped', re: /^\[Request interrupted by user[^\]]*\]/, body: () => 'you stopped it' },
]
const COMMAND = /^(?:<command-(?:name|message|args)>[\s\S]*?<\/command-(?:name|message|args)>\s*)+/
const REMINDER = /^[ \t]*<system-reminder>[\s\S]*?(?:<\/system-reminder>|(?![\s\S]))/gm
const PASTED = /<\/?pasted_content\b[^>\n]*>\n?/g

/** What you wrote in a user message, and what Claude Code put there. */
export function readUser(raw: string): { text: string; notes: { label: string; text: string }[] } {
  const notes: { label: string; text: string }[] = []
  // a summary quotes reminders of its own: it is taken whole
  let rest = raw.trimStart()
  if (!rest.startsWith('This session is being continued')) rest = rest.replace(REMINDER, '').trimStart()
  next: while (rest) {
    for (const n of NOTES) {
      const m = n.re.exec(rest)
      if (!m) continue
      const text = (n.body ? n.body(m) : m[0]).trim()
      if (text) notes.push({ label: n.label, text })
      rest = rest.slice(m[0].length).trimStart()
      continue next
    }
    break
  }
  const c = COMMAND.exec(rest)
  if (c) {
    const part = (k: string) => new RegExp(`<command-${k}>([\\s\\S]*?)</command-${k}>`).exec(c[0])?.[1]?.trim() ?? ''
    rest = `${part('name')} ${part('args')}`.trim() + rest.slice(c[0].length)
  }
  return { text: rest.replace(PASTED, '').trim(), notes }
}

/** A message long enough to be folded behind "Show more". */
export function isLong(text: string): boolean {
  return text.length > 900 || text.split('\n', 16).length > 15
}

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
  const labels = steps.filter((s) => s.role === 'system').map((s) => s.toolName)
  const reports = labels.filter((l) => l === 'Agent report').length
  if (reports) counts.set('agent report', reports)
  if (counts.size === 0) {
    if (labels.includes('Summary')) return 'Earlier messages summarized'
    if (labels.includes('Stopped')) return 'You stopped it'
    if (labels.includes('Task')) return 'Task update'
    if (labels.includes('Skill')) return 'Read a skill'
    return labels.length ? 'System note' : `${steps.length} step${steps.length === 1 ? '' : 's'}`
  }
  const order = ['edit', 'command', 'file read', 'search', 'agent report', 'step']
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
    let text = it.text
    if (it.role === 'user') {
      const u = readUser(text)
      for (const n of u.notes) run.push({ ...it, role: 'system', toolName: n.label, text: n.text })
      text = u.text
    }
    if (!text.trim()) continue
    flush()
    out.push({ kind: it.role === 'user' ? 'user' : 'text', key: `m${it.seq}`, text, at: it.at })
  }
  flush()
  return out
}

/** One line for a step: the tool name and the first line of what it did. */
export function stepLine(s: TranscriptItem): string {
  const first = s.text.split('\n').find((l) => l.trim()) ?? ''
  const head = s.role === 'tool_use' ? (s.toolName ?? 'tool') : s.role === 'tool_result' ? '→' : (s.toolName ?? 'note')
  return `${head} ${first}`.slice(0, 160)
}

/** Blocks are made anew with every message; one that says the same is not drawn again. */
export function sameBlock(a: ThreadBlock, b: ThreadBlock): boolean {
  if (a.key !== b.key || a.kind !== b.kind) return false
  return a.kind === 'steps' && b.kind === 'steps' ? a.steps.length === b.steps.length : a.kind !== 'steps' && b.kind !== 'steps' && a.text === b.text
}
